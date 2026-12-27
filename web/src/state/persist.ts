/**
 * Durable state through the bridge's native storage (`storage.*`), never
 * localStorage: it survives bundle swaps and WebKit data eviction.
 *
 * Keys (all JSON strings):
 *   settings              Settings
 *   ui                    UiSnapshot (page, open chat, scroll anchors, expanded folders)
 *   drafts/<id>           Draft (per conversation; `draft.<folderId|root>` for unsent new chats)
 *   draftcfg/<id>         DraftConfig: sparse model/effort/speed overrides of a draft (same ids; schemaVersion 2)
 *   chat/heldSends/<id>  Chat submissions, recovery only after relaunch
 *   chat/failedSends      Refused sends and unconfirmed delivery receipts, without image bytes (F8)
 *   chat/failedImages/<id> Photos belonging to one such bubble, read after first paint
 *   cache/sidebar         { savedAt, conversations, folders }
 *   cache/conv/<convId>   CachedTranscript (recently opened, bounded)
 *   cache/daemon          { tools, styles, providers, defaults }
 *   attachments/<id>      { v, draftId, items } composer attachments per draft (state/attachments.ts)
 *   voice/<id>            SavedVoice: a draft's untranscribed recording segments (state/voice.ts)
 *   cache/usage           { v, providers: { [id]: { usage, receivedAt } } } (ops/stores.ts)
 *   cache/scratchpads     { v, entries: [hash, content][] } scratchpad contents by hash (state/scratchpad.ts)
 *   ui/scratchpad-open    { v, ids } conversations whose scratchpad card is open (state/scratchpad.ts)
 *   push/token            { token, environment, at } (ops/notify.ts; no relay yet, docs/PUSH.md)
 *   diag/log              LogEntry[] recent shell.log warn/error (ops/diagnostics.ts)
 *   diag/boots            BootRecord[] bundle boot history (ops/diagnostics.ts)
 */
import { signal } from "@preact/signals";
import type { Bridge } from "../bridge/types";
import type { DraftLoadState } from "./drafts";

export const KEY_SEGMENT = /[^A-Za-z0-9._-]/g;
/** Make an arbitrary id safe as one storage key segment. */
export function keySegment(id: string): string {
  return id.replace(KEY_SEGMENT, "_") || "_";
}

type ReadTiming = (t: { storageMs: number; parseMs: number; kb: Record<string, number> }) => void;

type Producer = () => string | null;
/** A refusal bubble may be the only copy of the text after he types again. */
export const FAILED_SENDS_KEY = "chat/failedSends";
export const FAILED_IMAGES_PREFIX = "chat/failedImages/";
export const HELD_SENDS_PREFIX = "chat/heldSends/";
const isDraft = (key: string) => key.startsWith(HELD_SENDS_PREFIX) || key === FAILED_SENDS_KEY || key.startsWith(FAILED_IMAGES_PREFIX)
  || /^(drafts|attachments|draftcfg|voice)\//.test(key);

/** A rejected list or batch read gives us no safe keys. Malformed JSON
 * identifies one file, so keep its edits in memory and retry only that file.
 * Rereading other files could resurrect a draft cleared since startup. */
export class ProtectedFiles {
  readonly state = signal<DraftLoadState>("loading");
  private damaged = new Set<string>();

  constructor(private readonly prefix: string) {}

  canSave(key: string): boolean {
    return this.state.peek() === "ok" || (this.damaged.size > 0 && !this.damaged.has(key));
  }

  async read(persist: Persist) {
    this.state.value = "loading";
    const damaged = new Set<string>();
    try {
      const values = await persist.readProtected(this.prefix, { damaged, retry: this.damaged });
      return {
        values,
        invalid: (key: string) => { damaged.add(key); },
        finish: () => {
          this.damaged = damaged;
          this.state.value = damaged.size ? "failed" : "ok";
        },
      };
    } catch {
      this.state.value = "failed";
      return null;
    }
  }
}

export class Persist {
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  private pendingValues = new Map<string, Producer>();
  private readonly draftWrites = new Map<Promise<void>, ReadonlyMap<string, Producer>>();
  private backgroundDrafts?: Set<string>;
  private readonly transfers = new Set<readonly string[]>();

  constructor(private readonly bridge: Bridge, private readonly isBackground: () => boolean = () => false) {}

  async getJSON<T>(key: string): Promise<T | null> {
    try {
      const raw = await this.bridge.call("storage.get", { key });
      return raw == null ? null : (JSON.parse(raw) as T);
    } catch {
      return null;
    }
  }

  /** `timing` gets how long the read and the parse took and how big each value was (startup timing). */
  async getManyJSON(keys: string[], timing?: ReadTiming): Promise<Record<string, unknown>> {
    try {
      return await this.readManyJSON(keys, timing);
    } catch {
      // An unreadable cache file rejects a whole native getMany. Optional
      // startup values can still load individually. Protected reads below
      // must never accept such a partial result.
      const out: Record<string, unknown> = {};
      await Promise.all(keys.map(async key => {
        const value = await this.getJSON<unknown>(key);
        if (value != null) out[key] = value;
      }));
      return out;
    }
  }

