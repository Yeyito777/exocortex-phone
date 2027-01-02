/**
 * Daemon connection over a bridge SSH channel (NDJSON, one JSON object per line).
 *
 * Owns: channel lifecycle, reconnect with backoff, the connection handshake,
 * reqId correlation with timeouts, and a liveness probe. It knows nothing about
 * app state: `onConnected` hooks let the app send its own catch-up commands
 * (subscribe/load the open chat) before the bootstrap `ping`, and every event is
 * delivered to `onEvents` listeners in wire order, one call per bridge batch.
 */
import { signal, type ReadonlySignal } from "@preact/signals";
import { expandHistory, type HistoryBase } from "./history-cache";
import { LANE_HEAD, LANE_PORT, LaneReader } from "./lane";
import { SidebarCache, type SidebarDigest } from "./sidebar-cache";
import type { Bridge, SSHState } from "../bridge/types";
import type { ClientCapabilitiesCommand, ClientCapability, Command, ConversationsListEvent, Event } from "./types";

export const DAEMON_PORT = 46281;

/**
 * How long a line that did not parse waits for its channel to close. When a
 * channel closes mid-line, the shell (ios BridgeChannelSink.closed) hands the
 * unterminated tail over as one last line just before `channel.closed`; that is
 * a message cut short by the link, not a bad daemon line.
 */
export const UNPARSED_CLOSE_GRACE_MS = 1000;

/** Capabilities this client implements (see ClientCapability in the protocol). */
export const CLIENT_CAPABILITIES: ClientCapability[] = [
  "targeted-unwind",
  "sidebar-reorder-delta",
  "sidebar-state-patch",
  "history-block-pagination",
  // token_stats only when asked (get_token_stats, the Token statistics screen): not ~0.7 MB on every connect and turn.
  "token-stats-on-demand",
  // The conversation list (MBs) comes as a delta against the copy this client holds (daemon/sidebar-cache.ts).
  "sidebar-digest-sync",
  "sidebar-incremental",
  // Folded pages leave out the work they hide; it is fetched with load_display_blocks (state/elided-loader.ts).
  "history-folded-elision",
  // Scratchpad contents by hash: the bootstrap `scratchpads` and `scratchpad_updated` (state/scratchpad.ts).
  "scratchpad",
];

export type DaemonStatus = "offline" | "connecting" | "handshaking" | "ready";

export class DaemonError extends Error {
  constructor(message: string, readonly event?: Event) {
    super(message);
    this.name = "DaemonError";
  }
}
export class ConnectionLostError extends Error {
  constructor(message = "Connection to the daemon was lost.") {
    super(message);
    this.name = "ConnectionLostError";
  }
}
export class RequestTimeoutError extends Error {
  constructor(readonly command: string, timeoutMs: number) {
    super(`${command} timed out after ${Math.round(timeoutMs / 1000)}s`);
    this.name = "RequestTimeoutError";
  }
}

export interface RequestOptions {
  /** Recheck a mutation at native handoff. Throw to reject only this request. */
  beforeWrite?: () => void;
  /** Withdraw queued writes and stop waiting. Cannot recall a write already handed to native. */
  signal?: AbortSignal;
  /** Only for a single newest page. Held until its reply, timeout or disconnect. */
  historyBase?: HistoryBase;
  timeoutMs?: number;
  /** Photos or a recording in the command: a slow link gets the time to carry them. */
  uploadBytes?: number;
  /** Resolve only on a matching event with this reqId (others with the reqId are ignored). */
  accept?: (event: Event) => boolean;
  /**
   * Also resolve on an uncorrelated event (no matching reqId needed). For
   * commands the daemon acknowledges only with a broadcast, e.g. send_message
   * → streaming_started / user_message with the client's startedAt.
   */
  resolveOn?: (event: Event) => boolean;
  /** Wait for the handshake if not ready yet (default true). Handshake hooks pass false. */
  waitForReady?: boolean;
}

/** How long after the lane refused a channel it is asked again. */
const LANE_RETRY_MS = 10 * 60_000;

export interface DaemonClientOptions {
  port?: number;
  /** The compressed lane (lane.ts), tried before `port`; 0 for none. */
  lanePort?: number;
  requestTimeoutMs?: number;
  handshakeTimeoutMs?: number;
  /** Probe the daemon when no traffic arrived for this long while active. */
  idleProbeMs?: number;
  probeTimeoutMs?: number;
  backoffMs?: readonly number[];
  /** The shell checks or replaces the link when the app comes back (SSHConnection.wake). */
  shellWakesLink?: boolean;
  log?: (level: "debug" | "info" | "warn" | "error", message: string, data?: unknown) => void;
}

