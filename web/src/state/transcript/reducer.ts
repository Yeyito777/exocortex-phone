/**
 * Pure transcript reducer: (state, daemon event | local action) → state.
 *
 * Semantics mirror the TUI (tui/src/events/*) and the previous iPhone app:
 * - history windows carry absolute entry/block cursors; older pages prepend;
 * - the live assistant tail (`pending`) is fed by chunks and reconciled by
 *   snapshots (streaming_started blocks, streaming_sync, history_updated
 *   pendingAI) and by message_complete/streaming_stopped canonical blocks;
 * - an injected user turn / notice commits the visible live segment early and
 *   records it in `pending.committed` so completion does not duplicate it.
 * Unchanged sub-objects keep their identity so the UI re-renders minimally.
 */
import type {
  Block,
  ConversationHistoryLoadedEvent,
  ConversationLoadedEvent,
  DisplayEntry,
  Event,
  HistoryUpdatedEvent,
  AIMessagePayload,
  MessageMetadata,
  ImageAttachment,
  MessageQuote,
} from "../../daemon/types";
import { AGENT_MESSAGE_KIND, CONTEXT_COMPACTION_FINISHED_KIND, REACTION_KIND, SENT_MESSAGE_KIND, SEND_USER_MESSAGE_TOOL } from "../../daemon/types";
import {
  assignKeys,
  emptyTranscript,
  entriesToMsgs,
  hasVisibleBlocks,
  identityBase,
  isStrictExtension,
  mergeSnapshot,
  nextKey,
  sameWireValue,
  subtractCommitted,
  type AssistantMsg,
  type Msg,
  type PendingAI,
  type SystemMsg,
  type TranscriptState,
  type UserMsg,
} from "./model";
import { applyDisplayBlocks, elidedRef, keepFetched, sameAssistantWork } from "./elided";

/** Local (client-originated) actions. */
export type TranscriptAction =
  | { type: "local_send"; directSendId?: string; text: string; startedAt: number; model?: string; images?: ImageAttachment[]; replyTo?: MessageQuote }
  | { type: "local_send_failed"; directSendId?: string; startedAt: number }
  | { type: "local_send_accepted"; directSendId?: string; startedAt: number }
  /** Replay/compaction started locally: an empty live tail (no user row) until the daemon's stream adopts it. */
  | { type: "local_turn_start"; startedAt: number; model?: string; compaction?: boolean }
  | { type: "local_turn_failed"; metadata: MessageMetadata; compaction: boolean }
  | { type: "detached_turn_ended" }
  | { type: "hydrate_cache"; state: TranscriptState }
  /** A client-side notice ("✗ …" errors, queue notices): after the live turn while streaming (PAR-129, PAR-161). */
  | { type: "local_notice"; text: string; color?: string; id: string }
  | { type: "reset" };

export type TranscriptInput = Event | TranscriptAction;

/** Unsolicited transcript events (all carry convId). Display block replies
 * are dispatched by ElidedLoader only while their requested rows survive. */
export const TRANSCRIPT_EVENTS = new Set<string>([
  "conversation_loaded", "conversation_history_loaded", "history_updated",
  "streaming_started", "streaming_stopped", "block_start", "text_chunk", "thinking_chunk", "streaming_sync",
  "tool_call", "tool_result", "tokens_update", "context_update", "message_complete",
  "user_message", "system_message", "stream_retry", "context_compaction_status", "connection_wait_status",
  "goal_updated", "conversation_unwound", "system_instructions_updated",
]);

type DirectEcho = Pick<Extract<Event, { type: "user_message" }>, "directSendId" | "queueId" | "automation" | "text" | "images">;

/** Two clients can send in the same millisecond. A peer echo must not confirm our bubble. */
export function matchesDirectEcho(e: DirectEcho, text: string, images?: ImageAttachment[]): boolean {
  // Only untagged sends may use the legacy text and image comparison.
  if (e.directSendId || e.queueId || e.automation || e.text !== text || (e.images?.length ?? 0) !== (images?.length ?? 0)) return false;
  // Large images on the wire can be previews with just the byte count and id.
  return !images || images.every((image, i) => {
    const echo = e.images![i]!;
    return image.mediaType === echo.mediaType && image.sizeBytes === echo.sizeBytes
      && (!image.base64 || !echo.base64 || image.base64 === echo.base64);
  });
}

