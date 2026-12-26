/**
 * Turn-level operations (PAR-264…272): stop, background tool, fingerprinted
 * rewind/edit, replay, compaction and trim.
 *
 * Rewind (old app `MessageRewindSheet.swift`, TUI `editmessage.ts`): the edited
 * text and the original images are written to the chat's draft and flushed to
 * storage *before* the irreversible `unwind_conversation` goes out (abort if
 * storage fails). While the rewind is pending, stream/history events for that
 * conversation are ignored (they describe the suffix being deleted) and a
 * submit is refused.
 */
import { signal } from "@preact/signals";
import type { Event, TrimMode } from "../daemon/types";
import { uuid } from "../util/id";
import type { App } from "./app";
import { fromImageAttachments, splitEnvelopes, type ComposerAttachment } from "./attachments";
import type { UserMsg } from "./transcript/model";
import { storageId } from "./drafts";

export const STOP_TIMEOUT_MS = 12_000;
export const UNWIND_TIMEOUT_MS = 30_000;

export const TURN_TEXT = {
  stopping: "Exocortex is already stopping this response.",
  rewinding: "Finishing conversation rewind; submit again in a moment.",
  imagesMissing: "Original image bytes are unavailable; rewind was not performed.",
  notRewindable: "This message cannot safely be rewound. Reload its complete history or stop generation first.",
  draftNotSaved: "Your draft could not be saved, so the rewind was not performed. Try again.",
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
}

export type RewindCheck = { ok: true; userMessageIndex: number } | { ok: false; reason: string };

export class TurnOps {
  /** Conversations whose Stop is in flight: one slot each, so stopping a subagent never blocks the open chat's Stop. */
  readonly stopping = signal<ReadonlySet<string>>(new Set());
  readonly rewinding = signal<PendingRewind | null>(null);

  constructor(private readonly app: App) {}

  // ── stop / background ────────────────────────────────────────────

