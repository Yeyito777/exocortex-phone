/**
 * Per-conversation transcript stores (signals around the pure reducer) plus
 * the bounded on-device cache of recently opened transcripts.
 */
import { dlog } from "../util/debug";
import { batch, computed, signal, type ReadonlySignal } from "@preact/signals";
import type { Event, ToolOutputsLoadedEvent } from "../daemon/types";
import { emptyTranscript, type Msg, type TranscriptState } from "./transcript/model";
import { reduceTranscript, type TranscriptInput } from "./transcript/reducer";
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

export class TranscriptStore {
  readonly state = signal<TranscriptState>();
  /** Lazily loaded tool outputs (compact history carries output ""). */
  readonly toolOutputs = signal<ReadonlyMap<string, string>>(new Map());
  readonly toolOutputErrors = signal<ReadonlyMap<string, string>>(new Map());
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
    const next = reduceTranscript(this.state.value!, input);
    if (next !== this.state.value) this.state.value = next;
  }

  applyToolOutputs(e: ToolOutputsLoadedEvent, requested: readonly string[]): void {
    batch(() => {
      const outputs = new Map(this.toolOutputs.value);
      for (const o of e.outputs) outputs.set(o.toolCallId, o.output);
      this.toolOutputs.value = outputs;
      const errors = new Map(this.toolOutputErrors.value);
      for (const id of requested) {
        if (!outputs.has(id)) errors.set(id, "This result is no longer available.");
        else errors.delete(id);
      }
      this.toolOutputErrors.value = errors;
      const loading = new Set(this.toolOutputsLoading.value);
      for (const id of requested) loading.delete(id);
      this.toolOutputsLoading.value = loading;
    });
  }

  /** Bounded snapshot for the on-device cache: never a truncated response presented as complete. */
  toCache(): CachedTranscript | null {
    const s = this.current;
    if (!s.loaded) {
      dlog("[cache] not loaded", this.convId, s.fromCache, s.messages.length);
      return null;
    }
    let messages = s.messages.filter((m) => !(m.kind === "user" && m.optimistic));
    const instructions = messages.find((m) => m.kind === "instructions");
    let body = messages.filter((m) => m.kind !== "instructions").slice(-CACHE_MAX_MESSAGES);
    let json = JSON.stringify(body);
    while (json.length > CACHE_MAX_BYTES && body.length > 1) {
      body = body.slice(Math.ceil(body.length / 4));
      json = JSON.stringify(body);
    }
    if (json.length > CACHE_MAX_BYTES) return null;
    messages = instructions ? [instructions, ...body] : body;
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
      this.stores.delete(evict);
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

  async loadCacheIndex(): Promise<string[]> {
    return this.setCacheIndex(await this.persist.getJSON<string[]>("cache/convIndex"));
  }

  /** The index as read with the rest of the boot keys (saves a storage round trip). */
  setCacheIndex(idx: unknown): string[] {
    this.cacheIndex = Array.isArray(idx) ? idx.filter((x): x is string => typeof x === "string").slice(0, CACHE_MAX_CONVERSATIONS) : [];
    return this.cacheIndex;
  }

  /** Hydrate stores for cached transcripts (all at once: one getMany). */
  async hydrateFromCache(convIds: string[]): Promise<void> {
    const keys = convIds.map((id) => `cache/conv/${keySegment(id)}`);
    const values = await this.persist.getManyJSON(keys);
    convIds.forEach((id, i) => {
      const c = values[keys[i]!] as CachedTranscript | undefined;
      if (!c || c.v !== CACHE_VERSION || Date.now() - c.savedAt > CACHE_MAX_AGE_MS || c.state?.convId !== id) return;
      const store = this.stores.get(id) ?? new TranscriptStore(id);
      if (!this.stores.has(id)) {
        this.stores.set(id, store);
        this.recent.push(id);
      }
      store.dispatch({ type: "hydrate_cache", state: c.state });
    });
  }

  saveSoon(convId: string): void {
    const store = this.stores.get(convId);
    if (!store) return;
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