export function reduceTranscript(state: TranscriptState, input: TranscriptInput): TranscriptState {
  switch (input.type) {
    case "conversation_loaded": return onLoaded(state, input);
    case "conversation_history_loaded": return onHistoryPage(state, input);
    case "history_updated": return onHistoryUpdated(state, input);
    case "display_blocks_loaded": {
      const messages = applyDisplayBlocks(state.messages, input.ranges);
      return messages === state.messages ? state : { ...state, messages };
    }

    case "streaming_started": {
      let s = state;
      const oldTurn = state.pending?.metadata.streamTurnId;
      if (oldTurn && input.streamTurnId && oldTurn !== input.streamTurnId) s = finishStream(state);
      if (input.compactionStartedAt !== undefined) s = { ...s, compactionStartedAt: input.compactionStartedAt ?? null };
      if (input.connectionWaitStartedAt !== undefined) {
        s = { ...s, connectionWait: input.connectionWaitStartedAt == null ? null : { startedAt: input.connectionWaitStartedAt, ...(input.connectionWaitLabel ? { label: input.connectionWaitLabel } : {}) } };
      }
      let p = s.pending;
      if (!p) {
        p = {
          key: liveKey(s.messages, input.startedAt),
          blocks: [],
          metadata: { startedAt: input.startedAt, streamTurnId: input.streamTurnId, endedAt: null, model: input.model, tokens: 0 },
          blockOffset: input.blockOffset ?? 0,
          committed: [],
          hydrated: true,
        };
      } else {
        const sameClock = p.metadata.startedAt === input.startedAt;
        p = {
          ...p,
          // Re-key only while nothing is visible, so a mounted response never remounts.
          key: !sameClock && !hasVisibleBlocks(p.blocks) && !p.committed.length ? liveKey(s.messages, input.startedAt) : p.key,
          metadata: { ...p.metadata, startedAt: input.startedAt, streamTurnId: input.streamTurnId, model: input.model || p.metadata.model, endedAt: null },
        };
      }
      if (input.workTimerStartedAt !== undefined) p = { ...p, metadata: { ...p.metadata, workTimerStartedAt: input.workTimerStartedAt } };
      if (input.generationThroughput && (input.snapshotKind === "start" || input.generationThroughput)) {
        p = { ...p, metadata: { ...p.metadata, generationThroughput: input.generationThroughput } };
      }
      const localOffset = p.blockOffset + p.committed.length;
      if (input.snapshotKind === "start") p = { ...p, blockOffset: input.blockOffset ?? 0, committed: [] };
      if (input.blocks) {
        const sameOffset = input.blockOffset === undefined || input.blockOffset === localOffset;
        const adopt = p.hydrated || p.blocks.length === 0 || (sameOffset && isStrictExtension(p.blocks, input.blocks));
        if (adopt) {
          const blocks = sameOffset ? mergeSnapshot(p.blocks, input.blocks) : input.blocks;
          p = { ...p, blocks, hydrated: true };
          if (!p.committed.length && input.blockOffset !== undefined) p = { ...p, blockOffset: input.blockOffset };
        }
      }
      if (input.tokens !== undefined && (p.hydrated || p.metadata.tokens === 0 || input.tokens >= p.metadata.tokens)) {
        p = { ...p, metadata: { ...p.metadata, tokens: input.tokens } };
      }
      return { ...s, pending: p, retry: input.snapshotKind === "start" || p.blocks.length ? null : s.retry, provider: input.provider, model: input.model || s.model };
    }

    case "block_start":
      return withPending(state, (p) => ({ ...p, hydrated: false, blocks: [...p.blocks, { type: input.blockType, text: "" }] }));

    case "text_chunk":
    case "thinking_chunk": {
      const kind = input.type === "text_chunk" ? "text" : "thinking";
      return withPending(state, (p) => {
        const blocks = p.blocks.slice();
        const last = blocks[blocks.length - 1];
        if (last && last.type === kind) blocks[blocks.length - 1] = { type: kind, text: last.text + input.text };
        else blocks.push({ type: kind, text: input.text });
        return { ...p, hydrated: false, blocks };
      });
    }

    case "streaming_sync":
      return withPending(state, (p) => {
        let end = p.blocks.length;
        while (end > 0) {
          const t = p.blocks[end - 1]!.type;
          if (t !== "text" && t !== "thinking") break;
          end -= 1;
        }
        return { ...p, hydrated: false, blocks: [...p.blocks.slice(0, end), ...input.blocks] };
      });

    case "tool_call":
      return withPending(state, (p) => ({
        ...p,
        hydrated: false,
        blocks: [...p.blocks, {
          type: "tool_call", toolCallId: input.toolCallId, toolName: input.toolName, input: input.input, summary: input.summary,
          ...(input.presentation ? { presentation: input.presentation } : {}),
        }],
      }));

    case "tool_result": {
      const s = withPending(state, (p) => ({
        ...p,
        hydrated: false,
        blocks: [...p.blocks, {
          type: "tool_result", toolCallId: input.toolCallId, toolName: input.toolName, output: input.output, isError: input.isError,
          ...(input.images?.length ? { images: input.images } : {}),
        }],
      }));
      // A message the agent sent the owner goes right after the result of the call that sent it (daemon afterToolResult).
      const sent = s.tail.findIndex((m) => m.kind === "system" && m.afterCall === input.toolCallId);
      if (sent < 0) return s;
      const committed = commitPendingSegment(s);
      const { afterCall: _a, ...msg } = s.tail[sent] as SystemMsg;
      return { ...committed, messages: [...committed.messages, msg], tail: s.tail.filter((_, i) => i !== sent) };
    }

    case "tokens_update":
      return withPending(state, (p) => ({
        ...p,
        metadata: { ...p.metadata, tokens: input.tokens, ...(input.generationThroughput ? { generationThroughput: input.generationThroughput } : {}) },
      }));

    case "context_update":
      return state.contextTokens === input.contextTokens ? state : { ...state, contextTokens: input.contextTokens };

    case "message_complete": {
      const p = state.pending;
      if (!p) return { ...state, retry: null, compactionStartedAt: null, connectionWait: null };
      const blocks = p.blockOffset <= input.blocks.length ? subtractCommitted(input.blocks.slice(p.blockOffset), p.committed) : p.blocks;
      const metadata: MessageMetadata = {
        ...p.metadata,
        endedAt: input.endedAt,
        tokens: input.tokens,
        ...(input.generationThroughput ? { generationThroughput: input.generationThroughput } : {}),
        // Whether the turn answered the owner (owner chat): the chat view folds quiet turns away.
        ...(input.ownerReply !== undefined ? { ownerReply: input.ownerReply } : {}),
      };
      const messages = hasVisibleBlocks(blocks) ? [...state.messages, { kind: "assistant", key: historyKey(state.messages, p), blocks, metadata } as AssistantMsg] : state.messages;
      return finishStream({ ...state, messages });
    }

    case "streaming_stopped": {
      const p = state.pending;
      if (!p) return finishStream(state);
      let blocks = p.blocks;
      if (input.persistedBlocks) {
        blocks = p.blockOffset <= input.persistedBlocks.length ? subtractCommitted(input.persistedBlocks.slice(p.blockOffset), p.committed) : p.blocks;
      }
      const metadata = { ...p.metadata, endedAt: p.metadata.endedAt ?? Date.now() };
      const done: AssistantMsg = { kind: "assistant", key: historyKey(state.messages, p), blocks, metadata };
      if (input.reason === "suspended") done.suspended = true;
      const messages = hasVisibleBlocks(blocks) ? [...state.messages, done] : state.messages;
      return finishStream({ ...state, messages });
    }

    case "user_message": {
      const dup = state.messages.findIndex((m) => {
        if (m.kind !== "user") return false;
        if (input.queueId) return m.metadata?.queueEntryId === input.queueId;
        if (input.startedAt === undefined || m.metadata?.startedAt !== input.startedAt || m.metadata.queueEntryId) return false;
        if (m.metadata.messageId && input.messageId) return m.metadata.messageId === input.messageId;
        if (input.directSendId || m.metadata.directSendId) return m.metadata.directSendId === input.directSendId;
        if (input.automation || m.automation) return !!input.automation && !!m.automation && m.text === input.text;
        return matchesDirectEcho(input, m.text, m.images);
      });
      if (dup >= 0) {
        const existing = state.messages[dup] as UserMsg;
        const newId = !!input.messageId && existing.metadata?.messageId !== input.messageId;
        const newReply = !!input.replyTo && existing.metadata?.replyTo?.id !== input.replyTo.id;
        const newQueuedAt = input.queuedAt !== undefined && existing.metadata?.queuedAt !== input.queuedAt;
        if (!existing.optimistic && !input.images?.length && !newId && !newReply && !newQueuedAt) return state;
        const messages = state.messages.slice();
        const confirmed: UserMsg = { ...existing };
        delete confirmed.optimistic;
        if (input.images?.length) confirmed.images = input.images;
        // His chat message's id (reactions and quotes name it).
        if ((newId || newReply || newQueuedAt) && existing.metadata) {
          confirmed.metadata = { ...existing.metadata, ...(input.messageId ? { messageId: input.messageId } : {}), ...(input.replyTo ? { replyTo: input.replyTo } : {}), ...(input.queuedAt !== undefined ? { queuedAt: input.queuedAt } : {}) };
        }
        // A terminal turn can finish while the phone write is still in flight.
        // Its reply precedes the phone prompt that the daemon just admitted.
        if (existing.optimistic && dup < messages.length - 1 && messages.some((m, i) =>
          i > dup && m.kind === "user" && m.metadata?.directSendId)) {
          messages.splice(dup, 1);
          messages.push(confirmed);
          return { ...state, messages: assignKeys(messages) };
        }
        messages[dup] = confirmed;
        return { ...state, messages };
      }
      let s = commitPendingSegment(state);
      const startedAt = input.startedAt ?? Date.now();
      const metadata: MessageMetadata = {
        startedAt, endedAt: startedAt, model: s.pending?.metadata.model ?? s.model ?? "", tokens: 0,
        ...(input.queueId ? { queueEntryId: input.queueId } : {}),
        ...(input.directSendId ? { directSendId: input.directSendId } : {}),
        // When he sent it, where startedAt is when the turn took it (the chat places it by this).
        ...(input.queuedAt !== undefined ? { queuedAt: input.queuedAt } : {}),
        ...(input.automation ? { automation: input.automation } : {}),
        ...(input.messageId ? { messageId: input.messageId } : {}),
        ...(input.replyTo ? { replyTo: input.replyTo } : {}),
      };
      const user: UserMsg = { kind: "user", key: nextKey(s.messages, identityBase("user", startedAt, undefined)), text: input.text, metadata };
      if (input.images?.length) user.images = input.images;
      if (input.automation) user.automation = input.automation;
      const messages = [...s.messages, user];
      let pending = s.pending;
      if (pending) {
        pending = { ...pending, key: liveKey(messages, pending.metadata.startedAt) };
      }
      s = { ...s, messages, pending };
      return s;
    }

    case "system_message": {
      // For programs only (route moves the usage block shows); the TUI skips them too.
      if (input.hidden) return state;
      if (input.metadata?.kind === SENT_MESSAGE_KIND) return onSentMessage(state, input.text, input.metadata, input.color, isSendCall);
      // An agent's message to another conversation (exo message) splits the turn the same way, after its exo call.
      if (input.metadata?.kind === AGENT_MESSAGE_KIND) return onSentMessage(state, input.text, input.metadata, input.color, isExoCall);
      if (input.metadata?.kind === REACTION_KIND) return onReaction(state, input.text, input.metadata);
      const terminal = input.color === "error" || input.text.startsWith("✗");
      const notice: SystemMsg = { kind: "system", key: `n:${input.streamSeq ?? ""}:${hash(input.text)}`, text: input.text, local: true, at: Date.now() };
      if (input.color) notice.color = input.color;
      if (state.messages.some((m) => m.key === notice.key) || state.tail.some((m) => m.key === notice.key)) return state;
      if (state.pending && hasVisibleBlocks(state.pending.blocks) && !terminal) {
        return { ...state, tail: [...state.tail, notice] };
      }
      const s = commitPendingSegment(state);
      return { ...s, messages: [...s.messages, notice] };
    }

    case "stream_retry": {
      const retry = { attempt: input.attempt, maxAttempts: input.maxAttempts, message: input.errorMessage, at: Date.now() + input.delaySec * 1000, ...(input.resetAt ? { resetAt: input.resetAt } : {}) };
      const p = state.pending;
      if (!p) return { ...state, retry };
      // An unfinished provider block is not a completed round: keep only completed tool rounds.
      let lastTool = -1;
      p.blocks.forEach((b, i) => { if (b.type === "tool_call" || b.type === "tool_result") lastTool = i; });
      const truncated = { ...state, pending: { ...p, blocks: p.blocks.slice(0, lastTool + 1) } };
      return { ...commitPendingSegment(truncated), retry };
    }

    case "context_compaction_status": {
      let s: TranscriptState = { ...state, compactionStartedAt: input.active ? (input.startedAt ?? Date.now()) : null };
      if (input.completedAt !== undefined) {
        const exists = s.messages.some((m) => m.kind === "system" && m.metadata?.kind === CONTEXT_COMPACTION_FINISHED_KIND && m.metadata?.startedAt === input.completedAt);
        if (!exists) {
          s = commitPendingSegment(s);
          const locked = s.messages.map((m) => m.kind === "user" && m.contextCheckpoint?.editable ? { ...m, contextCheckpoint: { ...m.contextCheckpoint, editable: false } } : m);
          const divider: SystemMsg = {
            kind: "system", key: `s:${input.completedAt}`, text: "--- Compaction finished ---", local: true,
            metadata: { startedAt: input.completedAt, endedAt: input.completedAt, model: "", tokens: 0, system: true, kind: CONTEXT_COMPACTION_FINISHED_KIND },
          };
          s = { ...s, messages: [...locked, divider] };
        }
      }
      return s;
    }

    case "connection_wait_status":
      return { ...state, connectionWait: input.active ? { startedAt: input.startedAt ?? Date.now(), ...(input.label ? { label: input.label } : {}) } : null };

    case "goal_updated":
      return { ...state, goal: input.goal };

    case "conversation_unwound": {
      let userIndex = state.window.startUserIndex;
      let cut = -1;
      for (let i = 0; i < state.messages.length; i++) {
        const m = state.messages[i]!;
        if (m.kind !== "user" || m.idx === undefined) continue;
        if (userIndex === input.userMessageIndex) { cut = i; break; }
        userIndex += 1;
      }
      const kept = (cut >= 0 ? state.messages.slice(0, cut) : state.messages).filter((m) => m.kind === "instructions" || m.idx === undefined ? m.kind === "instructions" : m.idx < input.historyTotalEntries);
      const total = input.historyTotalEntries;
      return {
        ...state,
        messages: kept,
        pending: null,
        tail: [],
        contextTokens: input.contextTokens,
        window: { ...state.window, total, startIndex: Math.min(state.window.startIndex, total) },
        // Turns received live lack absolute indices. A peer can rewind a
        // later turn while those earlier rows still belong in the history.
        needsReload: total > 0 && !kept.some((m) => m.idx === total - 1),
      };
    }

    case "system_instructions_updated": {
      const rest = state.messages.filter((m) => m.kind !== "instructions");
      return { ...state, messages: input.text ? [{ kind: "instructions", key: "instructions", text: input.text }, ...rest] : rest };
    }

    // ── local actions ───────────────────────────────────────────────
    case "local_send": {
      let s = state;
      if (s.pending) s = commitPendingSegment(s);
      // His reply shows its quote on the optimistic bubble at once.
      const metadata: MessageMetadata = {
        startedAt: input.startedAt, endedAt: input.startedAt, model: input.model ?? s.model ?? "", tokens: 0,
        ...(input.directSendId ? { directSendId: input.directSendId } : {}),
        ...(input.replyTo ? { replyTo: input.replyTo } : {}),
      };
      const user: UserMsg = { kind: "user", key: nextKey(s.messages, identityBase("user", input.startedAt, undefined)), text: input.text, metadata, optimistic: true };
      if (input.images?.length) user.images = input.images;
      const messages = [...s.messages, user];
      const pending: PendingAI = {
        key: liveKey(messages, input.startedAt),
        blocks: [],
        metadata: { startedAt: input.startedAt, endedAt: null, model: input.model ?? s.model ?? "", tokens: 0 },
        blockOffset: 0,
        committed: [],
        hydrated: true,
      };
      return { ...s, messages, pending, retry: null };
    }
    case "local_send_failed": {
      const messages = state.messages.filter((m) => !(m.kind === "user" && m.optimistic && m.metadata?.startedAt === input.startedAt && m.metadata.directSendId === input.directSendId));
      const pending = state.pending && !state.pending.metadata.streamTurnId && state.pending.metadata.startedAt === input.startedAt && !hasVisibleBlocks(state.pending.blocks) ? null : state.pending;
      return { ...state, messages, pending };
    }
    case "local_send_accepted": {
      const i = state.messages.findIndex((m) => m.kind === "user" && m.optimistic && m.metadata?.startedAt === input.startedAt && m.metadata.directSendId === input.directSendId);
      if (i < 0) return state;
      const messages = state.messages.slice();
      const { optimistic: _o, ...rest } = messages[i] as UserMsg;
      messages[i] = rest as UserMsg;
      return { ...state, messages };
    }
    case "local_turn_start": {
      if (state.pending) return state;
      const pending: PendingAI = {
        key: liveKey(state.messages, input.startedAt),
        blocks: [],
        metadata: { startedAt: input.startedAt, endedAt: null, model: input.model ?? state.model ?? "", tokens: 0 },
        blockOffset: 0,
        committed: [],
        hydrated: true,
      };
      return { ...state, pending, retry: null, ...(input.compaction ? { compactionStartedAt: input.startedAt } : {}) };
    }
    case "detached_turn_ended": {
      const p = state.pending;
      if (!p || (!p.metadata.streamTurnId && state.messages.some(m =>
        m.kind === "user" && m.optimistic && m.metadata?.startedAt === p.metadata.startedAt))) return state;
      // A sidebar summary does not contain the final blocks. Leave the
      // completed answer to the next load instead of committing a fragment.
      return finishStream(state);
    }
    case "local_turn_failed": {
      const p = state.pending;
      // A peer's streaming_started replaces even same-clock metadata.
      // Only remove the untouched optimistic tail of the failed request.
      const pending = p && p.metadata === input.metadata && !hasVisibleBlocks(p.blocks) ? null : p;
      const compactionStartedAt = input.compaction && state.compactionStartedAt === input.metadata.startedAt ? null : state.compactionStartedAt;
      return { ...state, pending, compactionStartedAt };
    }
    case "hydrate_cache":
      return state.loaded ? state : { ...input.state, fromCache: true, loaded: false };
    case "local_notice": {
      const notice: SystemMsg = { kind: "system", key: `n:local:${input.id}`, text: input.text, local: true };
      if (input.color) notice.color = input.color;
      if (state.messages.some((m) => m.key === notice.key) || state.tail.some((m) => m.key === notice.key)) return state;
      return state.pending ? { ...state, tail: [...state.tail, notice] } : { ...state, messages: [...state.messages, notice] };
    }
    case "reset":
      return emptyTranscript(state.convId);
    default:
      return state;
  }
}

