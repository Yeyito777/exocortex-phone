/**
 * Display model for one conversation's transcript. Everything here is plain
 * immutable data so the reducer is pure and the UI can rely on reference
 * equality: an unchanged message keeps its object identity across events.
 */
import type {
  Block,
  ConversationGoal,
  DisplayEntry,
  EffortLevel,
  ImageAttachment,
  MessageMetadata,
  ModelId,
  ProviderId,
  ToolCallBlock,
  ToolResultBlock,
  UserMessageAutomation,
  UserMessageContextCheckpoint,
} from "../../daemon/types";
import type { QueuedMessageInfo } from "../../daemon/types";
import type { FastMode } from "../../daemon/protocol/messages";

interface MsgBase {
  /** Stable render identity (see `identityBase`). Survives live → complete → canonical. */
  key: string;
  /** Absolute history entry index when the message came from daemon history. */
  idx?: number;
}

export interface UserMsg extends MsgBase {
  kind: "user";
  text: string;
  images?: ImageAttachment[];
  metadata: MessageMetadata | null;
  unwindFingerprint?: string;
  contextCheckpoint?: UserMessageContextCheckpoint;
  automation?: UserMessageAutomation;
  /** Local echo of a send the daemon has not confirmed yet. */
  optimistic?: boolean;
  /** A chat send the daemon refused, shown where he sent it (made by the transcript, F8). */
  failed?: { id: string; convId: string; reason: string; restored: boolean; unconfirmed?: "direct" | "queue" | "legacy"; sending?: boolean };
  /** His message waiting in the queue, shown as sent (made by the chat, chat-order.ts). */
  waiting?: QueuedMessageInfo;
}

export interface AssistantMsg extends MsgBase {
  kind: "assistant";
  blocks: Block[];
  metadata: MessageMetadata | null;
  /** First block index of this entry when the loaded window starts inside it. */
  blockStart?: number;
  /** The turn stopped for a durable sleep (`streaming_stopped {reason: "suspended"}`): shown in warning colour. */
  suspended?: boolean;
}

export interface SystemMsg extends MsgBase {
  kind: "system";
  text: string;
  color?: string;
  metadata?: MessageMetadata | null;
  /** Locally generated notice (retry/compaction); replaced by canonical history. */
  local?: boolean;
  /** A sent message waiting (in the live tail) for the result of the call that sent it. */
  afterCall?: string;
  /** When this client got a live notice (history stores errors with no time): the chat view's error clock. */
  at?: number;
  /** The chat view's day row (F3), made by the transcript: `text` is its label. */
  day?: true;
}

export interface InstructionsMsg extends MsgBase {
  kind: "instructions";
  text: string;
}

export type Msg = UserMsg | AssistantMsg | SystemMsg | InstructionsMsg;

export interface PendingAI {
  key: string;
  blocks: Block[];
  metadata: MessageMetadata;
  /** Canonical active-turn blocks already represented by history before this tail. */
  blockOffset: number;
  /** Blocks of this turn committed early as separate messages (around injected turns). */
  committed: Block[];
  /** True until a live chunk arrives after the last snapshot. */
  hydrated: boolean;
}

export interface HistoryWindow {
  startIndex: number;
  startBlockIndex: number;
  startUserIndex: number;
  /** Some legacy partial snapshots have no absolute user offset. */
  unknownUserOffset?: boolean;
  total: number;
  hasOlder: boolean;
}

export interface TranscriptState {
  convId: string;
  /** A `conversation_loaded` was applied (otherwise messages come from cache only). */
  loaded: boolean;
  /** Messages came from the local cache and await revalidation. */
  fromCache: boolean;
  messages: Msg[];
  pending: PendingAI | null;
  /** Ordinary notices that arrived mid-stream; flushed after the stream stops. */
  tail: Msg[];
  window: HistoryWindow;
  provider?: ProviderId;
  model?: ModelId;
  effort?: EffortLevel;
  fastMode?: FastMode;
  contextTokens: number | null;
  goal: ConversationGoal | null;
  compactionStartedAt: number | null;
  connectionWait: { startedAt: number; label?: string } | null;
  retry: { attempt: number; maxAttempts: number; message: string; at: number; resetAt?: number } | null;
  toolOutputsIncluded: boolean;
  /** Set when the transcript must be reloaded from the daemon (after an unwind emptied it). */
  needsReload: boolean;
  /**
   * The live turn a cached copy was saved during (the cache keeps no live tail): until the
   * daemon's load, a chat still streaming shows its working row, not a finished-looking turn.
   */
  cachedRun?: { key: string; startedAt: number; model: string } | null;
}

