/**
 * Per-conversation transcript stores (signals around the pure reducer) plus
 * the bounded on-device cache of recently opened transcripts.
 */
import { dlog } from "../util/debug";
import { batch, computed, signal, type ReadonlySignal } from "@preact/signals";
import { historyBase, type HistoryBase } from "../daemon/history-cache";
import type { ChatPreviewEvent, DisplayEntry, Event, ToolResultBlock, ToolOutputsLoadedEvent } from "../daemon/types";
import { emptyTranscript, entriesToMsgs, type Msg, type TranscriptState } from "./transcript/model";
import { matchToolOutputs } from "../daemon/protocol/messages";
import { groupResults, historyResults } from "./transcript/tools";
import { reduceTranscript, type TranscriptInput } from "./transcript/reducer";
import { elidedRefs, refKey } from "./transcript/elided";
import { keySegment, type Persist } from "./persist";

export interface CachedTranscript {
  v: 1;
  savedAt: number;
  state: TranscriptState;
}

const CACHE_VERSION = 1;
const CACHE_MAX_MESSAGES = 60;
const CACHE_MAX_BYTES = 900_000;
const CACHE_MAX_CONVERSATIONS = 8;
const CACHE_MAX_AGE_MS = 7 * 24 * 3600_000;
const MEMORY_MAX = 10;

/** JSON string lengths count UTF-16 units. Only encode non-ASCII rows
 * that could still fit, avoiding an extra copy of large base64 photos. */
function remainingAfterRow(row: Msg, remaining: number): number {
  const text = JSON.stringify(row);
  if (text.length > remaining) return -1;
  const bytes = /[^\x00-\x7f]/.test(text) ? new TextEncoder().encode(text).byteLength : text.length;
  return remaining - bytes - 1;
}

/** Cache hydration has messages, not the original wire entries. Only exact
 * SHA-256 matches are reused, so different field order or unfolded work is safe. */
function cachedEntries(messages: Msg[]): DisplayEntry[] {
  return messages.map((m): DisplayEntry => {
    switch (m.kind) {
      case "assistant": return { type: "ai", blocks: m.blocks, metadata: m.metadata };
      case "user": return { type: "user", text: m.text, images: m.images, metadata: m.metadata ?? undefined,
        contextCheckpoint: m.contextCheckpoint, unwindFingerprint: m.unwindFingerprint };
      case "instructions": return { type: "system_instructions", text: m.text };
      case "system": return { type: "system", text: m.text, color: m.color, metadata: m.metadata };
    }
  });
}

export class TranscriptStore {
  readonly preview = signal<TranscriptState | null>(null);
  historyBase: HistoryBase | null = null;
  private baseRevision = 0;

  /** Local changes to the target of an immediate /trim, /compact or
   * /replay. Paging, revealing folded work and local notices don't count. */
  turnRevision = 0;

  /** A server preview is only for painting. No history cursor, cache or send state. */
  showPreview(e: ChatPreviewEvent): void {
    const s = this.current;
    if (this.loadReqId !== e.reqId || !this.loading.peek() || s.loaded || s.messages.length || s.pending || s.tail.length) return;
    const { instructions, msgs } = entriesToMsgs(e.entries, 0);
    this.preview.value = {
      ...s, messages: instructions ? [instructions, ...msgs] : msgs,
      window: { ...s.window, hasOlder: e.hasOlderHistory },
      cachedRun: e.pendingMetadata ? { key: "live:preview", startedAt: e.pendingMetadata.startedAt, model: e.pendingMetadata.model } : null,
    };
  }

  /** A pending snapshot write can outlive LRU eviction. It needs no delta base. */
  releaseBase(): void {
    this.baseRevision++;
    this.historyBase = null;
  }

  private prepareBase(entries: DisplayEntry[]): void {
    const revision = ++this.baseRevision;
    setTimeout(() => {
      if (revision !== this.baseRevision) return;
      void historyBase(this.convId, entries).then((base) => {
        if (revision === this.baseRevision) this.historyBase = base;
      }).catch(() => {}); // Optional optimization. Keep the last verified base.
    }, 0);
  }

  readonly state = signal<TranscriptState>();
  /** Cache by immutable block, not the provider id shared by different turns. */
  readonly toolOutputs = signal<ReadonlyMap<ToolResultBlock, string>>(new Map());
  toolOutputRevision = 0;
  private lastHistoryRev?: string;
  readonly toolOutputErrors = signal<ReadonlyMap<ToolResultBlock, string>>(new Map());
  readonly toolOutputsLoading = signal<ReadonlySet<string>>(new Set());
  readonly loading = signal(false);
  readonly loadError = signal<string | null>(null);
  readonly loadingOlder = signal(false);
  readonly olderError = signal<string | null>(null);
  /** reqId of the load whose answer we accept (stale answers are ignored). */
  loadReqId: string | null = null;
  historyReqId: string | null = null;
  /** Elided blocks (refKey) the daemon no longer has: never asked for again (state/elided-loader.ts). */
  readonly elidedUnavailable = new Set<string>();
  /** load_display_blocks requests in flight, by the refKey of each block they ask for. */
  readonly elidedInflight = new Map<string, Promise<boolean>>();
  /** Show all work waits for the work folded pages left out (TUI: unfoldAfterElidedLoad); the view stays folded meanwhile. */
  readonly unfolding = signal(false);