// ── helpers ─────────────────────────────────────────────────────────

function withPending(state: TranscriptState, f: (p: PendingAI) => PendingAI): TranscriptState {
  if (!state.pending) return state;
  const pending = f(state.pending);
  // A resumed attempt may begin with a tool, with no text until it finishes.
  return { ...state, pending, retry: pending.blocks.length ? null : state.retry };
}

/**
 * A message the agent sent the owner (send_user_message): a system entry keyed
 * like its history entry (`s:<startedAt>`), so the canonical copy never
 * remounts it. It arrives while its call runs: it waits in the tail (above the
 * live row) until that call's result, then goes right after it, where history
 * puts it; with no call running it goes in at once.
 */
const isSendCall = (name: string) => name === SEND_USER_MESSAGE_TOOL;
/** The exo tool, natively or through MCP (`mcp__exocortex__exo`). */
const isExoCall = (name: string) => name === "exo" || name.endsWith("__exo");

function onSentMessage(state: TranscriptState, text: string, metadata: MessageMetadata, color: string | undefined, isCall: (toolName: string) => boolean): TranscriptState {
  const key = identityBase("system", metadata.startedAt, undefined);
  if (state.messages.some((m) => m.key === key) || state.tail.some((m) => m.key === key)) return state;
  const msg: SystemMsg = { kind: "system", key, text, metadata };
  if (color) msg.color = color;
  const p = state.pending;
  if (p && hasVisibleBlocks(p.blocks)) {
    // An earlier result with the same id cannot answer a later call.
    const answered = new Set<string>();
    for (let i = p.blocks.length - 1; i >= 0; i--) {
      const b = p.blocks[i]!;
      if (b.type === "tool_result") answered.add(b.toolCallId);
      else if (b.type === "tool_call" && isCall(b.toolName) && !answered.has(b.toolCallId)) {
        return { ...state, tail: [...state.tail, { ...msg, afterCall: b.toolCallId }] };
      }
    }
  }
  const s = commitPendingSegment(state);
  return { ...s, messages: [...s.messages, msg] };
}

