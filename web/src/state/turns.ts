/**
 * Turn-level operations (PAR-264…272): stop, background tool, fingerprinted
 * rewind/edit, replay, compaction and trim.
 *
 * Rewind (old app `MessageRewindSheet.swift`, TUI `editmessage.ts`): the edited
 * text and the original images are written to the chat's draft and flushed to
 * storage *before* the irreversible `unwind_conversation` goes out (abort if
 * storage fails). A submit is refused throughout. Only after native handoff
 * are stream/history events ignored (they describe the suffix being deleted).
 */
import { signal } from "@preact/signals";
import type { Event, QueuedMessageInfo, TrimMode } from "../daemon/types";
import { isQueuedObligation, outstandingToolCallIds } from "../daemon/protocol/messages";
import { uuid } from "../util/id";
import type { App } from "./app";
import { fromImageAttachments, splitEnvelopes, type ComposerAttachment } from "./attachments";
import { sameAssistantWork } from "./transcript/elided";
import type { Msg, TranscriptState, UserMsg } from "./transcript/model";
import { reviewedQueueEntry, sameQueuedContent } from "./queue-ops";
import { storageId } from "./drafts";

export const STOP_TIMEOUT_MS = 12_000;
export const UNWIND_TIMEOUT_MS = 30_000;

export const TURN_TEXT = {
  stopping: "Exocortex is already stopping this response.",
  rewinding: "Finishing conversation rewind; submit again in a moment.",
  imagesMissing: "Original image bytes are unavailable; rewind was not performed.",
  notRewindable: "This message cannot safely be rewound. Reload its complete history or stop generation first.",
  draftNotSaved: "Your draft could not be saved, so the rewind was not performed. Try again.",
  historyChanged: "The conversation changed. Review it before rewinding.",
  queueChanged: "The queue changed. Review it before rewinding.",
} as const;

/** Events that describe the suffix a pending rewind is deleting (TUI EVENTS_SUPERSEDED_BY_PENDING_UNWIND, minus loads). */
const SUPERSEDED_BY_UNWIND = new Set<string>([
  "streaming_started", "block_start", "text_chunk", "thinking_chunk", "streaming_sync", "tool_call", "tool_result",
  "tokens_update", "context_update", "message_complete", "streaming_stopped", "stream_retry", "context_compaction_status",
  "connection_wait_status", "user_message", "system_message", "history_updated",
]);

export interface PendingRewind {
  convId: string;
  reqId: string;
  operationId: string;
  sent: boolean;
  suppressed: boolean;
  answered?: boolean;
}

interface ToolTarget {
  expectedTurnId?: string;
  expectedStartedAt: number;
  expectedToolCallIds: string[];
}

export type RewindCheck = { ok: true; userMessageIndex: number } | { ok: false; reason: string };

export interface RewindReview {
  replyVersion: number;
  messages: readonly Msg[];
  queue: ReadonlyMap<string, QueuedMessageInfo>;
}

/** Rewind deletes the whole suffix. Older pages, local notices and
 * fetching the hidden work of the same response don't change that suffix. */
function sameSuffix(target: UserMsg, reviewed: readonly Msg[], current: readonly Msg[]): boolean {
  if (reviewed === current) return true;
  const suffix = (rows: readonly Msg[]) => rows.slice(rows.indexOf(target)).filter(m => m.kind !== "system" || !m.local);
  const before = suffix(reviewed), after = suffix(current);
  if (before[0] !== target || after[0] !== target || before.length !== after.length) return false;
  return before.every((m, i) => {
    const row = after[i]!;
    return m === row || (m.kind === "assistant" && row.kind === "assistant" && m.key === row.key
      && m.blocks.length === row.blocks.length && sameAssistantWork(m, row));
  });
}

/** Bound the other end of the rewind as well. Only canonical user rows
 * have an absolute index. Live echoes, notices and replies don't count. */