export function emptyWindow(): HistoryWindow {
  return { startIndex: 0, startBlockIndex: 0, startUserIndex: 0, total: 0, hasOlder: false };
}

export function emptyTranscript(convId: string): TranscriptState {
  return {
    convId,
    loaded: false,
    fromCache: false,
    messages: [],
    pending: null,
    tail: [],
    window: emptyWindow(),
    contextTokens: null,
    goal: null,
    compactionStartedAt: null,
    connectionWait: null,
    retry: null,
    toolOutputsIncluded: false,
    needsReload: false,
  };
}

// ── identities ──────────────────────────────────────────────────────

/**
 * Base identity of a message: role + turn clock. Optimistic echoes, live tails,
 * completed messages and canonical history entries all agree on it, so the UI
 * never remounts a message when its source changes.
 */
export function identityBase(kind: Msg["kind"], startedAt: number | undefined, idx: number | undefined): string {
  const r = kind === "user" ? "u" : kind === "assistant" ? "a" : kind === "system" ? "s" : "i";
  if (kind === "instructions") return "instructions";
  if (startedAt !== undefined && Number.isFinite(startedAt)) return `${r}:${startedAt}`;
  return `${r}:e${idx ?? "x"}`;
}

export function baseKey(key: string): string {
  const i = key.indexOf("#");
  return i < 0 ? key : key.slice(0, i);
}

/**
 * Re-derive keys in list order, disambiguating repeated identities with `#n`.
 * Messages whose key is already right keep their object identity.
 */
export function assignKeys<T extends Msg>(msgs: T[]): T[] {
  const seen = new Map<string, number>();
  let changed = false;
  const out = msgs.map((m) => {
    const base = baseKey(m.key);
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    const key = n === 1 ? base : `${base}#${n}`;
    if (key === m.key) return m;
    changed = true;
    return { ...m, key };
  });
  return changed ? out : msgs;
}

/** Key a new message with identity `base` would get if appended after `msgs`. */
export function nextKey(msgs: readonly Msg[], base: string): string {
  let n = 0;
  for (const m of msgs) if (baseKey(m.key) === base) n += 1;
  return n === 0 ? base : `${base}#${n + 1}`;
}

// ── entries → messages ──────────────────────────────────────────────

export function entryToMsg(entry: DisplayEntry, idx: number | undefined): Msg {
  switch (entry.type) {
    case "system_instructions":
      return { kind: "instructions", key: "instructions", text: entry.text };
    case "user": {
      const m: UserMsg = {
        kind: "user",
        key: identityBase("user", entry.metadata?.startedAt, idx),
        text: entry.text,
        metadata: entry.metadata ?? null,
      };
      if (idx !== undefined) m.idx = idx;
      if (entry.images?.length) m.images = entry.images;
      if (entry.unwindFingerprint) m.unwindFingerprint = entry.unwindFingerprint;
      if (entry.contextCheckpoint) m.contextCheckpoint = entry.contextCheckpoint;
      if (entry.metadata?.automation) m.automation = entry.metadata.automation;
      return m;
    }
    case "ai": {
      const m: AssistantMsg = {
        kind: "assistant",
        key: identityBase("assistant", entry.metadata?.startedAt, idx),
        blocks: entry.blocks,
        metadata: entry.metadata,
      };
      if (idx !== undefined) m.idx = idx;
      return m;
    }
    case "system": {
      const m: SystemMsg = {
        kind: "system",
        key: identityBase("system", entry.metadata?.startedAt, idx),
        text: entry.text,
      };
      if (idx !== undefined) m.idx = idx;
      if (entry.color) m.color = entry.color;
      if (entry.metadata) m.metadata = entry.metadata;
      return m;
    }
  }
}

/**
 * Convert a history window. Non-instruction entries are numbered from
 * `startIndex`; the first one starts at block `startBlockIndex` if partial.
 */
export function entriesToMsgs(entries: DisplayEntry[], startIndex: number, startBlockIndex = 0): { instructions: InstructionsMsg | null; msgs: Msg[] } {
  let instructions: InstructionsMsg | null = null;
  const msgs: Msg[] = [];
  let idx = startIndex;
  for (const entry of entries) {
    if (entry.type === "system_instructions") {
      instructions = entryToMsg(entry, undefined) as InstructionsMsg;
      continue;
    }
    const m = entryToMsg(entry, idx);
    if (m.kind === "assistant" && idx === startIndex && startBlockIndex > 0) m.blockStart = startBlockIndex;
    msgs.push(m);
    idx += 1;
  }
  return { instructions, msgs };
}