/**
 * The agent's reaction, live (Exocortex b7f2078e): a chip under his message at
 * once, never a row (the transcript hides reaction entries), so it never
 * splits the running turn either.
 */
function onReaction(state: TranscriptState, text: string, metadata: MessageMetadata): TranscriptState {
  const key = identityBase("system", metadata.startedAt, undefined);
  if (state.messages.some((m) => m.key === key) || state.tail.some((m) => m.key === key)) return state;
  const msg: SystemMsg = { kind: "system", key, text, metadata };
  // Hidden wherever it sits: not in the tail (which would end the running turn's footer early).
  return { ...state, messages: [...state.messages, msg] };
}

function finishStream(state: TranscriptState): TranscriptState {
  const tail = state.tail.some((m) => m.kind === "system" && m.afterCall) ? state.tail.map((m) => {
    if (m.kind !== "system" || !m.afterCall) return m;
    const { afterCall: _a, ...rest } = m;
    return rest;
  }) : state.tail;
  return {
    ...state,
    messages: tail.length ? [...state.messages, ...tail] : state.messages,
    tail: [],
    pending: null,
    retry: null,
    compactionStartedAt: null,
    connectionWait: null,
  };
}

/** Move the visible live segment into `messages` as its own message; the turn continues empty. */
function commitPendingSegment(state: TranscriptState): TranscriptState {
  const p = state.pending;
  if (!p || !hasVisibleBlocks(p.blocks)) return state;
  const seg: AssistantMsg = { kind: "assistant", key: historyKey(state.messages, p), blocks: p.blocks, metadata: { ...p.metadata } };
  const messages = [...state.messages, seg];
  return {
    ...state,
    messages,
    pending: { ...p, key: liveKey(messages, p.metadata.startedAt), blocks: [], committed: [...p.committed, ...p.blocks] },
  };
}

