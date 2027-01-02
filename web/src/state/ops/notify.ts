/**
 * Completion notifications, tap routing, badge and background grace (§16).
 *
 * Notifications follow the TUI's pings (tui/src/ping.ts + main.ts, Exocortex
 * docs/owner-chat.md): only messages to the owner, never quiet work.
 *
 * - A message the agent sent him (`conversation_updated.ownerMessage`) in
 *   every view; the body is that message.
 * - In the chat view (the conversation has `ownerChat`, and Messages and Work
 *   are off): a turn ending as his reply (`conversation_updated.ownerReply`,
 *   sent even while queued quiet turns carry the chain on); the body is that
 *   reply.
 * - Elsewhere: the daemon's "chain he is waiting on settled" transition
 *   (streaming → not streaming, `ownerTurnFinished`, no stop reason, nothing
 *   queued); the body is the final response.
 *
 * While the app is away a sent message is iOS's own notification (ops/push.ts),
 * where whale has this phone's token.
 *
 * Never for a muted conversation, the chat on screen with the app active, or
 * more than once per conversation per 5 s. Title is the conversation title,
 * threadId + data carry the convId.
 */
import { effect, signal } from "@preact/signals";
import { RequestTimeoutError } from "../../daemon/client";
import type { NotificationAuthorization } from "../../bridge/types";
import { AGENT_MESSAGE_KIND, SENT_MESSAGE_KIND, type ConversationLoadedEvent, type ConversationSummary, type ConversationUpdatedEvent, type DisplayEntry, type Event } from "../../daemon/types";
import { plainText } from "../../util/plain-text";
import { clipText } from "../../util/text";
import type { App } from "../app";
import type { AssistantMsg } from "../transcript/model";
import { PushLink } from "./push";

export const THROTTLE_MS = 5_000;
export const DENIED_MESSAGE = "Notifications are disabled in iPhone Settings.";
const SNIPPET_MAX = 160;
/** iOS shows a few lines, and all of it held down. */
const MESSAGE_MAX = 800;
const SNIPPET_TIMEOUT_MS = 3_000;
const TAP_PENDING_MS = 120_000;
/** load_conversation answers with this reqId prefix only feed a notification body. */
export const SNIPPET_REQ_PREFIX = "notif-";

export interface CompletionInput {
  prev: Pick<ConversationSummary, "streaming"> | undefined;
  next: ConversationSummary;
  streamStopReason?: unknown;
  queued: number;
  /** The daemon's mark that the settled chain is one the owner started or joined. */
  ownerTurnFinished?: boolean;
}

/** Whether a sleeping Chrono turn still owns model work (taskvisibility.ts hasInProgressModelWork). */
function inProgress(c: Pick<ConversationSummary, "streaming" | "tasks">): boolean {
  if (c.streaming) return true;
  return !!c.tasks?.some((t) => t.kind === "chrono" && (t.chronoMode === "sleep" || (t.chronoMode === "wait" && t.id.startsWith("chrono:wait:"))));
}

/** The daemon's "whole turn chain settled" transition (shouldPingForStreamCompletion). */
export function isCompletion({ prev, next, streamStopReason, queued, ownerTurnFinished }: CompletionInput): boolean {
  return ownerTurnFinished === true && streamStopReason === undefined && !!prev?.streaming && !next.streaming && !inProgress(next) && queued === 0;
}

/**
 * What an update pings for (null: nothing): a sent message, his reply (chat
 * view), an error ending his turn (chat view, F14: posted only when the turn
 * really ended on one), or a settled chain he waits on.
 */
export type PingKind = "sent" | "reply" | "error" | "finished";

export function pingFor(e: Pick<ConversationUpdatedEvent, "summary" | "streamStopReason" | "ownerTurnFinished" | "ownerTurnFailed" | "ownerMessage" | "ownerReply">, prev: ConversationSummary | undefined, queued: number, chatView: boolean): PingKind | null {
  if (e.ownerMessage === true) return "sent";
  const chatPings = e.summary.ownerChat === true && chatView;
  // His chain that ended in an error pings once (the daemon's ownerTurnFailed, 50155c68); a clean end that sent nothing never does.
  if (chatPings) return e.ownerReply === true ? "reply" : e.ownerTurnFinished === true && e.ownerTurnFailed === true ? "error" : null;
  return isCompletion({ prev, next: e.summary, streamStopReason: e.streamStopReason, queued, ownerTurnFinished: e.ownerTurnFinished === true }) ? "finished" : null;
}

