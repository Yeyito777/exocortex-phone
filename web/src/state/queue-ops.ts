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
import { effect, signal } from "@preact/signals";
import { digestHex } from "../daemon/sidebar-cache";
import { inlineLongSleepStartedAt, queuedInputEndsChronoSleep } from "../daemon/protocol/chrono";
import type { ProviderId, ImageAttachment, MessageQuote, QueuedCommandInvocation, QueuedMessageInfo, QueueTiming, QueueWaitTarget, ReviewedQueueEntry } from "../daemon/types";
import { showNotice } from "../commands/run";
import { newConversationId, uuid } from "../util/id";
import type { App, SendOrigin } from "./app";
import { ATTACH_ERRORS, MAX_MESSAGE_BYTES, fromImageAttachments, splitEnvelopes, submissionBytes } from "./attachments";
import { quoteFor } from "./chat-reply";
import { storageId } from "./drafts";
import { hasReceipt } from "./receipts";

export const QUEUE_TIMEOUT_MS = 20_000;

export const QUEUE_CHANGED = "This message changed or was removed.";

/** A peer can edit an entry in place while an action sheet or editor stays open. */
export function sameQueuedContent(a: QueuedMessageInfo, b: QueuedMessageInfo | undefined): boolean {
  if (a === b) return true;
  if (!b || a.id !== b.id || a.convId !== b.convId || a.text !== b.text || a.timing !== b.timing || a.replyTo !== b.replyTo) return false;
  const left = a.images ?? [], right = b.images ?? [];
  return left.length === right.length && left.every((image, i) =>
    image.mediaType === right[i]!.mediaType && image.base64 === right[i]!.base64);
}

/** Mirrors shared/history-delta.queueContentHash. A peer can still edit
 * after beforeWrite, while our command is crossing the wire. Hash one image
 * at a time to avoid encoding the entire attachment tray at once. */
async function queuePreconditions(q: QueuedMessageInfo) {
  const images: [string, string][] = [];
  for (const image of q.images ?? []) images.push([image.mediaType, await digestHex(image.base64)]);
  const expectedContent = await digestHex(JSON.stringify([q.convId, q.text, q.replyTo, images]));
  return { expectedContent, expectedTiming: q.timing };
}

export async function reviewedQueueEntry(q: QueuedMessageInfo): Promise<ReviewedQueueEntry> {
  const { expectedContent, expectedTiming } = await queuePreconditions(q);
  return { id: q.id, content: expectedContent, timing: expectedTiming };
}

const STANDARD_TIMINGS = ["next-turn", "message-end"] as const;
const OPENAI_TIMINGS = ["steer", ...STANDARD_TIMINGS] as const;

/** The first option is also the Chat and long Chrono sleep default (TUI queue.ts). */
export function queueTimingOptions(provider: ProviderId | undefined) {
  return provider === "openai" ? OPENAI_TIMINGS : STANDARD_TIMINGS;
}

export class QueueOps {
  /** A confirmed unqueue can still be awaiting restoration into its draft. */
  private pulls = 0;
  get pullingBack(): boolean { return this.pulls > 0; }

  /** Chat paints a queue row before storage or a preceding upload
   * finishes. Until native handoff the phone alone owns its removal. */
  readonly unwritten = new Map<string, { controller: AbortController; heldId: string }>();

  /** Queue ids with an unqueue in flight. */
  readonly removing = signal<ReadonlySet<string>>(new Set());
  /** Last error per queue id (rejected removal/edit/move). */
  readonly errors = signal<ReadonlyMap<string, string>>(new Map());

  /** Entries waking a Chrono call stay visually delivered until the daemon echoes them. */
  readonly delivering = signal<ReadonlySet<string>>(new Set());

  constructor(private readonly app: App) {}

