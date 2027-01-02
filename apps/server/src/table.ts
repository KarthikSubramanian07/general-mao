/**
 * TableServer: one Durable Object per table. It is the single authoritative game
 * server. It owns the GameState AND the secret ruleset, runs every action through
 * the deterministic engine, and fans sanitized snapshots out to connections.
 *
 * The secret ruleset is stored only here, in DO storage. Every outbound payload
 * is produced by the engine's sanitizer, which has no field capable of carrying
 * rule text. The lone, intentional exceptions are practice mode and the
 * post-match reveal.
 */

import { type AIProvider, createAIProvider, type PaidCall, StubAIProvider } from "@mao/ai";
import {
  createEmptyState,
  dealRound,
  drawCard,
  type Emissions,
  type GameState,
  GENERAL_LINES,
  maxSeatsFor,
  penalizeJudged,
  playCard,
  postChat,
  type Seat,
  type SecretRuleset,
  toPublicState,
  toSelfView,
  toSpectatorView,
  validateRuleset,
} from "@mao/engine";
import {
  type ChatMessage,
  type ClientMessage,
  parseClientMessage,
  type ServerMessage,
  type Suit,
  type TableConfig,
} from "@mao/protocol";
import { type Connection, type ConnectionContext, Server } from "partyserver";
import type { Env } from "./env.js";
import { refuseConnection } from "./refuse.js";
import { dailyLimit, type PaidCallCount, SPEND_COUNTER } from "./spend.js";

interface ConnState {
  playerId: string;
  name: string;
  /**
   * False only once this connection has proved it holds the seat of `playerId`.
   * Player ids are public, so matching the id alone is never proof.
   */
  spectator: boolean;
}

interface TableMeta {
  config: TableConfig;
  inited: boolean;
  byoRules: string | null;
}

const DEFAULT_CONFIG: TableConfig = {
  mode: "classic",
  difficulty: "standard",
  themeId: null,
  revealRules: false,
  maxPlayers: 6,
};

/** Minimum gap between one player's chat lines, each of which may be judged at a cost. */
const CHAT_COOLDOWN_MS = 800;

/** How long a host may be gone (a reload, a dropped signal) before losing the role. */
const HOST_GRACE_MS = 20_000;

export class TableServer extends Server<Env> {
  static override options = { hibernate: true };

  private state!: GameState;
  private ruleset: SecretRuleset | null = null;
  private meta!: TableMeta;
  private ai!: AIProvider;
  private starting = false;
  /** Keyed by player, so opening more tabs does not buy more lines. */
  private lastChatAt = new Map<string, number>();

  override async onStart(): Promise<void> {
    this.ai = createAIProvider(this.env, (kind) => {
      const counter = this.env.Table.get(this.env.Table.idFromName(SPEND_COUNTER));
      return counter.takePaidCall(kind);
    });
    const meta = await this.ctx.storage.get<TableMeta>("meta");
    this.meta = meta ?? { config: { ...DEFAULT_CONFIG }, inited: false, byoRules: null };
    const state = await this.ctx.storage.get<GameState>("state");
    this.state = state ?? createEmptyState(this.name, this.meta.config, this.name);
    this.ruleset = (await this.ctx.storage.get<SecretRuleset>("ruleset")) ?? null;
    // Migrate seats created before seat secrets existed.
    for (const seat of this.state.seats) {
      if (!seat.secret) seat.secret = crypto.randomUUID();
    }
  }

  // -- persistence ---------------------------------------------------------

  /** Save the game. `also` adds the records that rarely change, when they did. */
  private async persist(also: { meta?: TableMeta; ruleset?: SecretRuleset } = {}): Promise<void> {
    await this.ctx.storage.put({ state: this.state, ...also });
  }

  // -- spend cap -----------------------------------------------------------

  /** Called only on the SPEND_COUNTER object: claim one paid request for today. */
  async takePaidCall(kind: PaidCall): Promise<boolean> {
    const day = new Date().toISOString().slice(0, 10);
    const stored = await this.ctx.storage.get<PaidCallCount>("paid-calls");
    const count = stored?.day === day ? stored : { day, generation: 0, judgment: 0 };
    if (count[kind] >= dailyLimit(this.env, kind)) return false;
    count[kind] += 1;
    await this.ctx.storage.put("paid-calls", count);
    return true;
  }