/** The newest message the agent sent the owner, in display entries. */
export function lastSentText(entries: readonly DisplayEntry[]): string | null {
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i]!;
    if (e.type === "system" && e.metadata?.kind === SENT_MESSAGE_KIND) return e.text;
  }
  return null;
}

/** The error that ended the latest turn (`✗ …` after the last message of his), in display entries. */
export function lastErrorText(entries: readonly DisplayEntry[]): string | null {
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i]!;
    if (e.type === "user" || (e.type === "system" && e.metadata?.kind === SENT_MESSAGE_KIND)) return null;
    if (e.type === "ai" && e.metadata?.ownerReply !== undefined) return null;
    if (e.type === "system" && e.metadata?.kind !== AGENT_MESSAGE_KIND && e.text.startsWith("✗") && e.text !== "✗ Interrupted") return e.text;
  }
  return null;
}

/** The newest reply to the owner (the turn stamped ownerReply), in display entries. */
export function lastReplyText(entries: readonly DisplayEntry[]): string | null {
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i]!;
    if (e.type !== "ai" || e.metadata?.ownerReply !== true) continue;
    // The stamped entry closes the turn; its text, else the turn's earlier parts'.
    for (let j = i; j >= 0 && entries[j]!.type !== "user"; j--) {
      const t = lastAssistantText([entries[j]!]);
      if (t) return t;
    }
    return null;
  }
  return null;
}