function lastReviewedUser(reviewed: readonly Msg[], target: UserMsg, index: number) {
  let last = target;
  for (let i = reviewed.indexOf(target) + 1; i < reviewed.length; i++) {
    const row = reviewed[i]!;
    if (row.kind !== "user" || row.idx === undefined) continue;
    index++;
    last = row;
  }
  return reviewedUser(last, index);
}

function reviewedUser(last: UserMsg, index: number) {
  return { index, startedAt: last.metadata?.startedAt, messageId: last.metadata?.messageId, fingerprint: last.unwindFingerprint };
}

/** Don't guess a prompt from the sidebar or a folded page ending in an
 * unindexed live echo. Missing rows (e.g. deduplicated older prompts)
 * also make a user count based on the displayed entries ambiguous. */
function latestPrompt(s: TranscriptState) {
  if (!s.loaded || s.needsReload || s.window.unknownUserOffset) return;
  let entry = s.window.startIndex, index = s.window.startUserIndex;
  let last: UserMsg | undefined;
  for (const row of s.messages) {
    if (row.idx !== undefined && row.idx !== entry++) return;
    if (row.kind !== "user") continue;
    if (row.idx === undefined || row.optimistic) return;
    last = row;
    index++;
  }
  if (last && entry === s.window.total) return reviewedUser(last, index - 1);
}

export class TurnOps {
  /** Conversations whose Stop is in flight: one slot each, so stopping a subagent never blocks the open chat's Stop. */
  readonly stopping = signal<ReadonlySet<string>>(new Set());
  readonly rewinding = signal<PendingRewind | null>(null);

  constructor(private readonly app: App) {}

  // ── stop / background ────────────────────────────────────────────

  // A busy sidebar row may have no stream snapshot yet. Older daemons
  // can also reuse a clock. Keep track of observed ends for Stop actions
  // without a logical turn id, even if the next turn has already begun.
  private readonly stopTokens = new Map<string, symbol>();

  private watchTurn(convId: string): symbol | undefined {
    if (!this.app.isStreaming(convId)) return;
    const token = this.stopTokens.get(convId) ?? Symbol();
    this.stopTokens.set(convId, token);
    return token;
  }

  /** The end of one response and the start of another can share one sidebar batch. */
  observeStops(e: Event): void {
    if (!this.stopTokens.size) return;
    if (e.type === "conversation_updated" || e.type === "conversation_restored" || e.type === "conversation_unwound") {
      if (!e.summary.streaming) this.stopTokens.delete(e.summary.id);
    } else if (e.type === "message_complete" || e.type === "streaming_stopped" || e.type === "conversation_deleted") {
      this.stopTokens.delete(e.convId);
    } else if (e.type === "sidebar_state_patched") {
      for (const id of e.removedConversationIds ?? []) this.stopTokens.delete(id);
      for (const row of e.conversations ?? []) if (!row.streaming) this.stopTokens.delete(row.id);
    } else if (e.type === "conversation_moved" || (e.type === "conversations_list" && !e.sidebarPartial)) {
      for (const id of this.stopTokens.keys()) {
        if (!e.conversations.some(row => row.id === id && row.streaming)) this.stopTokens.delete(id);
      }
    }
  }

  /** An open action sheet can outlive the turn it offered to stop. */
  stopFromMenu(convId: string): () => Promise<void> {
    const original = this.app.transcripts.peek(convId)?.current.pending?.metadata;
    const token = !original?.streamTurnId && this.watchTurn(convId);
    return async () => {
      const now = this.app.transcripts.peek(convId)?.current.pending?.metadata;
      const same = original?.streamTurnId ? original.streamTurnId === now?.streamTurnId : original?.startedAt === now?.startedAt;
      if (!same || !this.app.isStreaming(convId) || (token && this.stopTokens.get(convId) !== token)) {
        this.app.ui.toast("This response is no longer running.", "warning");
        return;
      }
      await this.stop(convId);
    };
  }