  /** The logical turn survives a daemon restart. Older daemons only supply its clock. */
  async stop(convId: string): Promise<void> {
    if (this.stopping.peek().has(convId)) {
      this.app.ui.toast(TURN_TEXT.stopping, "warning");
      return;
    }
    const pending = this.app.transcripts.peek(convId)?.current.pending;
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
  async backgroundTool(convId: string): Promise<void> {
    try {
      await this.app.client.request({ type: "background_tool", convId }, { accept: (e) => e.type === "ack" });
      this.app.haptic("light");
    } catch (err) {
      this.app.ui.toast(`Could not background the tool: ${err instanceof Error ? err.message : String(err)}`, "error");
    }
  }

  /** A tool call is running in the live turn. */
  toolRunning(convId: string): boolean {
    const p = this.app.transcripts.peek(convId)?.pending.value;
    if (!p) return false;
    const done = new Set(p.blocks.filter((b) => b.type === "tool_result").map((b) => (b as { toolCallId: string }).toolCallId));
    return p.blocks.some((b) => b.type === "tool_call" && !done.has(b.toolCallId));
  }

  // ── rewind ────────────────────────────────────────────────────────

  /** PAR-266: may this user row be rewound right now? */
  canRewind(convId: string, msg: UserMsg): RewindCheck {
    const store = this.app.transcripts.peek(convId);
    if (!store) return { ok: false, reason: TURN_TEXT.notRewindable };
    const s = store.current;
    if (msg.optimistic) return { ok: false, reason: "This message is still being sent." };
    if (msg.idx === undefined || !msg.unwindFingerprint) return { ok: false, reason: "Not synced with history yet. Reload the conversation, then try again." };
    if (msg.contextCheckpoint?.editable === false) return { ok: false, reason: "Compaction locked this message; it can't be rewound." };
    if (msg.images?.some((img) => !img.base64)) return { ok: false, reason: TURN_TEXT.imagesMissing };
    if (this.app.isStreaming(convId)) return { ok: false, reason: "Stop the response before rewinding." };
    if (!s.loaded || store.loading.value) return { ok: false, reason: "The conversation is still syncing." };
    if (this.rewinding.value) return { ok: false, reason: TURN_TEXT.rewinding };
    const i = s.messages.indexOf(msg);
    if (i < 0) return { ok: false, reason: TURN_TEXT.notRewindable };
    let userIndex = s.window.startUserIndex;
    for (let j = 0; j < i; j++) {
      const m = s.messages[j]!;
      if (m.kind === "user" && m.idx !== undefined) userIndex += 1;
    }
    return { ok: true, userMessageIndex: userIndex };
  }

  /** The text to edit: the message without its document envelopes (they come back as attachments). */
  editableParts(msg: UserMsg): { text: string; attachments: ComposerAttachment[] } {
    const { text, files } = splitEnvelopes(msg.text);
    return { text, attachments: [...files, ...fromImageAttachments(msg.images ?? [])] };
  }

  /**
   * PAR-267: protect the edit in the draft, then unwind. Throws a user-facing
   * error (nothing was unwound) or resolves when the daemon applied it.
   */
  async rewind(convId: string, msg: UserMsg, editedText: string): Promise<void> {
    const check = this.canRewind(convId, msg);
    if (!check.ok) throw new Error(check.reason);
    const images = msg.images ?? [];
    if (images.some((img) => !img.base64)) throw new Error(TURN_TEXT.imagesMissing);
    // The protected write below bypasses the normal draft save queue.
    if (!this.app.drafts.isLoaded || this.app.attachments.loadState.peek() !== "ok") throw new Error(TURN_TEXT.draftNotSaved);
    const { attachments } = this.editableParts(msg);
    const draftId = convId;
    const before = { text: this.app.drafts.get(draftId), attachments: this.app.attachments.get(draftId) };
    this.app.restoreDraft(draftId, editedText, attachments);
    // Protected flush: the irreversible mutation goes out only once the edit is durable.
    try {
      const text = this.app.drafts.get(draftId);
      const snap = this.app.attachments.snapshot(draftId);
      const entries: Record<string, string> = { [`drafts/${storageId(draftId)}`]: JSON.stringify({ text, updatedAt: Date.now() }) };
      if (snap) entries[this.app.attachments.storageKey(draftId)] = JSON.stringify(snap);
      await this.app.bridge.call("storage.setMany", { entries });
    } catch {
      this.app.drafts.set(draftId, before.text);
      this.app.attachments.set(draftId, before.attachments);
      throw new Error(TURN_TEXT.draftNotSaved);
    }
    const operationId = uuid();
    const reqId = this.app.client.newReqId("unwind");
    this.rewinding.value = { convId, reqId, operationId };
    try {
      await this.app.client.request({
        type: "unwind_conversation", reqId, operationId, convId, userMessageIndex: check.userMessageIndex,
        targetFingerprint: msg.unwindFingerprint!,
        ...(msg.metadata?.startedAt !== undefined ? { expectedStartedAt: msg.metadata.startedAt } : {}),
      }, { timeoutMs: UNWIND_TIMEOUT_MS, accept: (e) => e.type === "conversation_unwound" || e.type === "conversation_loaded" });
      this.app.haptic("medium");
    } finally {
      if (this.rewinding.peek()?.operationId === operationId) this.rewinding.value = null;
    }
  }

  /** While a rewind is pending, drop events describing the suffix it deletes. */
  suppresses(e: Event): boolean {
    const p = this.rewinding.peek();
    if (!p) return false;
    const convId = (e as { convId?: string }).convId;
    return convId === p.convId && SUPERSEDED_BY_UNWIND.has(e.type) && (e as { reqId?: string }).reqId !== p.reqId;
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
    this.app.haptic("light");
    try {
      await this.app.client.request({ type, convId, startedAt }, {
        accept: (e) => e.type === "ack",
        resolveOn: (e) => e.type === "streaming_started" && e.convId === convId && e.startedAt === startedAt,
      });
    } catch (err) {
      store.dispatch({ type: "local_turn_failed", startedAt });
      throw err;
    }
  }

  /** `/trim <mode> <count>` (PAR-272). */
  async trim(convIdIn: string | null, mode: TrimMode, count: number): Promise<void> {
    const convId = this.guard(convIdIn, "trim");
    await this.app.client.request({ type: "trim_conversation", convId, mode, count }, { accept: (e) => e.type === "ack" });
    this.app.haptic("light");
  }
}