  /** For user work, a failed read must not look like an empty store. */
  async readProtected(prefix: string, files?: { damaged: Set<string>; retry: ReadonlySet<string> }): Promise<Record<string, unknown>> {
    const { keys } = await this.bridge.call("storage.list", { prefix });
    const selected = files?.retry.size ? keys.filter(key => files.retry.has(key)) : keys;
    return this.readManyJSON(selected, undefined, { damaged: files?.damaged });
  }

  private async readManyJSON(keys: string[], timing?: ReadTiming, listed?: { damaged?: Set<string> }): Promise<Record<string, unknown>> {
    if (!keys.length) return {};
    const t0 = performance.now();
    const raw = await this.bridge.call("storage.getMany", { keys });
    // Older shells also return nil when the file exists but iOS
    // couldn't read it. A listed key must be readable before any edits
    // can replace it. Optional startup and cache keys may simply be absent.
    if (listed && keys.some(key => raw[key] == null)) throw new Error("Saved entry could not be read.");
    const t1 = performance.now();
    const out: Record<string, unknown> = {};
    const kb: Record<string, number> = {};
    for (const [k, v] of Object.entries(raw)) {
      if (v == null) continue;
      kb[k] = Math.round(v.length / 1024);
      try { out[k] = JSON.parse(v); } catch {
        if (!listed) continue; // Optional caches can be omitted.
        if (!listed.damaged) throw Error("Saved entry could not be read.");
        listed.damaged.add(k);
      }
    }
    timing?.({ storageMs: Math.round(t1 - t0), parseMs: Math.round(performance.now() - t1), kb });
    return out;
  }

  setJSON(key: string, value: unknown): Promise<void> {
    return this.writeNow(key, JSON.stringify(value));
  }

  remove(key: string): Promise<void> {
    return this.writeNow(key, null);
  }

  private writeNow(key: string, value: string | null): Promise<void> {
    this.cancel(key);
    // Voice and refused sends are written immediately, but a locked phone
    // must retain them for the next flush just like a debounced draft.
    this.pendingValues.set(key, () => value);
    return this.flushKey(key);
  }

  list(prefix: string): Promise<string[]> {
    return this.bridge.call("storage.list", { prefix }).then((r) => r.keys, () => []);
  }

  /**
   * Debounced write. `produce` runs when the timer fires (so the latest state is
   * written); returning null removes the key.
   */
  schedule(key: string, delayMs: number, produce: () => unknown): void {
    this.scheduleText(key, delayMs, () => {
      const v = produce();
      return v == null ? null : JSON.stringify(v);
    });
  }

  /** Like schedule, for a value that is already the stored text (no JSON encoding). */
  scheduleText(key: string, delayMs: number, produce: () => string | null): void {
    const existing = this.timers.get(key);
    if (existing) clearTimeout(existing);
    this.pendingValues.set(key, produce);
    if (isDraft(key) && this.isBackground()) {
      // A late refusal, pullback or picker can arrive after the background
      // flush. Dispatch its text, files and options together before timers
      // suspend. Keep the usual ordering behind any in-flight write.
      this.timers.delete(key);
      if (!this.backgroundDrafts) {
        const keys = this.backgroundDrafts = new Set<string>();
        queueMicrotask(() => {
          this.backgroundDrafts = undefined;
          void this.flush(undefined, keys);
        });
      }
      this.backgroundDrafts.add(key);
      return;
    }
    this.timers.set(key, setTimeout(() => void this.flushKey(key), delayMs));
  }

  isScheduled(key: string): boolean {
    return this.pendingValues.has(key);
  }

  async setText(key: string, value: string): Promise<void> {
    await this.bridge.call("storage.set", { key, value });
  }

  /** A stored value as text, or null. */
  async getText(key: string): Promise<string | null> {
    try {
      const raw = await this.bridge.call("storage.getMany", { keys: [key] });
      return raw[key] ?? null;
    } catch {
      return null;
    }
  }

  /** Retire pending cache timers before dispatching both removals on the
   * native storage queue. Unlike routine eviction, Settings needs the result. */
  async clearTranscriptCache(): Promise<void> {
    for (const key of this.pendingValues.keys()) {
      if (key === "cache/convIndex" || key.startsWith("cache/conv/")) this.cancel(key);
    }
    await Promise.all([
      this.bridge.call("storage.removePrefix", { prefix: "cache/conv/" }),
      this.bridge.call("storage.remove", { key: "cache/convIndex" }),
    ]);
    // Older shells swallowed unlink failures. Check the narrow prefix before
    // confirming a clear, without transferring any transcript contents.
    const { keys } = await this.bridge.call("storage.list", { prefix: "cache/conv" });
    if (keys.some(key => key === "cache/convIndex" || key.startsWith("cache/conv/"))) {
      throw Error("Cached chats remain on this phone.");
    }
  }