  readonly messages: ReadonlySignal<Msg[]>;
  readonly pending: ReadonlySignal<TranscriptState["pending"]>;
  readonly streaming: ReadonlySignal<boolean>;

  constructor(readonly convId: string) {
    this.state.value = emptyTranscript(convId);
    this.messages = computed(() => this.state.value!.messages);
    this.pending = computed(() => this.state.value!.pending);
    this.streaming = computed(() => this.state.value!.pending !== null);
  }

  get current(): TranscriptState {
    return this.state.value!;
  }

  dispatch(input: TranscriptInput): void {
    const before = this.current;
    const next = reduceTranscript(before, input);
    if (next === before) return;
    // Compact rows carry output "" both before and after /trim toolresults.
    // A full reload can be the first news of a rewrite while disconnected.
    if (input.type === "conversation_unwound" || input.type === "reset"
      || (next.toolOutputsIncluded && !before.toolOutputsIncluded)
      || (input.type === "history_updated" && input.resetHistoryWindow)
      || (input.type === "conversation_loaded" && (!input.historyRev || input.historyRev !== this.lastHistoryRev))) {
      this.lastHistoryRev = input.type === "conversation_loaded" ? input.historyRev : undefined;
      this.toolOutputRevision++;
      if (this.toolOutputs.peek().size) this.toolOutputs.value = new Map();
      if (this.toolOutputErrors.peek().size) this.toolOutputErrors.value = new Map();
      if (this.toolOutputsLoading.peek().size) this.toolOutputsLoading.value = new Set();
    } else if (input.type === "history_updated" || input.type === "conversation_loaded") {
      for (const field of [this.toolOutputs, this.toolOutputErrors]) {
        const previous = field.peek();
        if (!previous.size) continue;
        const retained = new Map<ToolResultBlock, string>();
        for (const block of historyResults(next.messages)) {
          const value = previous.get(block);
          if (value !== undefined) retained.set(block, value);
        }
        if (retained.size !== previous.size) field.value = retained;
      }
    }
    const edited = next.messages !== before.messages && input.type !== "conversation_history_loaded"
      && input.type !== "display_blocks_loaded" && input.type !== "local_notice"
      && (before.messages.length !== next.messages.length || before.messages.some((row, i) => row !== next.messages[i]));
    // A trim or rewind can change just the part above the loaded page.
    if (edited || input.type === "streaming_started" || input.type === "conversation_unwound" || input.type === "reset"
      || (input.type === "history_updated" && input.resetHistoryWindow)) this.turnRevision++;
    if ((this.elidedInflight.size || this.elidedUnavailable.size) &&
      (input.type === "conversation_loaded" || input.type === "history_updated" || input.type === "conversation_unwound" || input.type === "reset")) {
      // A rewind can put a different turn at the same entry and block.
      // Reused rows keep their reference objects across a normal refresh.
      const retained = new Set(elidedRefs(next.messages));
      for (const ref of elidedRefs(before.messages)) {
        if (retained.has(ref)) continue;
        this.elidedUnavailable.delete(refKey(ref));
        this.elidedInflight.delete(refKey(ref));
      }
    }
    if (input.type === "conversation_loaded") this.olderError.value = null;
    this.preview.value = null;
    this.state.value = next;
    if (input.type === "conversation_loaded" || input.type === "history_updated") this.prepareBase(input.entries);
    if (input.type === "hydrate_cache") this.prepareBase(cachedEntries(next.messages));
  }

  missingToolResults(ids: readonly string[]) {
    const loading = this.toolOutputsLoading.peek();
    const groups = groupResults(this.current.messages, ids.filter(id => !loading.has(id)));
    const cache = this.toolOutputs.peek();
    for (const [id, blocks] of groups) {
      if (this.current.toolOutputsIncluded || blocks.every(b => b.output || cache.has(b))) groups.delete(id);
    }
    return groups;
  }

