/**
 * Completion notifications, tap routing, badge and background grace (§16).
 *
 * A notification fires for ANY conversation whose summary goes from
 * streaming to not streaming with no stop reason and no pending work
 * (tui/src/ping.ts + main.ts), unless muted, unless that chat is on screen
 * with the app active, and at most once per conversation per 5 s. Title is
 * the conversation title, body the first line of the final response,
 * threadId + data carry the convId.
 */
import { effect, signal } from "@preact/signals";
import type { NotificationAuthorization } from "../../bridge/types";
import type { ConversationLoadedEvent, ConversationSummary, ConversationUpdatedEvent, DisplayEntry, Event } from "../../daemon/types";
import type { App } from "../app";

export const THROTTLE_MS = 5_000;
export const DENIED_MESSAGE = "Notifications are disabled in iPhone Settings.";
const SNIPPET_MAX = 160;
const SNIPPET_TIMEOUT_MS = 3_000;
const TAP_PENDING_MS = 120_000;
/** load_conversation answers with this reqId prefix only feed a notification body. */
export const SNIPPET_REQ_PREFIX = "notif-";

export interface CompletionInput {
  prev: Pick<ConversationSummary, "streaming"> | undefined;
  next: ConversationSummary;
  streamStopReason?: unknown;
  queued: number;
}

/** Whether a sleeping Chrono turn still owns model work (taskvisibility.ts hasInProgressModelWork). */
function inProgress(c: Pick<ConversationSummary, "streaming" | "tasks">): boolean {
  if (c.streaming) return true;
  return !!c.tasks?.some((t) => t.kind === "chrono" && (t.chronoMode === "sleep" || (t.chronoMode === "wait" && t.id.startsWith("chrono:wait:"))));
}

/** The daemon's "whole turn chain settled" transition (shouldPingForStreamCompletion). */
export function isCompletion({ prev, next, streamStopReason, queued }: CompletionInput): boolean {
  return streamStopReason === undefined && !!prev?.streaming && !next.streaming && !inProgress(next) && queued === 0;
}