  /** The logical turn survives a daemon restart. Older daemons only supply its clock. */
  async stop(convId: string, task?: { parentId: string; startedAt: number }): Promise<void> {
    if (this.stopping.peek().has(convId)) {
      this.app.ui.toast(TURN_TEXT.stopping, "warning");
      return;
    }
    const pending = this.app.transcripts.peek(convId)?.current.pending;
    const token = !pending?.metadata.streamTurnId && !task && this.watchTurn(convId);
    this.stopping.value = new Set([...this.stopping.peek(), convId]);
    this.app.haptic("medium");
    try {
      await this.app.client.request(
        {
          type: "abort", convId, reason: "user",
          expectedStartedAt: pending?.metadata.startedAt,
          expectedTurnId: pending?.metadata.streamTurnId,
        },
        {
          timeoutMs: STOP_TIMEOUT_MS,
          // Stop never waits for readiness (PAR-020/264): it goes out on whatever channel exists.
          waitForReady: false,
          // Subagents reuse their conversation id. Its Tasks row can end
          // or restart under the confirmation sheet or a blocked upload.
          beforeWrite: () => {
            if (token && this.stopTokens.get(convId) !== token) throw new Error("This response is no longer running.");
            if (!task) return;
            const tasks = this.app.sidebar.conversations.peek().get(task.parentId)?.tasks;
            if (!tasks?.some(t => t.kind === "subagent" && t.id === convId && t.startedAt === task.startedAt)) {
              throw new Error("This subagent task is no longer running.");
            }
          },
          accept: (e) => e.type === "ack",
          resolveOn: (e) => (e.type === "message_complete" || e.type === "streaming_stopped") && e.convId === convId,
        },
      );
    } catch (err) {
      this.app.ui.toast(`Stop failed: ${err instanceof Error ? err.message : String(err)}`, "error");
    } finally {
      const next = new Set(this.stopping.peek());
      next.delete(convId);
      this.stopping.value = next;
    }
  }

  /** `background_tool` (PAR-265): move the running tool call to the background. */
  async backgroundTool(convId: string, target = this.runningTools(convId)): Promise<void> {
    const requireCurrent = () => {
      const live = this.runningTools(convId);
      if (!target || !live || target.expectedTurnId !== live.expectedTurnId
        || (!target.expectedTurnId && target.expectedStartedAt !== live.expectedStartedAt)
        || target.expectedToolCallIds.length !== live.expectedToolCallIds.length
        || target.expectedToolCallIds.some((id, i) => live.expectedToolCallIds[i] !== id)) {
        throw new Error("The running tools changed.");
      }
    };
    try {
      requireCurrent();
      await this.app.client.request({ type: "background_tool", convId, ...target }, { accept: (e) => e.type === "ack", beforeWrite: requireCurrent });
      this.app.haptic("light");
    } catch (err) {
      this.app.ui.toast(`Could not background the tool: ${err instanceof Error ? err.message : String(err)}`, "error");
    }
  }

  /** The daemon backgrounds the foreground group. Bind the menu action to
   * these calls, even if another upload delays the native write. */
  runningTools(convId: string): ToolTarget | null {
    const p = this.app.transcripts.peek(convId)?.pending.peek();
    if (!p) return null;
    const running = outstandingToolCallIds(p.committed, p.blocks);
    if (!running.length) return null;
    return {
      ...(p.metadata.streamTurnId ? { expectedTurnId: p.metadata.streamTurnId } : {}),
      expectedStartedAt: p.metadata.startedAt,
      expectedToolCallIds: running,
    };
  }

  // ── rewind ────────────────────────────────────────────────────────

  /** PAR-266: may this user row be rewound right now? */
  canRewind(convId: string, msg: UserMsg): RewindCheck {
    if (this.rewinding.value) return { ok: false, reason: TURN_TEXT.rewinding };
    return this.checkTarget(convId, msg);
  }