/** First non-empty line of the last assistant text, trimmed to the banner size. */
export function snippetFromText(text: string | null | undefined): string | null {
  if (!text) return null;
  // Skip blank and markup-only lines without splitting a whole reply.
  const start = text.search(/[^#>*\-\s`]/);
  if (start < 0) return null;
  const end = text.indexOf("\n", start);
  const line = text.slice(start, end < 0 ? undefined : end).trimEnd();
  return line.length > SNIPPET_MAX ? `${clipText(line, SNIPPET_MAX - 1)}…` : line;
}

/** A message of the agent's, whole: what a push of it shows. */
export function messageBody(text: string | null | undefined): string | null {
  const plain = text ? plainText(text.length > 4 * MESSAGE_MAX ? clipText(text, 4 * MESSAGE_MAX) : text) : "";
  return plain.length > MESSAGE_MAX ? `${clipText(plain, MESSAGE_MAX - 1)}…` : plain || null;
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

export function notificationChat(data: unknown, threadId?: string): string | undefined {
  const d = data as { convId?: unknown; conversationID?: unknown } | undefined;
  return typeof d?.convId === "string" ? d.convId : typeof d?.conversationID === "string" ? d.conversationID : threadId;
}

interface Delivery {
  at: number;
  pending: boolean;
  fallback?: { summary: ConversationSummary; kind: PingKind; at: number };
}

export class CompletionNotifier {
  readonly authorization = signal<NotificationAuthorization | "unknown">("unknown");
  readonly error = signal<string | null>(null);
  readonly push: PushLink;
  /** Posted this session (for diagnostics). */
  readonly posted = signal(0);
  private readonly recent = new Map<string, Delivery>();
  private pendingTap: { convId: string; until: number; navigation: number } | null = null;
  private readonly disposers: (() => void)[] = [];
  private readonly inFlight = signal(0);
  private backgroundActive = false;
  /** Messages since he left that are not in the daemon's unread count. */
  private readonly missed = signal(0);
  private badge = -1;
  private badgeTimer: ReturnType<typeof setTimeout> | null = null;
  private authRevision = 0;
  private toggleRevision = 0;
  private canPeek: Promise<boolean> | null = null;

  constructor(private readonly app: App) {
    this.push = new PushLink(app, () => {
      const on = this.enabled;
      return !on ? false : this.authorization.value === "unknown" ? null : this.authorized;
    }, (push) => void this.postPushed(push.convId, push.title, push.body));
  }

  get enabled(): boolean {
    return this.app.settings.value.value.notifyOnComplete;
  }

  get authorized(): boolean {
    const auth = this.authorization.value;
    return auth === "authorized" || auth === "provisional" || auth === "ephemeral";
  }

  start(): void {
    const { app } = this;
    this.disposers.push(
      // Permission may change in Settings. Wait for the foreground status
      // read before telling the daemon this phone can replace its fallback.
      effect(() => {
        if (app.appState.value !== "active") {
          this.authRevision++;
          this.authorization.value = "unknown";
        }
      }),
      // Older daemons ignore peek and mark the chat read. Check once per
      // connection when notifications are enabled, before any snippet reads.
      effect(() => {
        const status = app.client.status.value;
        if (!this.enabled || status === "offline" || status === "connecting") this.canPeek = null;
        else if (status === "ready") this.checkPeek();
      }),
      // Retry a pending notification tap whenever the sidebar changes.
      effect(() => {
        const convs = app.sidebar.conversations.value;
        const p = this.pendingTap;
        if (!p) return;
        if (app.ui.navigationRevision !== p.navigation || Date.now() > p.until) { this.pendingTap = null; return; }
        if (convs.has(p.convId)) {
          queueMicrotask(() => {
            // Another cache page can replace this one before navigation.
            // Keep the tap until its row is still there at the actual open.
            if (this.pendingTap !== p || !app.sidebar.conversations.peek().has(p.convId)) return;
            this.pendingTap = null;
            if (app.ui.navigationRevision === p.navigation && Date.now() <= p.until) app.openConversation(p.convId);
          });
        }
      }),
      // Opening the chat clears its delivered notifications. Also discard a
      // preview still loading, even if he leaves again before it returns.
      effect(() => {
        if (app.appState.value !== "active" || app.ui.page.value !== "chat") return;
        const open = app.ui.openConvId.value;
        if (open) this.cancelPending(open);
      }),
      // Badge: his unread messages over unmuted conversations (each unread one at least 1).
      effect(() => {
        if (app.appState.value !== "background") {
          this.missed.value = 0;
          this.badge = -1; // the shell counts pushes onto it while this page is suspended
        }
        const n = app.sidebar.totals.value.messages + this.missed.value;
        if (!app.sidebar.loaded.value) return;
        this.scheduleBadge(n, app.appState.value === "background");
      }),
      // Background grace while work that should notify (or the visible turn) is streaming.
      effect(() => {
        const open = app.ui.openConvId.value;
        const visible = open ? app.isStreaming(open) : false;
        let other = false;
        if (app.settings.value.value.notifyOnComplete) {
          for (const c of app.sidebar.conversations.value.values()) if (c.streaming && !c.notificationsMuted) { other = true; break; }
        }
        // Ending the last stream can still leave a snippet read and native post in flight.
        // Gone for a moment (a look at another app, the lock button mid-send): the link and what is on it stay up.
        const glance = app.appState.value === "background" && !app.away.value;
        this.setBackgroundWork(glance || (!app.away.value && (visible || other)) || this.inFlight.value > 0);
      }),
    );
    void this.push.start();
    void this.refreshAuthorization();
  }

  dispose(): void {
    for (const d of this.disposers.splice(0)) d();
    this.push.dispose();
    this.recent.clear();
    if (this.badgeTimer) clearTimeout(this.badgeTimer);
    if (this.backgroundActive) this.app.bridge.send("shell.setBackgroundWork", { active: false });
  }

  async refreshAuthorization(): Promise<void> {
    try {
      const revision = ++this.authRevision;
      const s = await this.app.bridge.call("notifications.status");
      if (revision !== this.authRevision || this.app.appState.peek() !== "active") return;
      this.authorization.value = s.authorization;
      if (s.authorization === "denied" && this.enabled) this.error.value = DENIED_MESSAGE;
      else if (this.authorized && this.error.peek() === DENIED_MESSAGE) this.error.value = null;
      if (this.enabled && this.authorized) void this.push.register();
      else if (!this.enabled) void this.push.offer(s.authorization, () => this.setEnabled(true));
    } catch {
      // older shells / dev
    }
  }

  /** The Settings toggle: turning on asks for permission (PAR-310). */
  async setEnabled(next: boolean): Promise<boolean> {
    const { app } = this;
    const toggle = ++this.toggleRevision;
    if (!next) {
      app.settings.update({ notifyOnComplete: false });
      this.error.value = null;
      return true;
    }
    try {
      const revision = ++this.authRevision;
      const s = await app.bridge.call("notifications.request");
      if (toggle !== this.toggleRevision) return false;
      // A permission prompt can deactivate the app. Honor the opt-in,
      // but let a newer foreground check decide whether we can notify.
      if (revision === this.authRevision && app.appState.peek() === "active") this.authorization.value = s.authorization;
      if (s.authorization === "denied" || s.authorization === "notDetermined" || this.authorization.peek() === "denied") {
        this.error.value = DENIED_MESSAGE;
        return false;
      }
    } catch (err) {
      if (toggle !== this.toggleRevision) return false;
      this.error.value = err instanceof Error ? err.message : String(err);
      return false;
    }
    this.error.value = null;
    app.settings.update({ notifyOnComplete: true });
    if (this.authorized) void this.push.register();
    return true;
  }

  // ── completion ────────────────────────────────────────────────────

  /** Called for every daemon event before the App routes it. True = consumed. */
  observe(e: Event, prev: ConversationSummary | undefined): boolean {
    if (e.type === "conversation_loaded" && e.reqId?.startsWith(SNIPPET_REQ_PREFIX)) return true;
    if (e.type === "conversation_updated") this.onUpdated(e, prev);
    // A restore before the peek returns must not resurrect the old preview.
    if (e.type === "conversation_deleted") this.cancelPending(e.convId);
    if (e.type === "sidebar_state_patched") for (const id of e.removedConversationIds ?? []) this.cancelPending(id);
    if (e.type === "conversation_moved" || (e.type === "conversations_list" && !e.sidebarPartial)) {
      const missing = new Set<string>();
      for (const [id, delivery] of this.recent) if (delivery.pending) missing.add(id);
      if (missing.size) {
        for (const c of e.conversations) if (missing.delete(c.id) && !missing.size) break;
        for (const id of missing) this.cancelPending(id);
      }
    }
    return false;
  }

  private cancelPending(id: string): void {
    if (this.recent.get(id)?.pending) this.recent.delete(id);
  }

  private eligible(summary: ConversationSummary): boolean {
    const { app } = this;
    if (!this.enabled || summary.notificationsMuted || summary.muted) return false;
    if (summary.folderId && app.sidebar.mutedFolders.peek().has(summary.folderId)) return false;
    return !this.onScreen(summary.id);
  }

  private onScreen(convId: string): boolean {
    const { app } = this;
    return app.appState.peek() === "active" && app.ui.page.peek() === "chat" && app.ui.openConvId.peek() === convId;
  }

  private onUpdated(e: ConversationUpdatedEvent, prev: ConversationSummary | undefined): void {
    const { app } = this;
    const next = e.summary;
    const queued = app.sidebar.queueByConv.value.get(next.id)?.length ?? 0;
    // The chat view's rule (TUI chatPingsFor): Messages and Work keep the chain-end ping.
    const settings = app.settings.value.peek();
    const kind = pingFor(e, prev, queued, !settings.showAllMessages && !settings.showTurnWork);
    if (!kind || !this.eligible(next)) return;
    // Whale still has the open chat as being read, just after he left.
    if (kind !== "error" && !next.unread && app.appState.peek() === "background") this.missed.value++;
    if (kind === "sent" && this.push.live.peek() && app.appState.peek() === "background") return;
    const now = Date.now();
    const last = this.recent.get(next.id);
    if (last && now - last.at <= THROTTLE_MS) {
      // A pending preview or native post may still yield no banner. Keep
      // one later event in reserve, preferring a message to a possible error.
      if (last.pending && (!last.fallback || kind !== "error")) last.fallback = { summary: next, kind, at: now };
      return;
    }
    const delivery = { at: now, pending: true };
    this.recent.set(next.id, delivery);
    if (this.recent.size > 100) for (const [k, t] of this.recent) if (now - t.at > 60_000) this.recent.delete(k);
    this.inFlight.value++;
    void this.post(next, delivery, kind).finally(() => { this.inFlight.value--; });
  }

  /** A push that arrived with the app in front of him, where iOS shows nothing by itself. */
  private async postPushed(convId: string, title: string, body: string): Promise<void> {
    const row = this.app.sidebar.conversations.peek().get(convId);
    if (row ? !this.eligible(row) : this.onScreen(convId)) return;
    const now = Date.now();
    const last = this.recent.get(convId);
    if (last && now - last.at <= THROTTLE_MS) return;
    const delivery = { at: now, pending: true };
    this.recent.set(convId, delivery);
    await this.deliver(convId, title, body, row?.ownerChat === true, delivery).catch(() => this.recent.delete(convId));
  }

  /** Hands one notification to iOS. */
  private async deliver(convId: string, title: string, body: string, ownerChat: boolean, delivery: Delivery): Promise<void> {
    const id = `done-${convId}-${delivery.at}`;
    await this.app.bridge.call("notifications.post", {
      id, title, body, threadId: convId, category: "message",
      // A collapsed folder may be absent from the first-paint sidebar.
      data: { convId, ownerChat },
    });
    delivery.pending = false;
    delete delivery.fallback;
    // Thread cleanup may have run while iOS was still adding this request.
    // Remove by id so a newer notification for the chat is left alone.
    if (this.recent.get(convId) !== delivery) this.app.bridge.send("notifications.remove", { ids: [id] });
    this.posted.value += 1;
  }

  private undelivered(id: string, delivery: Delivery): Promise<void> | void {
    if (this.recent.get(id) !== delivery) return;
    const next = delivery.fallback;
    if (!next || !this.eligible(next.summary)) {
      this.recent.delete(id);
      return;
    }
    const replacement = { at: next.at, pending: true };
    this.recent.set(id, replacement);
    return this.post(next.summary, replacement, next.kind);
  }

  private async post(summary: ConversationSummary, delivery: Delivery, kind: PingKind): Promise<void> {
    const found = await this.snippet(summary.id, kind);
    if (this.recent.get(summary.id) !== delivery) return;
    // Recheck after the asynchronous read. A partial bootstrap may omit
    // the chat. Prefer the displayed row for an optimistic mute.
    const sb = this.app.sidebar;
    const current = sb.conversations.peek().get(summary.id) ?? sb.authConversations.peek().get(summary.id);
    if ((!current && sb.loaded.peek()) || !this.eligible(current ?? summary)) {
      this.recent.delete(summary.id);
      return;
    }
    // A failed turn without a readable error has no banner to throttle.
    if (kind === "error" && !found) return this.undelivered(summary.id, delivery);
    const body = found ?? (kind === "sent" ? "New message" : "Response finished");
    try {
      await this.deliver(summary.id, notificationTitle(summary.title), body, summary.ownerChat === true, delivery);
    } catch {
      // A rejected native post shouldn't throttle the next message.
      return this.undelivered(summary.id, delivery);
    }
  }

  /** An update can arrive in the same batch as the bootstrap pong, before
   * ready. Share that check with the ready hook. An expired probe (e.g.
   * suspended behind an upload) says nothing about support. Try again on
   * demand, but remember an older daemon's refusal for this whole channel. */
  private checkPeek(): Promise<boolean> {
    if (this.canPeek) return this.canPeek;
    const check: Promise<boolean> = this.app.client.request({ type: "get_history_revisions", convIds: [] }, {
      timeoutMs: SNIPPET_TIMEOUT_MS, waitForReady: false, accept: (e) => e.type === "history_revisions",
    }).then(() => true, (err) => {
      if (err instanceof RequestTimeoutError && this.canPeek === check) this.canPeek = null;
      return false;
    });
    return this.canPeek = check;
  }

  /**
   * What it pings for: the sent message or his reply, or the first line of an
   * error or a final response; from the local transcript, else a short read.
   */
  private async snippet(convId: string, kind: PingKind = "finished"): Promise<string | null> {
    const { app } = this;
    const store = app.transcripts.peek(convId);
    // A warm transcript can be loaded from the previous subscription
    // while the reopen or reconnect is still catching up.
    const s = app.ui.openConvId.peek() === convId && store && !store.loading.peek() && !store.loadError.peek()
      ? store.current : undefined;
    if (kind === "error" && s?.loaded) {
      for (let i = s.messages.length - 1; i >= 0; i--) {
        const m = s.messages[i]!;
        if (m.kind === "user" || (m.kind === "system" && m.metadata?.kind === SENT_MESSAGE_KIND)) return null;
        if (m.kind === "assistant" && m.metadata?.ownerReply !== undefined) return null;
        if (m.kind === "system" && m.text.startsWith("✗") && m.text !== "✗ Interrupted") return snippetFromText(m.text);
      }
      return null;
    }
    if (kind !== "finished") {
      // A subscribed chat already has it (the system_message / message_complete come first).
      const all = s?.loaded ? [...s.messages, ...s.tail] : [];
      for (let i = all.length - 1; i >= 0; i--) {
        const m = all[i]!;
        if (kind === "sent" && m.kind === "system" && m.metadata?.kind === SENT_MESSAGE_KIND) return messageBody(m.text);
        if (kind === "reply" && m.kind === "assistant" && m.metadata?.ownerReply === true) {
          for (let j = i; j >= 0 && all[j]!.kind === "assistant"; j--) {
            const t = messageBody(lastAssistantText([{ type: "ai", blocks: (all[j] as AssistantMsg).blocks, metadata: null }]));
            if (t) return t;
          }
          break;
        }
      }
    }
    if (kind === "finished" && s?.loaded && !s.pending) {
      for (let i = s.messages.length - 1; i >= 0; i--) {
        const m = s.messages[i]!;
        if (m.kind === "user") break;
        if (m.kind === "assistant") {
          const t = snippetFromText(lastAssistantText([{ type: "ai", blocks: m.blocks, metadata: null }]));
          if (t) return t;
        }
      }
    }
    const status = app.client.status.peek();
    if (status !== "ready" && status !== "handshaking") return null;
    const check = this.checkPeek();
    if (!(await check) || check !== this.canPeek) return null;
    const reqId = `${SNIPPET_REQ_PREFIX}${app.client.newReqId("load")}`;
    try {
      const e = await app.client.request<ConversationLoadedEvent>(
        { type: "load_conversation", reqId, convId, requestedAt: Date.now(), turns: kind === "finished" ? 1 : 3, peek: true },
        { timeoutMs: SNIPPET_TIMEOUT_MS, waitForReady: false, accept: (ev) => ev.type === "conversation_loaded" },
      );
      if (kind === "sent") return messageBody(lastSentText(e.entries));
      if (kind === "reply") return messageBody(lastReplyText(e.entries));
      if (kind === "error") return snippetFromText(lastErrorText(e.entries));
      return snippetFromText(lastAssistantText(e.entries, e.pendingAI));
    } catch {
      return null;
    }
  }

  // ── taps ──────────────────────────────────────────────────────────

  /** notifications.tapped / hello.launch.notificationTap: open the chat as soon as it exists. */
  routeTap(data: unknown, threadId?: string): void {
    const convId = notificationChat(data, threadId);
    if (!convId) return;
    if (this.app.sidebar.conversations.value.has(convId)) {
      this.pendingTap = null;
      this.app.openConversation(convId);
      return;
    }
    this.pendingTap = { convId, until: Date.now() + TAP_PENDING_MS, navigation: ++this.app.ui.navigationRevision };
  }

  // ── badge / background ────────────────────────────────────────────

  private scheduleBadge(n: number, background: boolean): void {
    if (this.badgeTimer) clearTimeout(this.badgeTimer);
    this.badgeTimer = null;
    if (n === this.badge) return;
    const send = () => {
      this.badgeTimer = null;
      this.badge = n;
      this.app.bridge.send("notifications.setBadge", { count: n });
    };
    // WebKit may suspend the foreground debounce as soon as we background.
    if (background) send();
    else this.badgeTimer = setTimeout(send, 400);
  }

  private setBackgroundWork(active: boolean): void {
    if (active === this.backgroundActive) return;
    this.backgroundActive = active;
    this.app.bridge.send("shell.setBackgroundWork", { active, ...(active ? { reason: "chat link" } : {}) });
  }
}