/** First non-empty line of the last assistant text, trimmed to the banner size. */
export function snippetFromText(text: string | null | undefined): string | null {
  if (!text) return null;
  const line = text.split("\n").map((l) => l.replace(/^[#>*\-\s`]+/, "").trim()).find(Boolean);
  if (!line) return null;
  return line.length > SNIPPET_MAX ? `${line.slice(0, SNIPPET_MAX - 1)}…` : line;
}

/**
 * Last assistant text of a set of display entries (+ live tail). A user
 * message queued right behind the finished turn may already follow it, so
 * trailing user entries are skipped until the first answer.
 */
export function lastAssistantText(entries: readonly DisplayEntry[], pending?: ConversationLoadedEvent["pendingAI"]): string | null {
  const fromBlocks = (blocks: readonly { type: string; text?: string }[]) => {
    for (let i = blocks.length - 1; i >= 0; i--) {
      const b = blocks[i]!;
      if (b.type === "text" && b.text?.trim()) return b.text;
    }
    return null;
  };
  if (pending) {
    const t = fromBlocks(pending.blocks as { type: string; text?: string }[]);
    if (t) return t;
  }
  let seenAi = false;
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i]!;
    if (e.type === "ai") {
      seenAi = true;
      const t = fromBlocks(e.blocks as { type: string; text?: string }[]);
      if (t) return t;
    }
    if (e.type === "user" && seenAi) return null;
  }
  return null;
}

/** The daemon-owned placeholder "pending" means the title is still being generated. */
export function notificationTitle(title: string | undefined): string {
  const t = title?.trim();
  return t && t !== "pending" ? t : "New chat";
}

export class CompletionNotifier {
  readonly authorization = signal<NotificationAuthorization | "unknown">("unknown");
  readonly error = signal<string | null>(null);
  readonly pushToken = signal<{ token: string; environment: string; at: number } | null>(null);
  readonly pushError = signal<string | null>(null);
  /** Posted this session (for diagnostics). */
  readonly posted = signal(0);
  private readonly recent = new Map<string, number>();
  private pendingTap: { convId: string; until: number } | null = null;
  private readonly disposers: (() => void)[] = [];
  private backgroundActive = false;
  private badge = -1;
  private badgeTimer: ReturnType<typeof setTimeout> | null = null;
  private pushRequested = false;

  constructor(private readonly app: App) {}

  get enabled(): boolean {
    return this.app.settings.value.value.notifyOnComplete;
  }

  start(): void {
    const { app } = this;
    const b = app.bridge;
    this.disposers.push(
      b.on("push.token", (e) => {
        const v = { token: e.token, environment: e.environment, at: Date.now() };
        this.pushToken.value = v;
        this.pushError.value = null;
        void app.persist.setJSON("push/token", v);
      }),
      b.on("push.error", (e) => { this.pushError.value = e.error; }),
      // Retry a pending notification tap whenever the sidebar changes.
      effect(() => {
        const convs = app.sidebar.conversations.value;
        const p = this.pendingTap;
        if (!p) return;
        if (Date.now() > p.until) { this.pendingTap = null; return; }
        if (convs.has(p.convId)) {
          this.pendingTap = null;
          queueMicrotask(() => app.openConversation(p.convId));
        }
      }),
      // Badge: unread, non-muted conversations.
      effect(() => {
        const n = app.sidebar.totals.value.unread;
        if (!app.sidebar.loaded.value) return;
        this.scheduleBadge(n);
      }),
      // Background grace while work that should notify (or the visible turn) is streaming.
      effect(() => {
        const open = app.ui.openConvId.value;
        const visible = open ? app.isStreaming(open) : false;
        let other = false;
        if (app.settings.value.value.notifyOnComplete) {
          for (const c of app.sidebar.conversations.value.values()) if (c.streaming && !c.notificationsMuted) { other = true; break; }
        }
        this.setBackgroundWork(visible || other);
      }),
    );
    void app.persist.getJSON<{ token: string; environment: string; at: number }>("push/token").then((t) => { if (t && !this.pushToken.peek()) this.pushToken.value = t; });
    void this.refreshAuthorization().then(() => this.maybeRegisterPush());
  }

  dispose(): void {
    for (const d of this.disposers.splice(0)) d();
    if (this.badgeTimer) clearTimeout(this.badgeTimer);
    if (this.backgroundActive) this.app.bridge.send("shell.setBackgroundWork", { active: false });
  }

  async refreshAuthorization(): Promise<void> {
    try {
      const s = await this.app.bridge.call("notifications.status");
      this.authorization.value = s.authorization;
      if (s.authorization === "denied" && this.enabled) this.error.value = DENIED_MESSAGE;
    } catch {
      // older shells / dev
    }
  }

  /** The Settings toggle: turning on asks for permission (PAR-310). */
  async setEnabled(next: boolean): Promise<boolean> {
    const { app } = this;
    if (!next) {
      app.settings.update({ notifyOnComplete: false });
      this.error.value = null;
      return true;
    }
    try {
      const s = await app.bridge.call("notifications.request");
      this.authorization.value = s.authorization;
      if (s.authorization === "denied" || s.authorization === "notDetermined") {
        this.error.value = DENIED_MESSAGE;
        return false;
      }
    } catch (err) {
      this.error.value = err instanceof Error ? err.message : String(err);
      return false;
    }
    this.error.value = null;
    app.settings.update({ notifyOnComplete: true });
    void this.maybeRegisterPush();
    return true;
  }

  /** push.register (feature-detected): the token is stored and shown; no relay exists yet (docs/PUSH.md). */
  async maybeRegisterPush(force = false): Promise<void> {
    const b = this.app.bridge;
    if (!b.has("push.register") || (!force && (this.pushRequested || !this.enabled))) return;
    const auth = this.authorization.peek();
    if (auth !== "authorized" && auth !== "provisional" && auth !== "ephemeral") return;
    this.pushRequested = true;
    try {
      await b.call("push.register");
    } catch (err) {
      this.pushError.value = err instanceof Error ? err.message : String(err);
    }
  }

  // ── completion ────────────────────────────────────────────────────

  /** Called for every daemon event before the App routes it. True = consumed. */
  observe(e: Event, prev: ConversationSummary | undefined): boolean {
    if (e.type === "conversation_loaded" && e.reqId?.startsWith(SNIPPET_REQ_PREFIX)) return true;
    if (e.type === "conversation_updated") this.onUpdated(e, prev);
    return false;
  }

  private onUpdated(e: ConversationUpdatedEvent, prev: ConversationSummary | undefined): void {
    const { app } = this;
    const next = e.summary;
    const queued = app.sidebar.queueByConv.value.get(next.id)?.length ?? 0;
    if (!isCompletion({ prev, next, streamStopReason: e.streamStopReason, queued })) return;
    if (!this.enabled || next.notificationsMuted) return;
    const onScreen = app.appState.value === "active" && app.ui.page.value === "chat" && app.ui.openConvId.value === next.id;
    if (onScreen) return;
    const now = Date.now();
    const last = this.recent.get(next.id);
    if (last !== undefined && now - last <= THROTTLE_MS) return;
    this.recent.set(next.id, now);
    if (this.recent.size > 100) for (const [k, t] of this.recent) if (now - t > 60_000) this.recent.delete(k);
    void this.post(next, now);
  }

  private async post(summary: ConversationSummary, at: number): Promise<void> {
    const body = (await this.snippet(summary.id)) ?? "Response finished";
    this.app.bridge.send("notifications.post", {
      id: `done-${summary.id}-${at}`,
      title: notificationTitle(summary.title),
      body,
      threadId: summary.id,
      data: { convId: summary.id },
    });
    this.posted.value += 1;
  }

  /** The final response's first line: from the local transcript, else a 1-turn read. */
  private async snippet(convId: string): Promise<string | null> {
    const { app } = this;
    const store = app.transcripts.peek(convId);
    const s = store?.current;
    if (s?.loaded && !s.pending) {
      for (let i = s.messages.length - 1; i >= 0; i--) {
        const m = s.messages[i]!;
        if (m.kind === "user") break;
        if (m.kind === "assistant") {
          const t = snippetFromText(lastAssistantText([{ type: "ai", blocks: m.blocks, metadata: null }]));
          if (t) return t;
        }
      }
    }
    if (app.client.status.value !== "ready") return null;
    const reqId = `${SNIPPET_REQ_PREFIX}${app.client.newReqId("load")}`;
    try {
      const e = await app.client.request<ConversationLoadedEvent>(
        { type: "load_conversation", reqId, convId, requestedAt: Date.now(), turns: 1 },
        { timeoutMs: SNIPPET_TIMEOUT_MS, accept: (ev) => ev.type === "conversation_loaded" },
      );
      return snippetFromText(lastAssistantText(e.entries, e.pendingAI));
    } catch {
      return null;
    } finally {
      // load_conversation subscribes; release it unless the user is in that chat.
      if (app.ui.openConvId.value !== convId) app.client.send({ type: "unsubscribe", convId });
    }
  }

  // ── taps ──────────────────────────────────────────────────────────

  /** notifications.tapped / hello.launch.notificationTap: open the chat as soon as it exists. */
  routeTap(data: unknown, threadId?: string): void {
    const d = data as { convId?: unknown; conversationID?: unknown } | undefined;
    const convId = typeof d?.convId === "string" ? d.convId : typeof d?.conversationID === "string" ? d.conversationID : threadId;
    if (!convId) return;
    if (this.app.sidebar.conversations.value.has(convId)) {
      this.pendingTap = null;
      this.app.openConversation(convId);
      return;
    }
    this.pendingTap = { convId, until: Date.now() + TAP_PENDING_MS };
  }

  // ── badge / background ────────────────────────────────────────────

  private scheduleBadge(n: number): void {
    if (this.badgeTimer) clearTimeout(this.badgeTimer);
    this.badgeTimer = setTimeout(() => {
      this.badgeTimer = null;
      if (n === this.badge) return;
      this.badge = n;
      this.app.bridge.send("notifications.setBadge", { count: n });
    }, 400);
  }

  private setBackgroundWork(active: boolean): void {
    if (active === this.backgroundActive) return;
    this.backgroundActive = active;
    this.app.bridge.send("shell.setBackgroundWork", { active, ...(active ? { reason: "turn streaming" } : {}) });
  }
}