  private checkTarget(convId: string, msg: UserMsg): RewindCheck {
    const store = this.app.transcripts.peek(convId);
    if (!store) return { ok: false, reason: TURN_TEXT.notRewindable };
    const s = store.current;
    if (msg.optimistic) return { ok: false, reason: "This message is still being sent." };
    if (msg.idx === undefined || !msg.unwindFingerprint) return { ok: false, reason: "Not synced with history yet. Reload the conversation, then try again." };
    if (msg.contextCheckpoint?.editable === false) return { ok: false, reason: "Compaction locked this message; it can't be rewound." };
    if (msg.images?.some((img) => !img.base64)) return { ok: false, reason: TURN_TEXT.imagesMissing };
    if (this.app.isStreaming(convId)) return { ok: false, reason: "Stop the response before rewinding." };
    if (!s.loaded || store.loading.value) return { ok: false, reason: "The conversation is still syncing." };
    const i = s.messages.indexOf(msg);
    if (i < 0) return { ok: false, reason: TURN_TEXT.notRewindable };
    // Both the target and the reviewed last prompt need absolute user
    // indices. Missing canonical rows can shift either end of the rewind.
    if (s.window.unknownUserOffset || s.needsReload) return { ok: false, reason: TURN_TEXT.notRewindable };
    let entry = s.window.startIndex, userIndex = s.window.startUserIndex;
    for (let j = 0; j < s.messages.length; j++) {
      const m = s.messages[j]!;
      if (m.idx === undefined) continue;
      if (m.idx !== entry++) return { ok: false, reason: TURN_TEXT.notRewindable };
      if (j < i && m.kind === "user") userIndex += 1;
    }
    return { ok: true, userMessageIndex: userIndex };
  }

  /** Capture both sets of messages the daemon can discard when the sheet opens.
   * Automation obligations survive a rewind, even if they arrive later. */
  reviewRewind(convId: string): RewindReview {
    const queue = new Map<string, QueuedMessageInfo>();
    for (const q of this.app.sidebar.queueByConv.peek().get(convId) ?? []) {
      if (!isQueuedObligation(q.automation)) queue.set(q.id, q);
    }
    return { messages: this.app.transcripts.peek(convId)?.current.messages ?? [], queue, replyVersion: this.app.replyVersion(convId) };
  }

  /** The text to edit: the message without its document envelopes (they come back as attachments). */
  editableParts(msg: UserMsg): { text: string; attachments: ComposerAttachment[] } {
    const { text, files } = splitEnvelopes(msg.text);
    const voice = this.app.voiceNotes.toDraft(text);
    return { text: voice.text, attachments: [...voice.items, ...files, ...fromImageAttachments(msg.images ?? [])] };
  }