/**
 * The live tail's key. History rows are keyed `a:<start>`, `#2`, `#3`… and renumber as pages
 * arrive; the tail lives in its own `live:` namespace so no history row can ever take its key
 * (sharing one, the transcript took the tail for a finished row and showed no live row: owner
 * reports Nov 24–26). What the tail commits becomes a history row with a history key, the one
 * the daemon's canonical history gives it, so a later reload does not remount it.
 */
function liveKey(messages: readonly Msg[], startedAt: number): string {
  return nextKey(messages, `live:${startedAt}`);
}

function historyKey(messages: readonly Msg[], p: PendingAI): string {
  return nextKey(messages, identityBase("assistant", p.metadata.startedAt, undefined));
}

function sameTurn(a: PendingAI | null, b: PendingAI | null): boolean {
  if (!a || !b) return false;
  const left = a.metadata, right = b.metadata;
  if (left.streamTurnId && right.streamTurnId) return left.streamTurnId === right.streamTurnId;
  return left.startedAt === right.startedAt;
}

/** Only a still-paused attempt on the same turn can keep a retry countdown. */
function snapshotStatus(state: TranscriptState, pending: PendingAI | null) {
  const continuing = sameTurn(state.pending, pending);
  return {
    retry: continuing && !pending?.blocks.length ? state.retry : null,
    compactionStartedAt: continuing ? state.compactionStartedAt : null,
    connectionWait: continuing ? state.connectionWait : null,
  };
}