  watchDeliveries(): () => void {
    return effect(() => {
      const queue = this.app.sidebar.queue.value;
      const quotes = this.app.queuedReplies;
      if (quotes.size) {
        const live = new Set(queue.map(q => q.id));
        for (const id of quotes.keys()) if (!live.has(id)) quotes.delete(id);
      }
      const before = this.delivering.peek();
      if (!queue.length && !before.size) return;
      const next = new Set<string>();
      for (const q of queue) {
        if (q.source === "global-idle" || q.timing === "message-end") continue;
        const conversation = this.app.sidebar.conversations.value.get(q.convId);
        if (before.has(q.id) || (conversation && queuedInputEndsChronoSleep(conversation, q))) next.add(q.id);
      }
      if (next.size !== before.size || [...next].some((id) => !before.has(id))) this.delivering.value = next;
    });
  }

  asksTiming(convId: string): boolean {
    if (this.app.viewOf(convId) === "chat") return false;
    const conversation = this.app.sidebar.conversations.value.get(convId);
    return !conversation || inlineLongSleepStartedAt(conversation) === null;
  }

  timingFor(convId: string, selected?: QueueTiming, fromChat = false): QueueTiming {
    // Recheck the provider in case it changed while the sheet was open.
    if (selected && selected !== "steer") return selected;
    if (!selected && !fromChat && this.asksTiming(convId)) return "message-end";
    return queueTimingOptions(this.app.generation.forConversation(convId).provider)[0];
  }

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

  /** An earlier upload can hold our mutation while a peer edits the same queue id. */
  private requireCurrent(original: QueuedMessageInfo): void {
    if (!sameQueuedContent(original, this.entry(original.id))) throw new Error(QUEUE_CHANGED);
  }