  /**
   * PAR-267: protect the edit in the draft, then unwind. Throws a user-facing
   * error (nothing was unwound) or resolves when the daemon applied it.
   */
  async rewind(convId: string, msg: UserMsg, editedText: string, reviewed = this.reviewRewind(convId)): Promise<void> {
    const check = this.canRewind(convId, msg);
    if (!check.ok) throw new Error(check.reason);
    const images = msg.images ?? [];
    if (images.some((img) => !img.base64)) throw new Error(TURN_TEXT.imagesMissing);
    const { drafts, attachments, persist } = this.app;
    if (!this.app.canSaveDraft(convId)) throw new Error(TURN_TEXT.draftNotSaved);
    const requireReviewed = () => {
      const current = this.app.transcripts.peek(convId)?.current.messages;
      if (!current || !sameSuffix(msg, reviewed.messages, current)) throw new Error(TURN_TEXT.historyChanged);
      for (const q of this.app.sidebar.queueByConv.peek().get(convId) ?? []) {
        if (!isQueuedObligation(q.automation) && !sameQueuedContent(q, reviewed.queue.get(q.id))) throw new Error(TURN_TEXT.queueChanged);
      }
    };
    requireReviewed();
    drafts.requireRestoreRoom(convId, editedText);
    const edit = this.editableParts(msg);
    const before = { text: drafts.get(convId), restoredFrom: drafts.restoredFrom(convId) };
    // A reply belongs to the edited prompt. Do not retarget an existing
    // draft or a reply chosen while the edit sheet was open.
    const reply = !before.text && !before.restoredFrom && !attachments.get(convId).length
      && !attachments.importingFor(convId).peek() && this.app.voice.phaseFor(convId) === "idle"
      && !this.app.chatReplies.peek().has(convId) ? msg.metadata?.replyTo : undefined;
    const keys = [`drafts/${storageId(convId)}`, attachments.storageKey(convId)];
    const operationId = uuid();
    const reqId = this.app.client.newReqId("unwind");
    const pending: PendingRewind = { convId, reqId, operationId, sent: false, suppressed: false };
    this.rewinding.value = pending;
    this.app.restoreDraft(convId, editedText, edit.attachments);
    const returned = reply && this.app.returnReply(convId, reply, reviewed.replyVersion);
    const prepared = drafts.get(convId);
    let saved = false;
    try {
      saved = await persist.flushDrafts(keys);
      if (!saved) throw new Error(TURN_TEXT.draftNotSaved);
      // Send even an empty list. A first prompt can arrive in transit.
      const expectedQueue = [];
      for (const q of reviewed.queue.values()) expectedQueue.push(await reviewedQueueEntry(q));
      await this.app.client.request({
        type: "unwind_conversation", reqId, operationId, convId, userMessageIndex: check.userMessageIndex,
        targetFingerprint: msg.unwindFingerprint!,
        expectedLastUser: lastReviewedUser(reviewed.messages, msg, check.userMessageIndex),
        expectedQueue,
        ...(msg.metadata?.startedAt !== undefined ? { expectedStartedAt: msg.metadata.startedAt } : {}),
      }, {
        timeoutMs: UNWIND_TIMEOUT_MS,
        accept: (e) => (e.type === "conversation_unwound" || e.type === "conversation_loaded") && e.convId === convId,
        beforeWrite: () => {
          // A peer can start a turn during the save or behind a slow upload.
          // An unwind would stop it. Keep receiving events until this point.
          const fresh = this.checkTarget(convId, msg);
          if (!fresh.ok) throw new Error(fresh.reason);
          if (fresh.userMessageIndex !== check.userMessageIndex) throw new Error(TURN_TEXT.notRewindable);
          requireReviewed();
          if (drafts.get(convId) !== prepared || edit.attachments.some(a => !attachments.get(convId).includes(a))) {
            throw new Error(TURN_TEXT.draftNotSaved);
          }
          pending.sent = true;
        },
      });
      this.app.haptic("medium");
    } catch (err) {
      if (!pending.sent) {
        if (drafts.get(convId) === prepared) drafts.set(convId, before.text, before.restoredFrom);
        if (returned && this.app.chatReplies.peek().get(convId) === reply) this.app.clearReply(convId, "rollback");
        if (edit.attachments.length) {
          const ids = new Set(edit.attachments.map(a => a.id));
          attachments.set(convId, attachments.get(convId).filter(a => !ids.has(a.id)));
        }
        if (saved) await persist.flushDrafts(keys);
      } else if (pending.suppressed && this.app.ui.openConvId.peek() === convId) {
        // A refusal leaves the suffix in place. Re-fetch events we ignored.
        this.app.requestLoad(convId);
      }
      throw err;
    } finally {
      if (this.rewinding.peek() === pending) this.rewinding.value = null;
    }
  }

  /** State sees a whole native batch before the request promise settles.
   * Events after our receipt already belong to the post-rewind history. */
  observeRewind(e: Event): "suppress" | "legacy-load" | undefined {
    const p = this.rewinding.peek();
    if (!p?.sent || p.answered) return;
    const { convId, reqId } = e as { convId?: string; reqId?: string };
    if (reqId === p.reqId) {
      if (e.type === "error" || (convId === p.convId && (e.type === "conversation_unwound" || e.type === "conversation_loaded"))) {
        p.answered = true;
        if (e.type === "conversation_loaded") return "legacy-load";
      }
      return;
    }
    if (convId !== p.convId || !SUPERSEDED_BY_UNWIND.has(e.type)) return;
    p.suppressed = true;
    return "suppress";
  }