function pendingFromPayload(payload: AIMessagePayload, messages: readonly Msg[], previous: PendingAI | null): PendingAI {
  const startedAt = payload.metadata?.startedAt ?? previous?.metadata.startedAt ?? Date.now();
  const keep = previous && previous.metadata.startedAt === startedAt ? previous.key : liveKey(messages, startedAt);
  return {
    key: keep,
    blocks: payload.blocks,
    metadata: payload.metadata ?? { startedAt, endedAt: null, model: previous?.metadata.model ?? "", tokens: 0 },
    blockOffset: Math.max(0, payload.blockOffset ?? 0),
    committed: [],
    hydrated: true,
  };
}

/** Keep an unconfirmed optimistic user echo that the canonical window does not contain yet. */
function restoreOptimistic(prev: readonly Msg[], next: Msg[]): Msg[] {
  const optimistic = prev.filter((m): m is UserMsg => m.kind === "user" && !!m.optimistic);
  if (!optimistic.length) return next;
  const missing = optimistic.filter(m => !next.some(row => {
    if (row.kind !== "user" || row.metadata?.queueEntryId || row.metadata?.startedAt !== m.metadata?.startedAt) return false;
    if (row.metadata?.directSendId || m.metadata?.directSendId) return row.metadata?.directSendId === m.metadata?.directSendId;
    return matchesDirectEcho(row, m.text, m.images);
  }));
  return missing.length ? [...next, ...missing] : next;
}

/** Drop older copies of the same queue entry or chat message. Separate
 * canonical positions cannot be collapsed on a legacy clock alone. */
function dedupeUsers(msgs: Msg[]): Msg[] {
  const seen = new Set<string>();
  const out: Msg[] = [];
  let dropped = false;
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i]!;
    // restoreOptimistic already matched pending echoes by identity or
    // content. A clock collision must not evict either remaining row.
    if (m.kind === "user" && m.metadata && !m.optimistic
      && (m.idx === undefined || m.metadata.queueEntryId || m.metadata.directSendId || m.metadata.messageId)) {
      const { queueEntryId, startedAt, messageId, directSendId } = m.metadata;
      const id = queueEntryId ? `q:${queueEntryId}`
        : directSendId && !messageId ? `direct:${startedAt}:${directSendId}`
        : `t:${startedAt}:${messageId ?? ""}`;
      if (seen.has(id)) { dropped = true; continue; }
      seen.add(id);
    }
    out.push(m);
  }
  return dropped ? out.reverse() : msgs;
}

/** Reuse previous message objects that are structurally identical (keeps UI identity + skips renders). */
function reuseIdentical(prev: readonly Msg[], next: Msg[]): Msg[] {
  if (!prev.length) return next;
  const byKey = new Map(prev.map((m) => [m.key, m]));
  return next.map((m) => {
    const old = byKey.get(m.key);
    if (!old || !sameMsg(old, m)) return m;
    if (old.idx === m.idx && (old.kind !== "assistant" || old.blockStart === (m as AssistantMsg).blockStart)) return old;
    // Same content, new position (local → canonical): keep inner references so views skip work.
    const moved = { ...old } as Msg;
    if (m.idx === undefined) delete moved.idx; else moved.idx = m.idx;
    if (moved.kind === "assistant") {
      const bs = (m as AssistantMsg).blockStart;
      if (bs === undefined) delete moved.blockStart; else moved.blockStart = bs;
    }
    if (moved.kind === "user" && m.kind === "user") {
      moved.metadata = m.metadata;
      if (m.unwindFingerprint) moved.unwindFingerprint = m.unwindFingerprint;
      if (m.contextCheckpoint) moved.contextCheckpoint = m.contextCheckpoint;
    }
    return moved;
  });
}

/** A warm reload may compact older photos to imageId-only previews, or
 * restore their bytes when a message is back in the editable window. */
function sameImages(a: ImageAttachment[] | undefined, b: ImageAttachment[] | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a.every((x, i) => {
    const y = b[i]!;
    return x.imageId === y.imageId && x.mediaType === y.mediaType && x.sizeBytes === y.sizeBytes
      && x.width === y.width && x.height === y.height && x.base64 === y.base64;
  });
}