  applyToolOutputs(requested: ReadonlyMap<string, ToolResultBlock[]>, event?: ToolOutputsLoadedEvent): string[] {
    const retry: string[] = [];
    const now = groupResults(this.current.messages, requested.keys());
    const stable: ToolResultBlock[] = [];
    batch(() => {
      const outputs = new Map(this.toolOutputs.peek());
      const errors = new Map(this.toolOutputErrors.peek());
      const loading = new Set(this.toolOutputsLoading.peek());
      for (const [id, blocks] of requested) {
        loading.delete(id);
        for (const block of blocks) errors.delete(block);
        const current = now.get(id)!;
        if (current.length !== blocks.length || blocks.some((b, i) => current[i] !== b)) {
          // Paging or a history update replaced the requested occurrences.
          // The visible rows skipped prefetch while this id was in flight.
          if (current.length) retry.push(id);
          continue;
        }
        for (const block of blocks) stable.push(block);
      }
      if (event) matchToolOutputs(stable, event.outputs, (block, item) => {
        if (!block.output) outputs.set(block, item.output);
      });
      for (const block of stable) {
        if (!block.output && !outputs.has(block)) {
          errors.set(block, event ? "This result is no longer available." : "Tool result timed out. Tap to retry.");
        }
      }
      this.toolOutputs.value = outputs;
      this.toolOutputErrors.value = errors;
      this.toolOutputsLoading.value = loading;
    });
    return retry;
  }

  /** Bounded snapshot for the on-device cache: never a truncated response presented as complete. */
  toCache(): CachedTranscript | null {
    const s = this.current;
    if (!s.loaded) {
      dlog("[cache] not loaded", this.convId, s.fromCache, s.messages.length);
      return null;
    }
    // Walk only the suffix we can keep. Never repeatedly stringify an
    // oversized page, or drop the middle of a response to fit the budget.
    const body: Msg[] = [];
    let budget = CACHE_MAX_BYTES - 2;
    for (let i = s.messages.length - 1; i >= 0 && body.length < CACHE_MAX_MESSAGES; i--) {
      const m = s.messages[i]!;
      if (m.kind === "instructions" || (m.kind === "user" && m.optimistic)) continue;
      const left = remainingAfterRow(m, budget);
      if (left < 0) {
        if (!body.length) return null;
        break;
      }
      budget = left;
      body.push(m);
    }
    body.reverse();
    const instructions = s.messages[0]?.kind === "instructions" ? s.messages[0] : null;
    const messages = instructions && remainingAfterRow(instructions, budget) >= 0 ? [instructions, ...body] : body;
    const first = body.find((m) => m.idx !== undefined);
    const startIndex = first?.idx ?? s.window.startIndex;
    return {
      v: CACHE_VERSION,
      savedAt: Date.now(),
      state: {
        ...s,
        messages,
        pending: null,
        cachedRun: s.pending ? { key: s.pending.key, startedAt: s.pending.metadata.startedAt, model: s.pending.metadata.model } : null,
        tail: [],
        retry: null,
        compactionStartedAt: null,
        connectionWait: null,
        window: { ...s.window, startIndex, startBlockIndex: first?.kind === "assistant" ? first.blockStart ?? 0 : 0, hasOlder: s.window.hasOlder || startIndex > 0 },
      },
    };
  }
}

export class Transcripts {
  private readonly stores = new Map<string, TranscriptStore>();
  private recent: string[] = [];

  constructor(private readonly persist: Persist) {}

  peek(convId: string): TranscriptStore | undefined {
    return this.stores.get(convId);
  }

  get(convId: string): TranscriptStore {
    let s = this.stores.get(convId);
    if (!s) {
      s = new TranscriptStore(convId);
      this.stores.set(convId, s);
    }
    this.touch(convId);
    return s;
  }

  private touch(convId: string): void {
    this.recent = [convId, ...this.recent.filter((id) => id !== convId)];
    while (this.recent.length > MEMORY_MAX) {
      const evict = this.recent.pop()!;
      this.stores.get(evict)?.releaseBase();
      this.stores.delete(evict);
    }
  }

  /** A closed chat no longer receives message_complete. Check only the
   * bounded warm stores, even for a full reconnect sidebar. */
  reconcileDetached(open: string | null, summaries: ReadonlyMap<string, { streaming: boolean }>): void {
    for (const [id, store] of this.stores) {
      if (id !== open && summaries.get(id)?.streaming === false && store.streaming.peek()) {
        store.dispatch({ type: "detached_turn_ended" });
      }
    }
  }

  /** Route a conversation-scoped daemon event to its store, if we hold one. */
  route(e: Event & { convId?: string }): TranscriptStore | undefined {
    if (!e.convId) return undefined;
    const s = this.stores.get(e.convId);
    if (s) s.dispatch(e);
    return s;
  }

  // ── on-device cache ───────────────────────────────────────────────

  private cacheIndex: string[] = [];
  private warmGeneration = 0;
  private cacheGeneration = 0;
  private clearingCache = 0;
  private readonly cleared = new WeakSet<TranscriptState>();