/**
 * How long the link may take to answer when the app comes back, by how long it
 * was away: iOS leaves a suspended app's socket looking open long after the
 * other side is gone, and a new link is up in half a second. Past the last
 * step it is not even asked.
 */
const RETURN_DEADLINES_MS: readonly (readonly [awayMs: number, answerMs: number])[] = [[30_000, 900], [120_000, 600], [600_000, 350]];

/** What the last return to the app did with the link (ops/startup.ts reports it). */
export interface ResumeLink {
  at: number;
  awayMs: number;
  /** The link that was there answered after this long. */
  answeredMs?: number;
  /** A new one was made. */
  fresh?: true;
}

/** 160 kbit/s: slower than any link worth waiting for. */
const UPLOAD_BYTES_PER_MS = 20;
const SMALL_UPLOAD = 64 * 1024;

interface Pending {
  /** Carries photos or a recording. */
  upload?: true;
  beforeWrite?: () => void;
  handedOff?: boolean;
  stop?: Extract<Command, { type: "abort" }>;
  reqId: string;
  deadline: number;
  expire(): void;
  history?: { base: HistoryBase; retry: Command };
  type: string;
  generation: number;
  resolve(e: Event): void;
  reject(err: Error): void;
  accept?: (e: Event) => boolean;
  resolveOn?: (e: Event) => boolean;
  timer: ReturnType<typeof setTimeout>;
}

export interface ConnectedContext {
  /** Write a command during the handshake (before `ready`). */
  send(cmd: Command): void;
  request(cmd: Command, options?: RequestOptions): Promise<Event>;
  /** True for the first connection of this client instance. */
  first: boolean;
}

export class DaemonClient {
  readonly status: ReadonlySignal<DaemonStatus>;
  readonly ssh: ReadonlySignal<SSHState | null>;
  /** Last error that caused a disconnect or failed connect (human readable). */
  readonly lastError: ReadonlySignal<string | null>;
  /** Round-trip of the last probe/bootstrap ping, ms. */
  readonly latencyMs: ReadonlySignal<number | null>;
  /** Increments on every successful handshake. */
  readonly connections: ReadonlySignal<number>;

  private readonly statusS = signal<DaemonStatus>("offline");
  private readonly sshS = signal<SSHState | null>(null);
  private readonly errorS = signal<string | null>(null);
  private readonly latencyS = signal<number | null>(null);
  private readonly connectionsS = signal(0);

  private readonly port: number;
  private readonly opts: Required<Omit<DaemonClientOptions, "port" | "lanePort" | "log">>;
  private readonly log: NonNullable<DaemonClientOptions["log"]>;
  private channelId: string | null = null;
  private readonly lanePort: number;
  /** The lane's reader for the channel that runs on it. */
  private lane: { channelId: string; reader: LaneReader; greeted: boolean } | null = null;
  private laneRetryAt = 0;
  /** Extra client_capabilities fields for each (re)connection, e.g. the scratchpad hashes held. */
  capabilityExtras: (() => Partial<Omit<ClientCapabilitiesCommand, "type" | "capabilities">>) | null = null;
  private generation = 0;
  private connecting = false;
  private stopped = true;
  private attempt = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private probeTimer: ReturnType<typeof setInterval> | null = null;
  private lastInboundAt = 0;
  private appActive = true;
  private backgroundedAt = 0;
  resumed: ResumeLink | null = null;
  private network?: string;
  private writeChain: Promise<unknown> = Promise.resolve();
  private dialed: Promise<string | null> | null = null;
  private reqSeq = 0;
  private taggedSends = false;
  private takesVoice = true;
  private negotiatedEpoch?: string;
  private taggedSidebarUndo = false;

  /** Negotiated by the readiness probe on this channel only. */
  get directSendIds(): boolean { return this.taggedSends; }
  /** Takes recordings for every model. Assumed until a daemon has said otherwise, so one made offline can wait. */
  get voiceMessages(): boolean { return this.takesVoice; }
  /** Capture alongside a fresh ID, never when retrying or serializing an old one. */
  get deliveryEpoch(): string | undefined { return this.negotiatedEpoch; }
  get sidebarUndoAck(): boolean { return this.taggedSidebarUndo; }

  private readonly pending = new Map<string, Pending>();
  private readonly eventListeners = new Set<(events: Event[]) => void>();
  private readonly connectedHooks = new Set<(ctx: ConnectedContext) => void | Promise<void>>();
  private readonly readyWaiters = new Set<() => void>();
  private readonly unsubs: (() => void)[] = [];