function sameMsg(a: Msg, b: Msg): boolean {
  if (a.kind !== b.kind) return false;
  switch (a.kind) {
    case "assistant": {
      const bb = b as AssistantMsg;
      return a.metadata?.endedAt === bb.metadata?.endedAt && a.metadata?.tokens === bb.metadata?.tokens && a.metadata?.ownerReply === bb.metadata?.ownerReply && blocksSame(a.blocks, bb.blocks);
    }
    case "user": {
      const bu = b as UserMsg;
      return a.text === bu.text && !!a.optimistic === !!bu.optimistic && sameImages(a.images, bu.images)
        && a.metadata?.directSendId === bu.metadata?.directSendId && a.metadata?.messageId === bu.metadata?.messageId
        && a.metadata?.queueEntryId === bu.metadata?.queueEntryId && a.metadata?.queuedAt === bu.metadata?.queuedAt
        && sameWireValue(a.metadata?.replyTo, bu.metadata?.replyTo) && sameWireValue(a.automation, bu.automation)
        && a.unwindFingerprint === bu.unwindFingerprint && a.contextCheckpoint?.editable === bu.contextCheckpoint?.editable
        && a.contextCheckpoint?.contextTokens === bu.contextCheckpoint?.contextTokens;
    }
    case "system": {
      const bs = b as SystemMsg;
      return a.text === bs.text && a.color === bs.color && a.metadata?.kind === bs.metadata?.kind
        && sameWireValue(a.metadata?.sent, bs.metadata?.sent)
        && sameWireValue(a.metadata?.reaction, bs.metadata?.reaction)
        && sameWireValue(a.metadata?.agentMessage, bs.metadata?.agentMessage);
    }
    case "instructions":
      return a.text === (b as typeof a).text;
  }
}

function blocksSame(a: readonly Block[], b: readonly Block[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!, y = b[i]!;
    if (x.type !== y.type) return false;
    // A trim can move an otherwise identical folded turn. Its placeholders
    // must fetch by the new absolute positions on the next unfold.
    const left = elidedRef(x), right = elidedRef(y);
    if (left?.entry !== right?.entry || left?.block !== right?.block || left?.end !== right?.end || left?.tool !== right?.tool) return false;
    if (x.type === "text" || x.type === "thinking") { if (x.text !== (y as typeof x).text) return false; }
    else if (!sameWireValue(x, y)) return false;
  }
  return true;
}

function finalize(prev: TranscriptState, messages: Msg[]): Msg[] {
  return reuseIdentical(prev.messages, keepFetched(prev.messages, assignKeys(dedupeUsers(messages))));
}

function windowFrom(ev: { historyStartIndex?: number; historyStartBlockIndex?: number; historyStartUserIndex?: number; historyTotalEntries?: number; hasOlderHistory?: boolean }, entries: DisplayEntry[]) {
  const nonInstr = entries.filter((e) => e.type !== "system_instructions").length;
  return {
    startIndex: ev.historyStartIndex ?? 0,
    startBlockIndex: ev.historyStartBlockIndex ?? 0,
    startUserIndex: ev.historyStartUserIndex ?? 0,
    ...(ev.historyStartUserIndex === undefined && (ev.historyStartIndex || ev.hasOlderHistory) ? { unknownUserOffset: true } : {}),
    total: ev.historyTotalEntries ?? (ev.historyStartIndex ?? 0) + nonInstr,
    hasOlder: ev.hasOlderHistory ?? false,
  };
}

/** A send can reach history before its tool result reaches this client.
 * Once the page contains it, that result must not append it again. */
function remainingTail(tail: Msg[], messages: Msg[]): Msg[] {
  if (!tail.length) return tail;
  return tail.filter((m) => {
    if (m.kind !== "system" || !m.afterCall) return true;
    const id = m.metadata?.sent?.id;
    return !messages.some((row) => row.kind === "system" && (id
      ? row.metadata?.sent?.id === id
      : row.metadata?.kind === m.metadata?.kind && row.metadata?.startedAt === m.metadata?.startedAt && row.text === m.text));
  });
}

function onLoaded(state: TranscriptState, ev: ConversationLoadedEvent): TranscriptState {
  let window = windowFrom(ev, ev.entries);
  const { instructions, msgs } = entriesToMsgs(ev.entries, window.startIndex, window.startBlockIndex);
  let body = msgs;
  // Reload of a conversation we already show (reconnect, reopen): keep the older
  // pages the reader has loaded when the new window continues them exactly.
  if (state.loaded && !state.needsReload && window.startIndex > state.window.startIndex && window.startBlockIndex === 0 && body[0]) {
    const local = state.messages.find((m) => m.idx === window.startIndex);
    const first = body[0];
    if (local && local.key === first.key && (local.kind === "assistant"
      ? !local.blockStart && first.kind === "assistant" && sameAssistantWork(local, first)
      : sameMsg(local, first))) {
      const prefix = state.messages.filter((m) => m.kind !== "instructions" && m.idx !== undefined && m.idx < window.startIndex);
      body = [...prefix, ...body];
      window = { ...state.window, total: window.total };
    }
  }
  let messages: Msg[] = instructions ? [instructions, ...body] : body;
  messages = restoreOptimistic(state.messages, messages);
  let pending: PendingAI | null = null;
  if (ev.pendingAI) {
    const fresh = pendingFromPayload(ev.pendingAI, messages, state.pending);
    // An accepted load is authoritative. A retry while disconnected can
    // clear or shorten the live text without advancing the block offset.
    const old = state.pending;
    pending = old && old.blockOffset === fresh.blockOffset && sameTurn(old, fresh)
      ? { ...fresh, blocks: mergeSnapshot(old.blocks, fresh.blocks) } : fresh;
  } else if (state.pending && messages.some((m) => m.kind === "user" && m.optimistic && m.metadata?.startedAt === state.pending!.metadata.startedAt)) {
    // Only an echo still absent from the new page can be awaiting admission.
    pending = state.pending;
  }
  return {
    ...state,
    loaded: true,
    fromCache: false,
    needsReload: false,
    cachedRun: null,
    messages: finalize(state, messages),
    pending,
    tail: pending ? remainingTail(state.tail, messages) : [],
    window,
    provider: ev.provider,
    model: ev.model,
    effort: ev.effort,
    fastMode: ev.fastMode,
    contextTokens: ev.contextTokens,
    goal: ev.goal ?? null,
    toolOutputsIncluded: ev.toolOutputsIncluded,
    ...snapshotStatus(state, pending),
  };
}