  /** Stop old disk reads and keep pagehide from immediately recreating an
   * unchanged snapshot. Live chats stay open and resume caching on edits. */
  async clearCache(): Promise<void> {
    this.warmGeneration++;
    this.cacheGeneration++;
    this.cacheIndex = [];
    for (const store of this.stores.values()) this.cleared.add(store.current);
    this.clearingCache++;
    try {
      await this.persist.clearTranscriptCache();
    } finally {
      this.clearingCache--;
    }
  }

  /** Memory warning: stop speculative reads without touching durable snapshots.
   * Keep local echoes until their sends have been reconciled. */
  releaseWarm(open: string | null): void {
    this.warmGeneration++;
    for (const [id, store] of this.stores) {
      if (id === open || store.current.messages.some((m) => m.kind === "user" && m.optimistic)) continue;
      store.releaseBase();
      this.stores.delete(id);
    }
    this.recent = this.recent.filter((id) => this.stores.has(id));
  }

  /** One native read per idle slice. Do not transfer and parse up to eight
   * transcripts in one frame, or overwrite a newer index from storage. */
  warmRecent(): () => void {
    const ids = this.cacheIndex.slice();
    const generation = ++this.warmGeneration;
    const next = () => {
      if (generation !== this.warmGeneration || !ids.length || this.stores.size >= MEMORY_MAX) return;
      const id = ids.shift()!;
      if (this.stores.has(id) || !this.cacheIndex.includes(id)) schedule();
      else void this.hydrateFromCache([id], true).then(schedule);
    };
    const schedule = () => {
      if (generation !== this.warmGeneration || !ids.length) return;
      if (typeof requestIdleCallback === "function") requestIdleCallback(next);
      else setTimeout(next, 80);
    };
    schedule();
    return () => { if (generation === this.warmGeneration) this.warmGeneration++; };
  }

  /** The index as read with the rest of the boot keys (saves a storage round trip). */
  setCacheIndex(idx: unknown): string[] {
    this.cacheIndex = Array.isArray(idx) ? idx.filter((x): x is string => typeof x === "string").slice(0, CACHE_MAX_CONVERSATIONS) : [];
    return this.cacheIndex;
  }

  /** Hydrate stores for cached transcripts (all at once: one getMany). */
  async hydrateFromCache(convIds: string[], warming = false): Promise<void> {
    if (this.clearingCache) return;
    const generation = this.warmGeneration;
    const cacheGeneration = this.cacheGeneration;
    const keys = convIds.map((id) => `cache/conv/${keySegment(id)}`);
    const before = convIds.map((id) => this.stores.get(id));
    const values = await this.persist.getManyJSON(keys);
    if (cacheGeneration !== this.cacheGeneration || (warming && generation !== this.warmGeneration)) return;
    convIds.forEach((id, i) => {
      const c = values[keys[i]!] as CachedTranscript | undefined;
      if (!c || c.v !== CACHE_VERSION || Date.now() - c.savedAt > CACHE_MAX_AGE_MS || c.state?.convId !== id) return;
      const existing = this.stores.get(id);
      if (existing !== before[i] || (warming && !this.cacheIndex.includes(id))) return;
      if (existing && (existing.current.loaded || existing.current.messages.length || existing.current.pending || existing.current.tail.length || existing.preview.peek())) return;
      if (!existing && this.stores.size >= MEMORY_MAX) return;
      const store = existing ?? new TranscriptStore(id);
      if (!this.stores.has(id)) {
        this.stores.set(id, store);
        this.recent.push(id);
      }
      store.dispatch({ type: "hydrate_cache", state: c.state });
    });
  }

  saveSoon(convId: string): void {
    const store = this.stores.get(convId);
    // While syncing, toCache() returns null, which would erase the last
    // good snapshot on a background flush and displace another recent chat.
    if (!store?.current.loaded || this.cleared.has(store.current)) return;
    this.persist.schedule(`cache/conv/${keySegment(convId)}`, 1200, () => store.toCache());
    if (this.cacheIndex[0] !== convId) {
      const evicted = [convId, ...this.cacheIndex.filter((id) => id !== convId)];
      this.cacheIndex = evicted.slice(0, CACHE_MAX_CONVERSATIONS);
      for (const gone of evicted.slice(CACHE_MAX_CONVERSATIONS)) void this.persist.remove(`cache/conv/${keySegment(gone)}`);
      this.persist.schedule("cache/convIndex", 1200, () => this.cacheIndex);
    }
  }

  forget(convId: string): void {
    this.stores.delete(convId);
    this.recent = this.recent.filter((id) => id !== convId);
    this.cacheIndex = this.cacheIndex.filter((id) => id !== convId);
    void this.persist.remove(`cache/conv/${keySegment(convId)}`);
    this.persist.schedule("cache/convIndex", 1200, () => this.cacheIndex);
  }
}