  constructor(private readonly bridge: Bridge, options: DaemonClientOptions = {}) {
    this.port = options.port ?? DAEMON_PORT;
    this.lanePort = options.lanePort ?? (options.port === undefined ? LANE_PORT : 0);
    this.opts = {
      requestTimeoutMs: options.requestTimeoutMs ?? 20_000,
      handshakeTimeoutMs: options.handshakeTimeoutMs ?? 20_000,
      idleProbeMs: options.idleProbeMs ?? 25_000,
      probeTimeoutMs: options.probeTimeoutMs ?? 8_000,
      shellWakesLink: options.shellWakesLink ?? false,
      backoffMs: options.backoffMs ?? [250, 500, 1000, 2000, 4000, 8000],
    };
    this.log = options.log ?? (() => {});
    this.status = this.statusS;
    this.ssh = this.sshS;
    this.lastError = this.errorS;
    this.latencyMs = this.latencyS;
    this.connections = this.connectionsS;
  }

  // ── lifecycle ─────────────────────────────────────────────────────

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    if (!this.dialed) { this.sshS.value = null; this.watchSsh(); }
    this.unsubs.push(
      this.bridge.on("channel.lines", (e) => {
        if (e.channelId === this.channelId) this.receive(e.channelId, e.lines);
      }),
      this.bridge.on("channel.data", (e) => {
        if (e.channelId === this.channelId && this.lane?.channelId === e.channelId) this.receiveLane(e.channelId, e.base64);
      }),
      this.bridge.on("channel.closed", (e) => {
        if (e.channelId === this.channelId) this.handleClosed(e.error ?? "The daemon channel closed.");
      }),
      this.bridge.on("app.state", (e) => this.setAppState(e.state)),
      this.bridge.on("network", (e) => {
        const before = this.network;
        this.network = e.interface;
        if (e.status === "satisfied" && before && e.interface && before !== e.interface) this.networkChanged();
      }),
    );
    this.probeTimer = setInterval(() => this.idleProbe(), Math.max(1000, Math.floor(this.opts.idleProbeMs / 2)));
    void this.connect();
  }

  /**
   * Before the app is drawn: with the link already up, asks the shell for the
   * channel, which is a round trip to whale. `start` finds it open or on its way.
   */
  dial(): void {
    if (!this.stopped || this.dialed) return;
    this.watchSsh();
    this.dialed = (async () => {
      const status = await this.bridge.call("ssh.status");
      this.sshS.value ??= status;
      return this.sshS.peek()?.state === "connected" ? await this.openChannel() : null;
    })().catch(() => null);
  }

  private watchSsh(): void {
    this.unsubs.push(this.bridge.on("ssh.state", (s) => {
      const { type: _t, ...state } = s;
      this.sshS.value = state;
      if (state.state === "connected" && !this.channelId) this.connectSoon(0);
    }));
  }

  /** On the lane when the server has one, else on the daemon's own port. */
  private async openChannel(): Promise<string> {
    if (this.lanePort && Date.now() >= this.laneRetryAt) {
      try {
        const { channelId } = await this.bridge.call("channel.open", { port: this.lanePort, framing: "raw" });
        this.lane = { channelId, reader: new LaneReader(), greeted: false };
        return channelId;
      } catch (err) {
        if (this.sshS.peek()?.state !== "connected") throw err;
        this.laneRetryAt = Date.now() + LANE_RETRY_MS;
      }
    }
    return (await this.bridge.call("channel.open", { port: this.port, framing: "lines" })).channelId;
  }

  private receiveLane(channelId: string, base64: string): void {
    const { reader } = this.lane!;
    const before = reader.wire;
    let lines: string[];
    try {
      lines = reader.push(base64);
    } catch (err) {
      this.log("warn", "unreadable lane data; using the daemon's port", errorText(err));
      this.laneRetryAt = Date.now() + LANE_RETRY_MS;
      this.reconnect("The connection carried something unreadable.");
      return;
    }
    this.inbound.wire += reader.wire - before;
    if (lines.length) this.receive(channelId, lines);
    else this.lastInboundAt = Date.now();
  }

  stop(): void {
    this.stopped = true;
    for (const u of this.unsubs.splice(0)) u();
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.probeTimer) clearInterval(this.probeTimer);
    this.retryTimer = this.probeTimer = null;
    const id = this.channelId;
    this.handleClosed("stopped", false);
    if (id) this.bridge.send("channel.close", { channelId: id });
  }

  /** Drop the current channel (if any) and connect again now. */
  reconnect(reason = "reconnect requested"): void {
    const id = this.channelId;
    if (id) {
      this.handleClosed(reason);
      this.bridge.send("channel.close", { channelId: id });
    }
    this.attempt = 0;
    this.connectSoon(0);
  }

  onEvents(listener: (events: Event[]) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  /** Runs on every (re)connection after client_capabilities, before the bootstrap ping. */
  onConnected(hook: (ctx: ConnectedContext) => void | Promise<void>): () => void {
    this.connectedHooks.add(hook);
    return () => this.connectedHooks.delete(hook);
  }

  setAppState(state: "active" | "inactive" | "background"): void {
    this.appActive = state === "active";
    if (state === "background") {
      this.backgroundedAt = Date.now();
      return;
    }
    // iOS calls the app inactive while it slides back in: the link starts then, not when it is there.
    const awayMs = this.backgroundedAt ? Date.now() - this.backgroundedAt : 0;
    const back = !!this.backgroundedAt;
    this.backgroundedAt = 0;
    if (back) void this.comeBack(awayMs);
    else if (this.appActive && !this.channelId) {
      this.attempt = 0;
      this.connectSoon(0);
    }
  }

  private async comeBack(awayMs: number): Promise<void> {
    if (this.stopped) return;
    this.resumed = { at: Date.now(), awayMs };
    // Its own check began before this page even ran again.
    if (this.opts.shellWakesLink) {
      if (!this.channelId) { this.attempt = 0; this.connectSoon(0); }
      return;
    }
    const ssh = this.sshS.peek()?.state;
    if (this.channelId) {
      const answerMs = RETURN_DEADLINES_MS.find(([away]) => awayMs < away)?.[1];
      if (answerMs !== undefined) return void await this.checkLink(answerMs);
    } else if (ssh !== "connecting" || awayMs < 3000) {
      this.attempt = 0;
      this.connectSoon(0);
      // The shell may be waiting out a long retry delay.
      if (ssh && ssh !== "connected") void this.bridge.call("ssh.connect").catch(() => {});
      return;
    }
    await this.freshLink("New link after the app was away.");
  }

  /** The phone changed networks: a socket of the old one rarely says that it is dead. */
  networkChanged(): void {
    if (this.appActive && this.channelId) void this.checkLink(600);
  }

  /** An answer within `answerMs`, or a new link. */
  private async checkLink(answerMs: number): Promise<void> {
    // A ping sent before suspension, or bytes queued by the shell while
    // suspended, cannot prove the resumed channel still works both ways.
    const probe = this.probing = Symbol();
    const t0 = Date.now();
    try {
      await this.request({ type: "ping", updateStatusOnly: true }, { timeoutMs: answerMs, waitForReady: false, accept: (e) => e.type === "pong" });
      if (this.probing !== probe) return;
      this.latencyS.value = Date.now() - t0;
      if (this.resumed) this.resumed.answeredMs = Date.now() - t0;
    } catch (err) {
      if (this.probing !== probe || err instanceof ConnectionLostError) return;
      await this.freshLink("The link did not answer.");
    } finally {
      if (this.probing === probe) this.probing = null;
    }
  }

  /** Leave the old SSH connection behind, whatever state it is in, and make a new one now. */
  private async freshLink(reason: string): Promise<void> {
    if (this.resumed) this.resumed.fresh = true;
    this.handleClosed(reason);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.attempt = 0;
    try {
      await this.bridge.call("ssh.disconnect");
      // Its "connected" event opens the channel.
      await this.bridge.call("ssh.connect");
    } catch (err) {
      this.log("warn", "could not replace the link", errorText(err));
      this.connectSoon(0);
    }
  }

  // ── commands ──────────────────────────────────────────────────────

  /** Fire-and-forget. A missing channel or a failed check at handoff skips the write. */
  send(cmd: Command, canWrite?: () => boolean): boolean {
    if (!this.channelId || this.statusS.value === "connecting") return false;
    this.write(cmd, undefined, canWrite);
    return true;
  }

  newReqId(prefix = "w"): string {
    this.reqSeq += 1;
    return `${prefix}-${this.reqSeq.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  }

  /** Send a command and resolve with the first event carrying its reqId (`error` rejects). */
  async request<E extends Event = Event>(cmd: Command, options: RequestOptions = {}): Promise<E> {
    const upload = options.uploadBytes ?? 0;
    const timeoutMs = (options.timeoutMs ?? this.opts.requestTimeoutMs) + upload / UPLOAD_BYTES_PER_MS;
    const started = Date.now();
    if (options.waitForReady !== false && this.statusS.value !== "ready") {
      await this.waitForReady(timeoutMs);
    }
    const remaining = Math.max(1, timeoutMs - (Date.now() - started));
    const reqId = (cmd as { reqId?: string }).reqId ?? this.newReqId(cmd.type.replace(/_/g, "").slice(0, 8));
    const withId = { ...cmd, reqId } as Command;
    const { signal } = options;
    let onAbort: (() => void) | undefined;
    const response = new Promise<E>((resolve, reject) => {
      if (!this.channelId) return reject(new ConnectionLostError("Not connected to the daemon."));
      const expire = () => {
        clearTimeout(pending.timer);
        if (this.pending.get(reqId) === pending) this.pending.delete(reqId);
        reject(new RequestTimeoutError(cmd.type, timeoutMs));
      };
      const base = options.historyBase;
      const history = base && withId.type === "load_conversation" && base.convId === withId.convId && !withId.initialBackfill
        ? { base, retry: withId } : undefined;
      const stop = withId.type === "abort" && withId.expectedTurnId ? withId : undefined;
      const pending: Pending = {
        reqId, stop, history, type: cmd.type, generation: this.generation, beforeWrite: options.beforeWrite,
        resolve: resolve as (e: Event) => void, reject, accept: options.accept, resolveOn: options.resolveOn,
        deadline: started + timeoutMs, expire, timer: setTimeout(expire, remaining), ...(upload > SMALL_UPLOAD ? { upload: true } : {}),
      };
      this.pending.set(reqId, pending);
      if (signal) {
        onAbort = () => {
          if (this.pending.get(reqId) !== pending) return;
          this.pending.delete(reqId);
          clearTimeout(pending.timer);
          reject(signal.reason);
        };
        if (signal.aborted) return onAbort();
        signal.addEventListener("abort", onAbort, { once: true });
      }
      if (history && withId.type === "load_conversation") this.write({ ...withId, cachedEntryHashes: history.base.hashes }, pending);
      else this.write(withId, pending);
    });
    return signal ? response.finally(() => {
      if (onAbort) signal.removeEventListener("abort", onAbort);
    }) : response;
  }

  waitForReady(timeoutMs = this.opts.requestTimeoutMs): Promise<void> {
    if (this.statusS.value === "ready") return Promise.resolve();
    return new Promise((resolve, reject) => {
      const done = () => { clearTimeout(timer); this.readyWaiters.delete(done); resolve(); };
      const timer = setTimeout(() => {
        this.readyWaiters.delete(done);
        reject(new ConnectionLostError("Not connected to the daemon."));
      }, timeoutMs);
      this.readyWaiters.add(done);
    });
  }

  // ── internals ─────────────────────────────────────────────────────

  private connectSoon(delayMs: number): void {
    if (this.stopped || this.channelId || this.connecting) return;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.connect();
    }, delayMs);
  }

  private async connect(): Promise<void> {
    if (this.stopped || this.channelId || this.connecting) return;
    this.connecting = true;
    this.statusS.value = "connecting";
    let channelId: string;
    try {
      // One status read shared with the UI. A pushed update outranks the
      // response if the native tunnel changed while the read was in flight.
      const status = this.sshS.peek() ?? (await this.bridge.call("ssh.status"));
      const ssh = this.sshS.peek() ?? status;
      this.sshS.value = ssh;
      if (ssh.state !== "connected") {
        // The shell reconnects SSH by itself; we resume on its ssh.state event.
        this.connecting = false;
        this.statusS.value = "offline";
        if (ssh.state === "idle" || ssh.state === "failed") void this.bridge.call("ssh.connect").catch(() => {});
        return;
      }
      this.sidebarScope = `${ssh.host}|${ssh.hostKeyFingerprint}`;
      const dialed = this.dialed;
      this.dialed = null;
      channelId = (await dialed) ?? await this.openChannel();
    } catch (err) {
      this.connecting = false;
      this.statusS.value = "offline";
      this.errorS.value = errorText(err);
      this.scheduleRetry();
      return;
    }
    if (this.stopped) {
      this.connecting = false;
      this.bridge.send("channel.close", { channelId });
      return;
    }
    this.channelId = channelId;
    this.generation += 1;
    this.connecting = false;
    this.lastInboundAt = Date.now();
    this.statusS.value = "handshaking";
    const generation = this.generation;
    const first = this.connectionsS.value === 0;
    try {
      this.write({ type: "client_capabilities", capabilities: CLIENT_CAPABILITIES, ...this.capabilityExtras?.() });
      // Retry only a Stop bound to the original turn. Keep its request id and
      // original timeout, including when the app has been suspended past it.
      for (const p of this.pending.values()) {
        if (p.stop && p.generation !== generation) {
          p.generation = generation;
          this.write(p.stop, p);
        }
      }
      const ctx: ConnectedContext = {
        send: (cmd) => { if (this.generation === generation) this.write(cmd); },
        request: (cmd, options) => this.request(cmd, { ...options, waitForReady: false }),
        first,
      };
      for (const hook of this.connectedHooks) {
        try { await hook(ctx); } catch (err) { this.log("warn", "connect hook failed", errorText(err)); }
      }
      // The open chat is already asked for; the digest only has to precede the bootstrap ping
      // (capabilities add up, so a second message carries it).
      const sidebarDigest = await this.sidebarDigest();
      if (this.generation !== generation) return;
      if (sidebarDigest) this.write({ type: "client_capabilities", capabilities: ["sidebar-digest-sync"], sidebarDigest });
      const t0 = Date.now();
      const pong = await this.request({ type: "ping" }, { timeoutMs: this.opts.handshakeTimeoutMs, waitForReady: false, accept: (e) => e.type === "pong" });
      if (this.generation !== generation) return;
      this.taggedSends = pong.type === "pong" && pong.directSendIds === true;
      this.takesVoice = pong.type === "pong" && pong.voiceMessages === true;
      this.negotiatedEpoch = pong.type === "pong" ? pong.deliveryEpoch : undefined;
      this.taggedSidebarUndo = pong.type === "pong" && pong.sidebarUndoAck === true;
      this.latencyS.value = Date.now() - t0;
      this.attempt = 0;
      this.errorS.value = null;
      this.statusS.value = "ready";
      this.connectionsS.value += 1;
      for (const w of [...this.readyWaiters]) w();
    } catch (err) {
      if (this.generation !== generation) return;
      this.log("warn", "daemon handshake failed", errorText(err));
      this.errorS.value = err instanceof RequestTimeoutError ? "SSH opened, but the daemon did not answer its readiness probe." : errorText(err);
      const id = this.channelId;
      // A lane that opens but does not answer must not be all there is.
      if (this.lane?.channelId === id) this.laneRetryAt = Date.now() + LANE_RETRY_MS;
      this.handleClosed(this.errorS.value);
      if (id) this.bridge.send("channel.close", { channelId: id });
    }
  }

  private scheduleRetry(): void {
    const steps = this.opts.backoffMs;
    const base = steps[Math.min(this.attempt, steps.length - 1)] ?? 1000;
    this.attempt += 1;
    this.connectSoon(base * (0.8 + Math.random() * 0.4));
  }

  private handleClosed(error: string, retry = true): void {
    this.settleUnparsed(true);
    if (!this.channelId && this.statusS.value === "offline" && retry) return;
    this.channelId = null;
    this.taggedSends = false;
    this.negotiatedEpoch = undefined;
    this.taggedSidebarUndo = false;
    this.generation += 1;
    this.statusS.value = "offline";
    if (error && error !== "stopped") this.errorS.value = error;
    this.sidebarFirstPage = null;
    this.probing = null;
    if (this.resumed && Date.now() - this.resumed.at < 5_000) this.resumed.fresh = true;
    this.writeChain = Promise.resolve();
    for (const [id, p] of this.pending) {
      if (retry && p.stop) continue;
      clearTimeout(p.timer);
      p.reject(new ConnectionLostError());
      this.pending.delete(id);
    }
    if (retry && !this.stopped) this.scheduleRetry();
  }

  private write(cmd: Command, pending?: Pending, canWrite?: () => boolean): void {
    const channelId = this.channelId;
    if (!channelId) return;
    const data = JSON.stringify(cmd) + "\n";
    this.writeChain = this.writeChain.then(() => {
      if (this.channelId !== channelId || (canWrite && !canWrite())) return;
      // An earlier write may have held the channel past this request's
      // timeout. After suspension even its timer may not have run yet.
      if (pending) {
        if (this.pending.get(pending.reqId) !== pending) return;
        if (Date.now() >= pending.deadline) return pending.expire();
        try {
          pending.beforeWrite?.();
          pending.handedOff = true;
        } catch (err) {
          this.pending.delete(pending.reqId);
          clearTimeout(pending.timer);
          pending.reject(err instanceof Error ? err : new Error(errorText(err)));
          return;
        }
      }
      const lane = this.lane?.channelId === channelId && !this.lane.greeted ? this.lane : null;
      if (lane) lane.greeted = true;
      return this.bridge.call("channel.write", { channelId, data: lane ? LANE_HEAD + data : data });
    }).catch((err) => {
      if (this.channelId !== channelId) return;
      this.log("warn", "channel write failed", errorText(err));
      this.handleClosed(errorText(err));
      this.bridge.send("channel.close", { channelId });
      void this.bridge.call("ssh.connect").catch(() => {});
    });
  }

  /** sidebar-digest-sync: the held conversation list (loaded from storage by the app, kept current here). */
  readonly sidebarCache = new SidebarCache();
  /** Keep the channel's original daemon even if SSH is reconnecting while
   * native drains its last lines. A delta is never a complete list. */
  private sidebarScope = "";
  /** Resolves when the stored list is loaded; the first handshake waits for it briefly. */
  sidebarCacheLoaded: Promise<void> | null = null;

  private async sidebarDigest(): Promise<SidebarDigest | null> {
    const scope = this.sidebarScope;
    if (this.sidebarCacheLoaded) await Promise.race([this.sidebarCacheLoaded, new Promise((r) => setTimeout(r, 1500))]);
    try {
      return await this.sidebarCache.beginSync(scope);
    } catch {
      this.sidebarCache.cancelSync();
      return null;
    }
  }

  /** What came in since the app started: characters, what of it crossed on the lane as bytes, and the largest line per event type (startup timing). */
  readonly inbound = { chars: 0, wire: 0, lines: 0, largest: new Map<string, number>() };

  /** A line that did not parse, until its channel closes (cut short) or the grace ends (a bad line). */
  private unparsed: { channelId: string; line: string; error: string; timer: ReturnType<typeof setTimeout> } | null = null;

  private holdUnparsed(channelId: string, line: string, err: unknown): void {
    this.settleUnparsed(false);
    const timer = setTimeout(() => this.settleUnparsed(false), UNPARSED_CLOSE_GRACE_MS);
    this.unparsed = { channelId, line, error: errorText(err), timer };
  }

  /**
   * `closed`: the channel went away right after the line, so it is the tail of
   * a message the link cut off; the reconnect's bootstrap resends that state.
   * Otherwise the daemon line itself was bad: report it and ask again for what
   * it carried.
   */
  private settleUnparsed(closed: boolean): void {
    const held = this.unparsed;
    if (!held) return;
    this.unparsed = null;
    clearTimeout(held.timer);
    const { line } = held;
    const type = /^\{"type":"([^"\\]{1,64})"/.exec(line)?.[1] ?? null;
    if (closed) {
      this.log("info", "daemon channel closed mid-line", { type, chars: line.length });
      return;
    }
    this.log("warn", "unparseable daemon line", {
      type,
      chars: line.length,
      error: held.error.slice(0, 160),
      head: line.slice(0, 200),
      tail: line.slice(-160),
      // Where a second message starts inside this one (two lines run together), or -1.
      embedded: line.indexOf('{"type":"', 1),
    });
    if (type === "conversations_list" && this.channelId === held.channelId) this.write({ type: "list_conversations" });
  }

  /** A partial list can paint immediately, but only a complete snapshot
   * can seed the digest or reconcile missing chats. Scoped to this channel. */
  private sidebarFirstPage: ConversationsListEvent | null = null;

  private receive(channelId: string, lines: string[]): void {
    this.lastInboundAt = Date.now();
    const t0 = performance.now();
    const events: Event[] = [];
    for (const line of lines) {
      if (!line || line === "\r") continue;
      this.inbound.chars += line.length;
      this.inbound.lines += 1;
      let parsed: { type?: unknown } | null;
      try {
        parsed = JSON.parse(line);
      } catch (err) {
        this.holdUnparsed(channelId, line, err);
        continue;
      }
      // Any other line proves the channel was still delivering: a held line was bad, not cut off.
      this.settleUnparsed(false);
      if (!parsed || typeof parsed.type !== "string") continue;
      if (line.length > (this.inbound.largest.get(parsed.type) ?? 0)) this.inbound.largest.set(parsed.type, line.length);
      if (parsed.type === "conversations_list") {
        const list = parsed as ConversationsListEvent;
        const first = this.sidebarFirstPage;
        this.sidebarFirstPage = null;
        if (list.sidebarPartial) {
          this.sidebarFirstPage = list;
          events.push(list);
          continue;
        }
        if (list.sidebarRest) {
          if (!first || first.sidebarPartial?.remaining !== list.conversations.length) {
            this.write({ type: "list_conversations" });
            continue;
          }
          const complete: ConversationsListEvent = {
            type: "conversations_list", folders: first.folders ?? [],
            conversations: [...first.conversations, ...list.conversations],
          };
          parsed = complete;
        }
      }
      if (parsed.type === "conversation_loaded" && "entryOrder" in parsed) {
        const page = parsed as Extract<Event, { type: "conversation_loaded" }>;
        const pending = page.reqId && this.pending.get(page.reqId);
        // A late delta with no request base must never reach the transcript.
        if (!pending || !pending.history) continue;
        const full = expandHistory(page, pending.history.base);
        if (!full) {
          this.write(pending.history.retry, pending);
          delete pending.history;
          continue;
        }
        parsed = full;
      }
      let event: Event | null;
      try {
        event = this.sidebarCache.receive(parsed as Event, this.sidebarScope);
      } catch (err) {
        // The held copy is off: rebuild it from a whole list; a plain event still goes through.
        this.log("warn", "sidebar copy could not apply an event", { type: parsed.type, error: errorText(err) });
        const delta = "sidebarBuckets" in parsed && (parsed as { sidebarBuckets?: unknown }).sidebarBuckets;
        if (!delta) events.push(parsed as Event);
        event = null;
      }
      // A delta this copy cannot rebuild: ask for the whole list.
      if (event) events.push(event);
      else this.write({ type: "list_conversations" });
    }
    if (!events.length) return;
    const parseMs = performance.now() - t0;
    if (parseMs > 16) this.log("debug", `slow parse ${parseMs.toFixed(1)} ms for ${lines.length} lines (${lines.reduce((n, l) => n + l.length, 0)} chars)`);
    // State first, then request continuations: awaiting code sees the applied event.
    for (const l of this.eventListeners) {
      try { l(events); } catch (err) { this.log("error", "event listener threw", errorText(err)); }
    }
    // A peer's patch or stream start can precede our refusal in the same
    // native batch. Prefer an explicit reply over any broadcast match.
    for (const e of events) {
      const reqId = (e as { reqId?: string }).reqId;
      if (!reqId) continue;
      const p = this.pending.get(reqId);
      if (!p) continue;
      if (e.type === "error") {
        clearTimeout(p.timer);
        this.pending.delete(reqId);
        p.reject(new DaemonError(e.message, e));
        continue;
      }
      if (p.accept && !p.accept(e)) continue;
      clearTimeout(p.timer);
      this.pending.delete(reqId);
      p.resolve(e);
    }
    for (const e of events) {
      if (!this.pending.size) break;
      for (const [id, p] of this.pending) {
        // A peer's broadcast cannot confirm a command waiting behind an
        // upload. Stop is different: completion makes the abort obsolete.
        if (p.resolveOn?.(e) && (p.handedOff || p.type === "abort")) {
          clearTimeout(p.timer);
          this.pending.delete(id);
          p.resolve(e);
        }
      }
    }
  }

  private idleProbe(): void {
    if (this.statusS.value !== "ready" || !this.appActive) return;
    if (Date.now() - this.lastInboundAt < this.opts.idleProbeMs) return;
    // A ping would wait behind the upload and call a slow link dead.
    for (const p of this.pending.values()) if (p.upload && p.handedOff) return;
    void this.probe(this.opts.probeTimeoutMs);
  }

  private probing: symbol | null = null;
  /** Cheap ping; a timeout means the channel is dead even if SSH did not notice. */
  async probe(timeoutMs = this.opts.probeTimeoutMs): Promise<boolean> {
    if (!this.channelId || this.probing) return false;
    const probe = this.probing = Symbol();
    const t0 = Date.now();
    try {
      await this.request({ type: "ping", updateStatusOnly: true }, { timeoutMs, waitForReady: false, accept: (e) => e.type === "pong" });
      if (this.probing !== probe) return false;
      this.latencyS.value = Date.now() - t0;
      return true;
    } catch (err) {
      if (this.probing !== probe) return false;
      // Bytes arrived while the pong waited behind them (a catch-up on a slow link): the channel is alive.
      if (err instanceof RequestTimeoutError && this.lastInboundAt > t0) return true;
      if (!(err instanceof ConnectionLostError)) {
        this.log("warn", "daemon liveness probe failed; reconnecting", errorText(err));
        this.reconnect("The daemon stopped answering.");
        void this.bridge.call("ssh.connect").catch(() => {});
      }
      return false;
    } finally {
      if (this.probing === probe) this.probing = null;
    }
  }
}

function errorText(err: unknown): string {
  if (err instanceof Error) return err.message;
  return typeof err === "string" ? err : String(err);
}