  private cancel(key: string): void {
    const t = this.timers.get(key);
    if (t) clearTimeout(t);
    this.timers.delete(key);
    this.pendingValues.delete(key);
  }

  /** Includes edits made while a previous flush was waiting on storage. */
  get hasPendingDrafts(): boolean {
    for (const key of this.pendingValues.keys()) if (isDraft(key)) return true;
    return this.draftWrites.size > 0;
  }

  /** Retain draft producers until their own write succeeds. A replacement
   * producer means the user has edited again and needs another flush. */
  private confirm(write: Promise<unknown>, drafts: Map<string, Producer>): Promise<void> {
    if (!drafts.size) return write.then(() => {}, () => {});
    const done = write.then(() => {
      for (const [key, produce] of drafts) {
        if (this.pendingValues.get(key) === produce) this.pendingValues.delete(key);
      }
    }, () => { /* retry the current draft at the next flush */ })
      .finally(() => this.draftWrites.delete(done));
    this.draftWrites.set(done, drafts);
    return done;
  }

  /** Include draft releases and retirements triggered by a completed flush. */
  async settleDraftWrites(): Promise<void> {
    while (this.draftWrites.size) await Promise.all(this.draftWrites.keys());
  }

  /** Do not let even pagehide erase the only on-disk copy during a
   * transfer out of the composer. Keep the latest edits scheduled. */
  deferDrafts(keys: readonly string[]): () => void {
    this.transfers.add(keys);
    return () => {
      if (this.transfers.delete(keys)) void this.flushDrafts(keys);
    };
  }

  private deferred(key: string): boolean {
    for (const keys of this.transfers) if (keys.includes(key)) return true;
    return false;
  }

  /** Flush one protected draft or attachment key and report whether it is saved. */
  async flushDraft(key: string): Promise<boolean> {
    const timer = this.timers.get(key);
    if (timer) clearTimeout(timer);
    await this.flushKey(key);
    return !this.pendingValues.has(key);
  }

  private async flushKey(key: string): Promise<void> {
    const produce = this.pendingValues.get(key);
    if (!produce) return;
    if (isDraft(key)) {
      // An independent, uniquely keyed Chat copy cannot overwrite an unrelated
      // draft. Preserve ordering for previous writes to that exact file.
      const independent = key.startsWith(HELD_SENDS_PREFIX);
      while (this.draftWrites.size) {
        const writes = [...this.draftWrites].flatMap(([write, drafts]) => !independent || drafts.has(key) ? [write] : []);
        if (!writes.length) break;
        await Promise.all(writes);
      }
      if (this.pendingValues.get(key) !== produce || this.deferred(key)) return;
    }
    this.timers.delete(key);
    const drafts = new Map<string, Producer>();
    if (isDraft(key)) drafts.set(key, produce);
    else this.pendingValues.delete(key);
    let value: string | null;
    try { value = produce(); } catch { return; }
    await this.confirm(value === null ? this.bridge.call("storage.remove", { key })
      : this.bridge.call("storage.set", { key, value }), drafts);
  }

  /** Flush a protected edit and its files in order with earlier saves. */
  async flushDrafts(keys: readonly string[]): Promise<boolean> {
    await this.flush(undefined, new Set(keys));
    return keys.every(key => !this.pendingValues.has(key));
  }

  /** Write scheduled values now (before reload / backgrounding). */
  async flush(mode?: "pagehide", only?: ReadonlySet<string>): Promise<void> {
    // Normally order background writes. A dying document may never run a
    // continuation, so pagehide must dispatch the newest values synchronously.
    if (mode !== "pagehide") {
      while (this.draftWrites.size) await Promise.all(this.draftWrites.keys());
    }
    const entries: Record<string, string> = {};
    const drafts = new Map<string, Producer>();
    const jobs: Promise<void>[] = [];
    for (const [key, produce] of this.pendingValues) {
      if ((only && !only.has(key)) || this.deferred(key)) continue;
      const t = this.timers.get(key);
      if (t) clearTimeout(t);
      this.timers.delete(key);
      const protectedDraft = isDraft(key);
      if (!protectedDraft) this.pendingValues.delete(key);
      try {
        const v = produce();
        if (v === null) {
          const removed = protectedDraft ? new Map([[key, produce]]) : new Map();
          jobs.push(this.confirm(this.bridge.call("storage.remove", { key }), removed));
        } else {
          entries[key] = v;
          if (protectedDraft) drafts.set(key, produce);
        }
      } catch { /* retain failed draft producers */ }
    }
    if (Object.keys(entries).length) jobs.push(this.confirm(this.bridge.call("storage.setMany", { entries }), drafts));
    await Promise.all(jobs);
  }
}