  /** `unqueue_message`; the row stays (marked) until the daemon acknowledges. */
  async remove(original: QueuedMessageInfo, pullBackText?: string): Promise<boolean> {
    const queueId = original.id;
    if (!sameQueuedContent(original, this.entry(queueId))) {
      this.app.ui.toast(QUEUE_CHANGED, "warning");
      return false;
    }
    if (this.removing.peek().has(queueId)) return false;
    this.mark(queueId, true);
    this.setError(queueId, null);
    const optimistic = this.isOptimistic(queueId);
    let sent = false;
    const requireEditable = () => {
      if (pullBackText === undefined) return;
      if (!this.app.canSaveDraft(original.convId)) {
        throw new Error("Saved drafts must be available before editing in the composer.");
      }
      this.app.drafts.requireRestoreRoom(original.convId, pullBackText);
    };
    try {
      const local = this.unwritten.get(queueId);
      if (local) {
        requireEditable();
        local.controller.abort();
        this.app.sidebar.removeQueued(queueId);
        if (pullBackText === undefined) this.app.chatRecovery.retire(local.heldId);
        this.app.haptic("light");
        return true;
      }
      const guard = await queuePreconditions(original);
      const receipt = await this.app.client.request({ type: "unqueue_message", queueId, requirePresent: true, ...guard }, {
        beforeWrite: () => {
          this.requireCurrent(original);
          requireEditable();
          sent = true;
        },
        timeoutMs: QUEUE_TIMEOUT_MS,
        accept: (e) => e.type === "ack",
        // An absent row can also settle the initial enqueue. Wait for the
        // removal's own reply if we acted on a still-optimistic message.
        resolveOn: (e) => sent && !optimistic && e.type === "queue_updated"
          && !!e.settledQueueIds?.includes(queueId) && !e.messages.some((m) => m.id === queueId),
      });
      if (receipt.type === "ack" && receipt.removedQueueId !== undefined && receipt.removedQueueId !== queueId) {
        throw new Error(QUEUE_CHANGED);
      }
      // Older daemons ack missing entries. A matching user echo proves
      // delivery and must never become a second draft.
      const delivered = this.app.transcripts.peek(original.convId)?.current.messages.some(
        m => m.kind === "user" && m.metadata?.queueEntryId === queueId,
      );
      if (delivered) throw new Error("The queued message was already delivered.");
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

  async update(original: QueuedMessageInfo, text: string, timing: QueueTiming, images?: ImageAttachment[]): Promise<void> {
    const queueId = original.id;
    this.requireCurrent(original);
    // A peer may have queued a larger entry. Keep timing changes and
    // reductions available without allowing a new oversized submission.
    const bytes = submissionBytes(text, images ?? []);
    if (bytes > MAX_MESSAGE_BYTES && bytes >= submissionBytes(original.text, original.images ?? [])
      && !sameQueuedContent(original, { ...original, text, images })) throw new Error(ATTACH_ERRORS.budget);
    this.setError(queueId, null);
    if (original.source === "global-idle") timing = "message-end";
    else if (timing === "steer") timing = !original.automation ? this.timingFor(original.convId, timing) : "next-turn";
    const guard = await queuePreconditions(original);
    await this.app.client.request({ type: "update_queued_message", queueId, text, timing, ...guard, ...(images ? { images } : {}) }, {
      beforeWrite: () => this.requireCurrent(original),
      timeoutMs: QUEUE_TIMEOUT_MS,
      accept: (e) => e.type === "ack",
    });
    this.app.haptic("light");
  }

  /** The daemon swaps adjacent entries within a conversation, or across
   * all conversations for the global idle FIFO. Optimistic rows aren't
   * in that FIFO yet. */
  moveTargets(q: QueuedMessageInfo) {
    const peers = this.app.sidebar.queue.peek().filter(m => !this.isOptimistic(m.id)
      && (q.source === "global-idle" ? m.source === "global-idle" : m.source !== "global-idle" && m.convId === q.convId));
    const i = peers.findIndex(m => m.id === q.id);
    return { up: peers[i - 1], down: i < 0 ? undefined : peers[i + 1] };
  }

  async move(original: QueuedMessageInfo, direction: "up" | "down", neighbour: QueuedMessageInfo): Promise<void> {
    const queueId = original.id;
    const requirePair = () => {
      this.requireCurrent(original);
      if (!sameQueuedContent(neighbour, this.moveTargets(original)[direction])) {
        throw new Error("The queue changed. Review it and try again.");
      }
    };
    try {
      requirePair();
      this.setError(queueId, null);
      await this.app.client.request({
        type: "move_queued_message", queueId, direction,
        expectedPair: [await reviewedQueueEntry(original), await reviewedQueueEntry(neighbour)],
      }, {
        beforeWrite: requirePair, timeoutMs: QUEUE_TIMEOUT_MS, accept: (e) => e.type === "ack",
      });
      this.app.haptic("selection");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.setError(queueId, msg);
      this.app.ui.toast(`Not moved: ${msg}`, "error");
    }
  }

  /** The quote shown on the bubble, including replies queued by a peer. */
  replyFor(q: QueuedMessageInfo) {
    if (!q.replyTo) return null;
    const picked = this.app.queuedReplies.get(q.id);
    if (picked?.id === q.replyTo) return picked;
    const store = this.app.transcripts.peek(q.convId);
    const state = store?.preview.value ?? store?.current;
    // The target can still be waiting on its tool result, or be on an
    // older page. Keep the id for Edit in composer either way (TUI waitingQuote).
    return (state?.tail.length ? quoteFor(state.tail, q.replyTo) : null)
      ?? quoteFor(state?.messages ?? [], q.replyTo, this.app.sidebar.queueByConv.value.get(q.convId))
      ?? { id: q.replyTo, author: "agent" as const, excerpt: "", at: 0 };
  }

  /**
   * Pull a queued item back into the composer (TUI Ctrl+W on a queued item):
   * unqueue it, then restore its text, documents and images into the chat's draft.
   */
  async pullBack(q: QueuedMessageInfo): Promise<boolean> {
    this.pulls++;
    const scope = this.app.chatRecovery.scope();
    const version = this.app.replyVersion(q.convId);
    try {
      // The same update can retire the reply and its target.
      const reply = this.replyFor(q);
      const { text, files } = splitEnvelopes(q.text);
      const local = this.unwritten.get(q.id);
      if (!await this.remove(q, text)) return false;
      const voice = this.app.voiceNotes.toDraft(text);
      this.app.restoreDraft(q.convId, voice.text, [...voice.items, ...files, ...fromImageAttachments(q.images ?? [])]);
      if (reply && scope === this.app.chatRecovery.scope()) this.app.returnReply(q.convId, reply, version);
      // This may now be the only copy. Dispatch both writes together,
      // ordered behind earlier saves and retained for retry on failure.
      if (local) this.app.chatRecovery.release(local.heldId);
      void this.app.persist.flushDrafts([`drafts/${storageId(q.convId)}`, this.app.attachments.storageKey(q.convId)])
        .then(saved => { if (saved && local) this.app.chatRecovery.retire(local.heldId); });
      return true;
    } finally {
      this.pulls--;
    }
  }

  /**
   * `/queue [target]` (TUI `enqueueGlobalIdleMessage`): put a message (or a
   * deferred `/replay` / `/compact`) on the daemon's idle queue (`source:
   * "global-idle"`, timing message-end). From a new-chat draft the
   * conversation is created with the entry (target new-conversation, the
   * draft's explicit overrides). Reached through the submit pipeline
   * (`App.deliver`), which already expanded macros and resolved attachments.
   */
  async queueIdle(opts: { convId: string | null; text: string; waitTarget: QueueWaitTarget; images?: ImageAttachment[]; command?: QueuedCommandInvocation; origin?: SendOrigin; reply?: MessageQuote }): Promise<boolean> {
    const { app } = this;
    const newChat = !opts.convId;
    const draftId = opts.origin?.draftId ?? app.currentDraftId();
    const creation = newChat ? app.captureNewChat(draftId) : null;
    const convId = opts.convId ?? newConversationId();
    const queueId = uuid().toLowerCase();
    const deliveryEpoch = app.client.deliveryEpoch;
    const target = newChat ? "new-conversation" as const : "conversation" as const;
    const images = opts.images?.length ? opts.images : undefined;
    const reply = opts.reply;
    const quoted = reply ? { replyTo: reply.id } : {};
    const unchanged = () => reply && app.chatReplies.peek().get(convId) === reply
      && !app.drafts.get(draftId) && !app.attachments.get(draftId).length && !app.attachments.importingFor(draftId).peek();
    if (reply) app.queuedReplies.set(queueId, reply);
    app.sidebar.addOptimisticQueue({
      id: queueId, convId, text: opts.text, timing: "message-end", source: "global-idle", target, waitTarget: opts.waitTarget, createdAt: Date.now(), ...quoted,
      ...(images ? { images } : {}), ...(opts.command ? { command: opts.command } : {}),
    });
    if (newChat) app.drafts.clear(draftId);
    app.haptic("light");
    try {
      await app.client.request({
        type: "queue_message", queueId, deliveryEpoch, convId, text: opts.text, timing: "message-end", source: "global-idle", target, waitTarget: opts.waitTarget, ...quoted,
        ...(creation ? { folderId: app.ui.newChatFolderId.value, ...creation.overrides } : {}),
        ...(images ? { images } : {}), ...(opts.command ? { command: opts.command } : {}),
      }, {
        timeoutMs: QUEUE_TIMEOUT_MS,
        accept: (e) => e.type === "ack",
        // A short wait can deliver the row before we even see it queued.
        resolveOn: (e) => hasReceipt(e, convId, queueId),
      });
    } catch (err) {
      app.sidebar.removeQueued(queueId);
      app.failQueue(convId, queueId, opts.text, { ...opts.origin, draftId }, err, unchanged() ? reply : undefined);
      return false;
    }
    if (unchanged()) app.clearReply(convId);
    creation?.consume();
    const t = opts.waitTarget;
    showNotice(app, { convId: opts.convId, draftId }, `Queued: ${t.type === "global" ? "after all conversations are idle" : t.type === "delay" ? `in ${t.label}` : `after ${t.type === "folder" ? "📁 " : ""}${t.label}`}`);
    return true;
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
  if (q.timing === "steer") return "immediately";
  return q.timing === "next-turn" ? "at the next tool call" : "after this reply";
}
