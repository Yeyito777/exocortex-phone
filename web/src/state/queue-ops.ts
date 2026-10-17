/**
 * Queue mutations (PAR-256…263): remove, edit, reorder, pull back into the
 * composer, and the daemon's idle queue (`/queue`). The queue itself is the
 * authoritative `queue_updated` snapshot in `SidebarStore.queue`; this module
 * only tracks what the user has in flight so rows can show it:
 *
 * - a removal stays visible ("Removing…") until the daemon acknowledges it,
 *   and a rejection keeps the row and shows the error (PAR-259);
 * - editing is unavailable for optimistic entries the daemon has not seen.
 */
import { signal } from "@preact/signals";
import type { ImageAttachment, QueuedCommandInvocation, QueuedMessageInfo, QueueTiming, QueueWaitTarget } from "../daemon/types";
import { newConversationId, uuid } from "../util/id";
import type { App } from "./app";
import { fromImageAttachments, splitEnvelopes } from "./attachments";
import { newDraftId } from "./drafts";

export const QUEUE_TIMEOUT_MS = 20_000;

export class QueueOps {
  /** Queue ids with an unqueue in flight. */
  readonly removing = signal<ReadonlySet<string>>(new Set());
  /** Last error per queue id (rejected removal/edit/move). */
  readonly errors = signal<ReadonlyMap<string, string>>(new Map());

  constructor(private readonly app: App) {}

  entry(queueId: string): QueuedMessageInfo | undefined {
    return this.app.sidebar.queue.value.find((q) => q.id === queueId);
  }

  isOptimistic(queueId: string): boolean {
    return this.app.sidebar.isOptimisticQueued(queueId);
  }

  private setError(queueId: string, message: string | null): void {
    const m = new Map(this.errors.peek());
    if (message) m.set(queueId, message);
    else m.delete(queueId);
    this.errors.value = m;
  }

  private mark(queueId: string, on: boolean): void {
    const s = new Set(this.removing.peek());
    if (on) s.add(queueId);
    else s.delete(queueId);
    this.removing.value = s;
  }

  /** `unqueue_message`; the row stays (marked) until the daemon acknowledges. */
  async remove(queueId: string): Promise<boolean> {
    if (this.removing.peek().has(queueId)) return false;
    this.mark(queueId, true);
    this.setError(queueId, null);
    try {
      await this.app.client.request({ type: "unqueue_message", queueId }, { timeoutMs: QUEUE_TIMEOUT_MS, accept: (e) => e.type === "ack" });
      // The settling queue_updated arrives with the ack; drop the row if it somehow did not.
      if (this.entry(queueId)) this.app.sidebar.removeQueued(queueId);
      this.app.haptic("light");
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.setError(queueId, msg);
      this.app.ui.toast(`Not removed: ${msg}`, "error");
      return false;
    } finally {
      this.mark(queueId, false);
    }
  }

  async update(queueId: string, text: string, timing: QueueTiming, images?: ImageAttachment[]): Promise<void> {
    this.setError(queueId, null);
    await this.app.client.request({ type: "update_queued_message", queueId, text, timing, ...(images ? { images } : {}) }, { timeoutMs: QUEUE_TIMEOUT_MS, accept: (e) => e.type === "ack" });
    this.app.haptic("light");
  }

  async move(queueId: string, direction: "up" | "down"): Promise<void> {
    try {
      await this.app.client.request({ type: "move_queued_message", queueId, direction }, { timeoutMs: QUEUE_TIMEOUT_MS, accept: (e) => e.type === "ack" });
      this.app.haptic("selection");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.setError(queueId, msg);
      this.app.ui.toast(`Not moved: ${msg}`, "error");
    }
  }

  /**
   * Pull a queued item back into the composer (TUI Ctrl+W on a queued item):
   * unqueue it, then restore its text, documents and images into the chat's draft.
   */
  async pullBack(q: QueuedMessageInfo): Promise<boolean> {
    const draftId = q.convId;
    const ok = await this.remove(q.id);
    if (!ok) return false;
    const { text, files } = splitEnvelopes(q.text);
    this.app.restoreDraft(draftId, text, [...files, ...fromImageAttachments(q.images ?? [])]);
    return true;
  }

  /**
   * `/queue`: put a message (or `/replay` / `/compact`) on the daemon's idle
   * queue (`source: "global-idle"`, timing message-end). From a new-chat draft
   * the conversation is created atomically with the entry (target new-conversation,
   * captured model settings) and opened.
   */
  async queueIdle(opts: { text: string; waitTarget: QueueWaitTarget; images?: ImageAttachment[]; command?: QueuedCommandInvocation }): Promise<void> {
    const open = this.app.ui.openConvId.value;
    const folderId = this.app.ui.newChatFolderId.value;
    const queueId = uuid().toLowerCase();
    if (!open && opts.command) throw new Error(`Open a conversation to queue ${opts.command.name}.`);
    const convId = open ?? newConversationId();
    let draft: Record<string, unknown> = {};
    if (!open) {
      const pick = this.app.ui.newChatModel.value;
      const d = pick ? { ...this.app.daemon.defaults.value?.defaults, ...pick } : this.app.daemon.defaults.value?.defaults;
      draft = {
        target: "new-conversation", folderId,
        ...(d?.provider ? { provider: d.provider } : {}), ...(d?.model ? { model: d.model } : {}),
        ...(d?.effort ? { effort: d.effort } : {}), ...(d && "fastMode" in d && d.fastMode !== undefined ? { fastMode: d.fastMode } : {}),
      };
    } else {
      draft = { target: "conversation" };
    }
    const optimistic: QueuedMessageInfo = {
      id: queueId, convId, text: opts.text, timing: "message-end", source: "global-idle", waitTarget: opts.waitTarget, createdAt: Date.now(),
      ...(opts.images?.length ? { images: opts.images } : {}), ...(opts.command ? { command: opts.command } : {}),
    };
    this.app.sidebar.addOptimisticQueue(optimistic);
    try {
      await this.app.client.request({
        type: "queue_message", queueId, convId, text: opts.text, timing: "message-end", source: "global-idle", waitTarget: opts.waitTarget,
        ...(opts.images?.length ? { images: opts.images } : {}), ...(opts.command ? { command: opts.command } : {}), ...draft,
      }, { timeoutMs: QUEUE_TIMEOUT_MS, accept: (e) => e.type === "ack" });
    } catch (err) {
      this.app.sidebar.removeQueued(queueId);
      throw err;
    }
    this.app.haptic("light");
    if (!open) {
      this.app.attachments.clear(newDraftId(folderId));
      this.app.openConversation(convId);
    }
  }
}

/** Human label for a queued entry's delivery (row caption). */
export function queueLabel(q: QueuedMessageInfo): string {
  if (q.source === "global-idle") {
    const t = q.waitTarget;
    if (t?.type === "delay") return `after ${t.label}`;
    if (t?.type === "conversation") return `after ${t.label}`;
    if (t?.type === "folder") return `after 📁 ${t.label}`;
    return "when idle";
  }
  return q.timing === "next-turn" ? "next turn" : "message end";
}