  // -- HTTP (matchmaking init + share preview) -----------------------------

  override async onRequest(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "POST" && url.pathname.endsWith("/init")) {
      const body = (await request.json().catch(() => ({}))) as {
        config?: Partial<TableConfig>;
        byoRules?: string;
      };
      if (!this.meta.inited) {
        this.meta.config = sanitizeConfig(body.config, this.meta.config);
        this.meta.byoRules = body.byoRules ?? null;
        this.meta.inited = true;
        this.state.config = this.meta.config;
        await this.persist({ meta: this.meta });
      }
      return Response.json({ ok: true, code: this.name });
    }
    if (request.method === "GET" && url.pathname.endsWith("/info")) {
      // Public preview for link unfurls and spectator landing. No secrets.
      return Response.json({
        code: this.name,
        phase: this.state.phase,
        players: this.state.seats.length,
        mode: this.meta.config.mode,
        difficulty: this.meta.config.difficulty,
        penalties: this.state.ledgerSeq,
        inited: this.meta.inited,
      });
    }
    return new Response("Not found", { status: 404 });
  }

  // -- connections ---------------------------------------------------------

  override async onConnect(conn: Connection, ctx: ConnectionContext): Promise<void> {
    if (!this.meta.inited) return refuseConnection(conn);
    const url = new URL(ctx.request.url);
    let playerId = url.searchParams.get("id") ?? crypto.randomUUID();
    const offeredToken = url.searchParams.get("token") ?? "";
    const rawName = (url.searchParams.get("name") ?? "").slice(0, 24).trim();
    const wantsSpectate = url.searchParams.get("spectate") === "1";

    const existing = this.state.seats.findIndex((s) => s.playerId === playerId);
    if (existing >= 0) {
      const seat = this.state.seats[existing];
      // Require the seat secret so a guessed playerId cannot reclaim a hand.
      if (seat?.secret && offeredToken === seat.secret) {
        seat.connected = true;
        if (rawName) seat.name = rawName;
        conn.setState({
          playerId,
          name: seat.name,
          spectator: false,
        } satisfies ConnState);
      } else {
        // Claim rejected: sit as a spectator under a fresh identity.
        playerId = crypto.randomUUID();
        conn.setState({
          playerId,
          name: rawName || "Spectator",
          spectator: true,
        } satisfies ConnState);
      }
    } else if (
      !wantsSpectate &&
      this.state.phase === "lobby" &&
      this.state.seats.length < this.meta.config.maxPlayers
    ) {
      const name = rawName || `Player ${this.state.seats.length + 1}`;
      const isHost = this.state.seats.length === 0;
      const secret = crypto.randomUUID();
      this.state.seats.push({
        playerId,
        name,
        hand: [],
        connected: true,
        isHost,
        penaltyCount: 0,
        finished: false,
        place: null,
        secret,
      });
      conn.setState({ playerId, name, spectator: false } satisfies ConnState);
    } else {
      conn.setState({
        playerId,
        name: rawName || "Spectator",
        spectator: true,
      } satisfies ConnState);
    }

    await this.watchForAbsentHost();
    await this.persist();
    const seated = this.seatOf(conn.state as ConnState);
    this.send(conn, {
      t: "welcome",
      youId: playerId,
      code: this.name,
      token: seated?.secret ?? null,
    });
    this.syncAll(conn);
  }

  /** The host stayed away: only a host can start, so someone present takes over. */
  override async onAlarm(): Promise<void> {
    const host = this.state.seats.find((s) => s.isHost);
    const heir = this.state.seats.find((s) => s.connected);
    if (!host || host.connected || !heir) return;
    host.isHost = false;
    heir.isHost = true;
    await this.persist();
    this.syncAll();
  }

  /** Someone sat down or came back. Covers a host who left when nobody could take over. */
  private async watchForAbsentHost(): Promise<void> {
    const host = this.state.seats.find((s) => s.isHost);
    if (!host || host.connected) return;
    if ((await this.ctx.storage.getAlarm()) === null) {
      await this.ctx.storage.setAlarm(Date.now() + HOST_GRACE_MS);
    }
  }

  override async onMessage(conn: Connection, message: string | ArrayBuffer): Promise<void> {
    const raw = typeof message === "string" ? message : new TextDecoder().decode(message);
    const parsed = parseClientMessage(raw);
    if (!parsed.ok) {
      this.send(conn, { t: "error", code: "bad_message", message: parsed.error });
      return;
    }
    const cs = conn.state as ConnState | undefined;
    if (!cs) return;
    await this.dispatch(conn, cs, parsed.msg);
  }

  override async onClose(conn: Connection): Promise<void> {
    const cs = conn.state as ConnState | undefined;
    if (!cs) return;
    const seat = this.seatOf(cs);
    if (seat) {
      // Keep the seat and the hand so the player can rejoin intact.
      const stillHere = this.seatConnections(cs.playerId).some((c) => c !== conn);
      if (!stillHere) seat.connected = false;
      if (seat.isHost && !seat.connected) {
        await this.ctx.storage.setAlarm(Date.now() + HOST_GRACE_MS);
      }
    }
    await this.persist();
    this.syncAll();
  }

  // -- dispatch ------------------------------------------------------------

  private async dispatch(conn: Connection, cs: ConnState, msg: ClientMessage): Promise<void> {
    switch (msg.t) {
      case "ping":
        return;
      case "set-name":
        return this.handleSetName(conn, cs, msg.name);
      case "sit":
        return this.handleSit(conn, cs);
      case "stand":
        return this.handleStand(cs);
      case "config":
        return this.handleConfig(cs, msg.config);
      case "start":
        return this.handleStart(cs);
      case "play":
        return this.handlePlay(conn, cs, msg.card, msg.declaredSuit);
      case "draw":
        return this.handleDraw(conn, cs);
      case "chat":
        return this.handleChat(cs, msg.text);
      case "point-of-order":
        return this.handlePointOfOrder(cs, true);
      case "end-point-of-order":
        return this.handlePointOfOrder(cs, false);
      case "rematch":
        return this.handleRematch(cs);
      default: {
        const _exhaustive: never = msg;
        void _exhaustive;
      }
    }
  }

  /** The seat this connection may act for, or undefined for a spectator. */
  private seatOf(cs: ConnState): Seat | undefined {
    if (cs.spectator) return undefined;
    return this.state.seats.find((s) => s.playerId === cs.playerId);
  }

  private seatConnections(playerId: string): Connection[] {
    return Array.from(this.getConnections()).filter((c) => {
      const cs = c.state as ConnState | undefined;
      return !!cs && !cs.spectator && cs.playerId === playerId;
    });
  }

  private isHost(cs: ConnState): boolean {
    return !!this.seatOf(cs)?.isHost;
  }

  private async handleSetName(conn: Connection, cs: ConnState, name: string): Promise<void> {
    conn.setState({ ...cs, name });
    const seat = this.seatOf(cs);
    if (seat) seat.name = name;
    await this.persist();
    this.syncAll();
  }

  private async handleSit(conn: Connection, cs: ConnState): Promise<void> {
    if (this.state.phase !== "lobby") return;
    if (this.state.seats.some((s) => s.playerId === cs.playerId)) return;
    if (this.state.seats.length >= this.meta.config.maxPlayers) return;
    const isHost = this.state.seats.length === 0;
    const secret = crypto.randomUUID();
    this.state.seats.push({
      playerId: cs.playerId,
      name: cs.name,
      hand: [],
      connected: true,
      isHost,
      penaltyCount: 0,
      finished: false,
      place: null,
      secret,
    });
    conn.setState({ ...cs, spectator: false });
    this.send(conn, {
      t: "welcome",
      youId: cs.playerId,
      code: this.name,
      token: secret,
    });
    await this.watchForAbsentHost();
    await this.persist();
    this.syncAll();
  }

  private async handleStand(cs: ConnState): Promise<void> {
    if (this.state.phase !== "lobby") return;
    const seat = this.seatOf(cs);
    if (!seat) return;
    this.state.seats.splice(this.state.seats.indexOf(seat), 1);
    if (seat.isHost) {
      const heir = this.state.seats.find((s) => s.connected) ?? this.state.seats[0];
      if (heir) heir.isHost = true;
    }
    // Every tab of this player loses the claim, or one left open would see the
    // hand of whoever sits down under the same id next.
    for (const c of this.seatConnections(cs.playerId)) {
      c.setState({ ...(c.state as ConnState), spectator: true });
    }
    await this.persist();
    this.syncAll();
  }

  private async handleConfig(cs: ConnState, config: Partial<TableConfig>): Promise<void> {
    if (!this.isHost(cs) || this.state.phase !== "lobby" || this.starting) return;
    this.meta.config = sanitizeConfig(config, this.meta.config);
    this.state.config = this.meta.config;
    await this.persist({ meta: this.meta });
    this.syncAll();
  }

  private async handleStart(cs: ConnState): Promise<void> {
    if (!this.isHost(cs) || this.state.phase !== "lobby") return;
    await this.convene();
  }

  /**
   * Draw up rules and deal. Drafting can take a while and the table keeps
   * answering other messages meanwhile, so the seats are checked again after it.
   */
  private async convene(): Promise<void> {
    if (this.starting || !this.enoughPlayers()) return;
    this.starting = true;
    try {
      const seed = `${this.name}:${crypto.randomUUID()}`;
      const ruleset = await this.generateRuleset(seed);
      if (!this.enoughPlayers()) return;
      const rematch = this.state.phase === "finished";
      this.state.seed = seed;
      this.ruleset = ruleset;
      dealRound(this.state, ruleset, Date.now());
      if (rematch) this.state.chat = [];
      await this.persist({ ruleset });
      this.announce({ t: "system", text: GENERAL_LINES.onlyRule });
      this.announce({ t: "system", text: GENERAL_LINES.matchBegins });
      this.syncAll();
    } finally {
      this.starting = false;
    }
  }

  private enoughPlayers(): boolean {
    if (this.state.seats.length >= 2) return true;
    this.announce({
      t: "toast",
      level: "warn",
      text: "The General requires at least two players.",
    });
    return false;
  }

  private async generateRuleset(seed: string): Promise<SecretRuleset> {
    const req = {
      mode: this.meta.config.mode,
      difficulty: this.meta.config.difficulty,
      themeId: this.meta.config.themeId,
      byoRules: this.meta.byoRules,
      seed,
      playerCount: this.state.seats.length,
    };
    const ruleset = await this.ai.generateRuleset(req);
    // Defense in depth: never seat an inconsistent General, or one who deals more
    // cards than the deck holds for everyone seated by now.
    const dealable = this.state.seats.length <= maxSeatsFor(ruleset.base.handSize);
    if (!dealable || !validateRuleset(ruleset).ok) {
      return new StubAIProvider().generateRuleset(req);
    }
    return ruleset;
  }

  private async handlePlay(
    conn: Connection,
    cs: ConnState,
    card: string,
    declaredSuit: Suit | undefined,
  ): Promise<void> {
    if (!this.ruleset || cs.spectator) return;
    const em = playCard(this.state, this.ruleset, cs.playerId, card, declaredSuit, {
      now: Date.now(),
    });
    if (em.reject) this.send(conn, { t: "toast", level: "warn", text: em.reject });
    this.emit(em);
    await this.persist();
    this.syncAll();
  }

  private async handleDraw(conn: Connection, cs: ConnState): Promise<void> {
    if (!this.ruleset || cs.spectator) return;
    const em = drawCard(this.state, this.ruleset, cs.playerId, { now: Date.now() });
    if (em.reject) this.send(conn, { t: "toast", level: "warn", text: em.reject });
    this.emit(em);
    await this.persist();
    this.syncAll();
  }

  private async handleChat(cs: ConnState, text: string): Promise<void> {
    // Spectators must not speak (or trigger billable speech judgment).
    const seat = this.seatOf(cs);
    if (!seat) return;

    const now = Date.now();
    if (now - (this.lastChatAt.get(cs.playerId) ?? 0) < CHAT_COOLDOWN_MS) return;
    this.lastChatAt.set(cs.playerId, now);

    const message: ChatMessage = {
      id: crypto.randomUUID(),
      playerId: cs.playerId,
      playerName: seat.name,
      text,
      at: now,
      system: false,
    };
    this.state.chat.push(message);
    if (this.state.chat.length > 200) this.state.chat.shift();
    this.announce({ t: "chat", message });

    const ruleset = this.state.phase === "playing" ? this.ruleset : null;
    if (ruleset) this.emit(postChat(this.state, ruleset, message, { now }));
    await this.persist();
    this.syncAll();
    if (ruleset && !seat.finished) await this.judgeLine(ruleset, cs.playerId, text);
  }

  /** Apply the speech rules that need judgment, unless the match ended meanwhile. */
  private async judgeLine(ruleset: SecretRuleset, playerId: string, text: string): Promise<void> {
    const broken = new Set<string>();
    for (const rule of ruleset.rules) {
      if (rule.kind === "prohibition" && "semantic" in rule.forbid) {
        if (await this.ai.judgeSpeech(text, rule.forbid.semantic)) broken.add(rule.id);
      }
    }
    if (broken.size === 0 || this.ruleset !== ruleset) return;
    this.emit(penalizeJudged(this.state, ruleset, playerId, broken, { now: Date.now() }));
    await this.persist();
    this.syncAll();
  }

  private async handlePointOfOrder(cs: ConnState, engage: boolean): Promise<void> {
    if (!this.seatOf(cs)) return;
    if (engage && this.state.phase === "playing") this.state.phase = "point-of-order";
    else if (!engage && this.state.phase === "point-of-order") this.state.phase = "playing";
    else return;
    await this.persist();
    this.syncAll();
  }

  private async handleRematch(cs: ConnState): Promise<void> {
    if (!this.isHost(cs) || this.state.phase !== "finished") return;
    await this.convene();
  }

  // -- outbound ------------------------------------------------------------

  private reveal(): string[] | null {
    if (!this.ruleset) return null;
    if (this.meta.config.mode === "practice" || this.state.phase === "finished") {
      return [
        ...this.ruleset.rules.map((r) => r.describe),
        this.ruleset.winRitual.describe,
        this.ruleset.summary,
      ].filter((s) => s.trim().length > 0);
    }
    return null;
  }

  private emit(em: Emissions): void {
    for (const p of em.penalties) this.announce({ t: "penalty", entry: p });
    for (const v of em.verdicts) this.announce({ t: "verdict", verdict: v });
    for (const line of em.system) this.announce({ t: "system", text: line });
  }

  /** Send everyone the state, and the chat so far to `newcomer`. */
  private syncAll(newcomer?: Connection): void {
    for (const conn of Array.from(this.getConnections()))
      this.syncOne(conn, conn.id === newcomer?.id);
  }

  private syncOne(conn: Connection, withChat: boolean): void {
    const cs = conn.state as ConnState | undefined;
    if (!cs) return;
    const now = Date.now();
    const publicState = toPublicState(this.state, now, this.reveal());
    const you = cs.spectator ? toSpectatorView(cs.playerId) : toSelfView(this.state, cs.playerId);
    const chat = withChat ? this.state.chat.slice(-60) : [];
    this.send(conn, { t: "snapshot", state: publicState, you, chat });
  }

  private send(conn: Connection, msg: ServerMessage): void {
    conn.send(JSON.stringify(msg));
  }

  private announce(msg: ServerMessage): void {
    super.broadcast(JSON.stringify(msg));
  }
}

function sanitizeConfig(
  input: Partial<TableConfig> | undefined,
  current: TableConfig,
): TableConfig {
  const next: TableConfig = { ...current };
  if (input?.mode && ["classic", "themed", "byo", "practice"].includes(input.mode))
    next.mode = input.mode;
  if (input?.difficulty && ["gentle", "standard", "brutal"].includes(input.difficulty)) {
    next.difficulty = input.difficulty;
  }
  if (input?.themeId !== undefined)
    next.themeId = input.themeId ? String(input.themeId).slice(0, 64) : null;
  if (typeof input?.maxPlayers === "number")
    next.maxPlayers = Math.max(2, Math.min(6, Math.floor(input.maxPlayers)));
  next.revealRules = next.mode === "practice";
  return next;
}