/** Whether a page response continues exactly where the loaded window starts. */
export function pageMatches(state: TranscriptState, ev: ConversationHistoryLoadedEvent): boolean {
  return ev.historyEndIndex === state.window.startIndex && (ev.historyEndBlockIndex ?? 0) === state.window.startBlockIndex;
}

function onHistoryPage(state: TranscriptState, ev: ConversationHistoryLoadedEvent): TranscriptState {
  if (!state.loaded || !pageMatches(state, ev)) return state;
  const { msgs: older } = entriesToMsgs(ev.entries, ev.historyStartIndex, ev.historyStartBlockIndex ?? 0);
  const instr = state.messages.filter((m) => m.kind === "instructions");
  let rest = state.messages.filter((m) => m.kind !== "instructions");
  const end = ev.historyEndBlockIndex ?? 0;
  if (end > 0) {
    // A peer can replace the turn while paging. The echoed cursor alone
    // doesn't prove the entry is still an assistant or reaches the seam.
    const head = older.pop(), first = rest[0];
    if (head?.kind !== "assistant" || first?.kind !== "assistant"
      || head.idx !== ev.historyEndIndex || first.idx !== ev.historyEndIndex
      || !head.blocks.length || (head.blockStart ?? 0) + head.blocks.length !== end
      || (head.metadata?.startedAt !== undefined && first.metadata?.startedAt !== undefined
        && head.metadata.startedAt !== first.metadata.startedAt)) {
      return { ...state, needsReload: true };
    }
    const joined: AssistantMsg = { ...first, blocks: [...head.blocks, ...first.blocks] };
    if (head.blockStart) joined.blockStart = head.blockStart; else delete joined.blockStart;
    rest = [joined, ...rest.slice(1)];
  }
  return {
    ...state,
    messages: finalize(state, [...instr, ...older, ...rest]),
    window: {
      startIndex: ev.historyStartIndex,
      startBlockIndex: ev.historyStartBlockIndex ?? 0,
      startUserIndex: ev.historyStartUserIndex,
      total: ev.historyTotalEntries,
      hasOlder: ev.hasOlderHistory,
    },
  };
}

function onHistoryUpdated(state: TranscriptState, ev: HistoryUpdatedEvent): TranscriptState {
  const evWindow = windowFrom(ev, ev.entries);
  const { instructions, msgs } = entriesToMsgs(ev.entries, evWindow.startIndex, evWindow.startBlockIndex);
  let window = evWindow;
  let body = msgs;
  // A large new reply can advance the newest page past entire entries or
  // blocks we never loaded. Keep the new cursor in that case: inheriting
  // the old one would make the missing stretch unreachable by paging.
  if (state.loaded && !state.needsReload && !ev.resetHistoryWindow && (
    state.window.startIndex < evWindow.startIndex ||
    (state.window.startIndex === evWindow.startIndex && state.window.startBlockIndex < evWindow.startBlockIndex)
  )) {
    const prefix = state.messages.filter((m) => m.kind !== "instructions" && m.idx !== undefined && m.idx < evWindow.startIndex);
    let contiguous = prefix.at(-1)?.idx === evWindow.startIndex - 1;
    if (evWindow.startBlockIndex > 0) {
      contiguous = false;
      const first = body[0];
      const local = state.messages.find((m): m is AssistantMsg => m.kind === "assistant" && m.idx === evWindow.startIndex);
      const count = evWindow.startBlockIndex - (local?.blockStart ?? 0);
      if (first?.kind === "assistant" && local && count > 0 && count <= local.blocks.length
        && sameAssistantWork(local, first, "update")) {
        const joined: AssistantMsg = { ...first, blocks: [...local.blocks.slice(0, count), ...first.blocks] };
        if (local.blockStart) joined.blockStart = local.blockStart; else delete joined.blockStart;
        body = [joined, ...body.slice(1)];
        contiguous = true;
      }
    }
    if (contiguous) {
      body = [...prefix, ...body];
      window = { ...state.window, total: evWindow.total };
    }
  }
  const instr = instructions ?? (state.messages.find((m) => m.kind === "instructions") ?? null);
  let messages: Msg[] = instr ? [instr, ...body] : body;
  messages = restoreOptimistic(state.messages, messages);
  let pending = state.pending;
  if ("pendingAI" in ev && ev.pendingAI !== undefined) {
    pending = ev.pendingAI ? pendingFromPayload(ev.pendingAI, messages, state.pending) : null;
  }
  return {
    ...state,
    loaded: true,
    fromCache: false,
    messages: finalize(state, messages),
    pending,
    ...(ev.pendingAI !== undefined ? snapshotStatus(state, pending) : {}),
    tail: pending ? remainingTail(state.tail, messages) : [],
    window,
    contextTokens: ev.contextTokens,
    toolOutputsIncluded: ev.toolOutputsIncluded,
  };
}

function hash(text: string): string {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return (h >>> 0).toString(36);
}