  isRewinding(convId: string | null): boolean {
    return !!convId && this.rewinding.peek()?.convId === convId;
  }

  // ── replay / compact / trim ──────────────────────────────────────

  private guard(convId: string | null, verb: "replay" | "compact" | "trim"): string {
    if (!convId) throw new Error(`No active conversation to ${verb}.`);
    if (this.app.isStreaming(convId)) throw new Error(`Cannot ${verb} the conversation while it is streaming.`);
    if (verb === "trim") return convId;
    const store = this.app.transcripts.peek(convId);
    const summary = this.app.sidebar.conversations.value.get(convId);
    const hasHistory = (store?.current.messages.some((m) => m.kind === "user" || m.kind === "assistant") ?? false) || (summary?.messageCount ?? 0) > 0;
    if (!hasHistory) throw new Error(`No conversation history to ${verb}.`);
    return convId;
  }

  /** A command can sit behind a large channel write while another client
   * changes or replaces its target. Deferred /queue commands intentionally
   * operate on whatever history exists when they eventually run. */
  private reviewTurn(convId: string) {
    const store = this.app.transcripts.get(convId);
    const { turnRevision, current: { pending } } = store;
    const count = this.app.sidebar.conversations.peek().get(convId)?.messageCount;
    const expectedLastUser = latestPrompt(store.current);
    const beforeWrite = () => {
      const summary = this.app.sidebar.conversations.peek().get(convId);
      if (store !== this.app.transcripts.peek(convId) || store.turnRevision !== turnRevision
        || store.current.pending !== pending || summary?.streaming || summary?.messageCount !== count) {
        throw new Error("The conversation changed. Review it and try again.");
      }
    };
    return { expectedLastUser, beforeWrite };
  }

  /** `/replay` (PAR-270): accepted by a `streaming_started` with our startedAt. */
  async replay(convIdIn: string | null): Promise<void> {
    const convId = this.guard(convIdIn, "replay");
    await this.startTurn(convId, "replay_conversation", false);
  }

  /** `/compact` (PAR-271): status via context_compaction_status (PAR-159). */
  async compact(convIdIn: string | null): Promise<void> {
    const convId = this.guard(convIdIn, "compact");
    await this.startTurn(convId, "compact_conversation", true);
  }

  private async startTurn(convId: string, type: "replay_conversation" | "compact_conversation", compaction: boolean): Promise<void> {
    const store = this.app.transcripts.get(convId);
    const startedAt = Date.now();
    const model = this.app.sidebar.conversations.value.get(convId)?.model;
    store.dispatch({ type: "local_turn_start", startedAt, ...(model ? { model } : {}), compaction });
    const metadata = store.current.pending!.metadata;
    const { expectedLastUser, beforeWrite } = this.reviewTurn(convId);
    this.app.haptic("light");
    try {
      await this.app.client.request({ type, convId, startedAt, expectedLastUser }, {
        beforeWrite,
        accept: (e) => e.type === "ack",
        resolveOn: (e) => e.type === "streaming_started" && e.convId === convId && e.startedAt === startedAt,
      });
    } catch (err) {
      store.dispatch({ type: "local_turn_failed", metadata, compaction });
      throw err;
    }
  }

  /** `/trim <mode> <count>` (PAR-272). */
  async trim(convIdIn: string | null, mode: TrimMode, count: number): Promise<void> {
    const convId = this.guard(convIdIn, "trim");
    const { expectedLastUser, beforeWrite } = this.reviewTurn(convId);
    await this.app.client.request({ type: "trim_conversation", convId, mode, count, expectedLastUser }, {
      beforeWrite, accept: (e) => e.type === "ack",
    });
    this.app.haptic("light");
  }
}