// ── block helpers ───────────────────────────────────────────────────

/** Compare JSON data without serializing large tool inputs or copying their
 * text. The wire and cache need not preserve object key order. */
export function sameWireValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  const pending = [a, b];
  while (pending.length) {
    const right = pending.pop(), left = pending.pop();
    if (!left || !right || typeof left !== "object" || typeof right !== "object"
      || Array.isArray(left) !== Array.isArray(right)) return false;
    const keys = Object.keys(left);
    if (keys.length !== Object.keys(right).length) return false;
    for (const k of keys) {
      if (!Object.hasOwn(right, k)) return false;
      const x = (left as Record<string, unknown>)[k], y = (right as Record<string, unknown>)[k];
      if (x !== y) pending.push(x, y);
    }
  }
  return true;
}

export function isVisibleBlock(b: Block): boolean {
  if (b.type === "text" || b.type === "thinking") return b.text.trim().length > 0;
  return true;
}

export function hasVisibleBlocks(blocks: readonly Block[]): boolean {
  return blocks.some(isVisibleBlock);
}

function sameCall(a: ToolCallBlock, b: ToolCallBlock): boolean {
  return a.toolCallId === b.toolCallId && a.toolName === b.toolName
    && (!!a.elided || !!b.elided || sameWireValue(a.input, b.input));
}

function sameResult(a: ToolResultBlock, b: ToolResultBlock): boolean {
  return a.toolCallId === b.toolCallId && a.isError === b.isError
    && (!a.toolName || !b.toolName || a.toolName === b.toolName)
    && (a.outputRef === undefined || b.outputRef === undefined || a.outputRef === b.outputRef);
}

/**
 * Whether `snapshot` is a strict extension of `local`: every local block maps
 * in order onto a snapshot block (text by prefix, tools by id) and the snapshot
 * has more blocks or longer text.
 */
export function isStrictExtension(local: readonly Block[], snapshot: readonly Block[]): boolean {
  if (snapshot.length < local.length) return false;
  let longer = snapshot.length > local.length;
  for (let i = 0; i < local.length; i++) {
    const l = local[i]!;
    const s = snapshot[i]!;
    if (l.type !== s.type) return false;
    if (l.type === "text" || l.type === "thinking") {
      const st = (s as typeof l).text;
      if (!st.startsWith(l.text)) return false;
      if (st.length > l.text.length) longer = true;
    } else if (l.type === "tool_call") {
      if (!sameCall(l, s as typeof l)) return false;
    } else if (l.type === "tool_result") {
      const so = (s as typeof l).output;
      if (!sameResult(l, s as typeof l)) return false;
      if (!(so.startsWith(l.output) || l.output.startsWith(so))) return false;
      if (so.length > l.output.length) longer = true;
    }
  }
  return longer;
}

/** Snapshot blocks, keeping longer local tool outputs (compact snapshots carry output ""). */
export function mergeSnapshot(local: readonly Block[], snapshot: Block[]): Block[] {
  if (!local.length) return snapshot;
  // A retry can replace a call at the same offset, reusing the provider id.
  const replaced = new Set<string>();
  return snapshot.map((s, i) => {
    const l = local[i];
    if (s.type === "tool_call") {
      if (l?.type !== "tool_call" || !sameCall(l, s)) replaced.add(s.toolCallId);
      else replaced.delete(s.toolCallId);
    } else if (s.type === "tool_result" && l?.type === "tool_result" && !replaced.has(s.toolCallId)
      && sameResult(l, s) && l.output.length > s.output.length && l.output.startsWith(s.output)) {
      return { ...s, output: l.output };
    }
    return s;
  });
}

/**
 * Remove blocks already shown as early-committed segments from a canonical
 * turn tail. Any mismatch returns the full canonical tail (never lose text).
 */
export function subtractCommitted(canonical: Block[], committed: readonly Block[]): Block[] {
  if (!committed.length) return canonical;
  const out = canonical.slice();
  for (const c of committed) {
    const b = out[0];
    if (!b || b.type !== c.type) return canonical;
    if (b.type === "text" || b.type === "thinking") {
      const ct = (c as typeof b).text;
      if (!b.text.startsWith(ct)) return canonical;
      const rest = b.text.slice(ct.length);
      if (rest) out[0] = { ...b, text: rest };
      else out.shift();
    } else if (b.type === "tool_call" || b.type === "tool_result") {
      if (b.toolCallId !== (c as typeof b).toolCallId) return canonical;
      out.shift();
    }
  }
  return out;
}
