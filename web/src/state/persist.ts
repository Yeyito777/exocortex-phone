/**
 * Durable state through the bridge's native storage (`storage.*`), never
 * localStorage: it survives bundle swaps and WebKit data eviction.
 *
 * Keys (all JSON strings):
 *   settings              Settings
 *   ui                    UiSnapshot (page, open chat, scroll anchors, expanded folders)
 *   drafts/<id>           Draft (per conversation; `draft.<folderId|root>` for unsent new chats)
 *   draftcfg/<id>         DraftConfig: sparse model/effort/speed overrides of a draft (same ids; schemaVersion 2)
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
import type { Bridge } from "../bridge/types";

export const KEY_SEGMENT = /[^A-Za-z0-9._-]/g;
/** Make an arbitrary id safe as one storage key segment. */
export function keySegment(id: string): string {
  return id.replace(KEY_SEGMENT, "_") || "_";
}

type ReadTiming = (t: { storageMs: number; parseMs: number; kb: Record<string, number> }) => void;

export class Persist {
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  private pendingValues = new Map<string, () => string | null>();

  constructor(private readonly bridge: Bridge) {}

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
    return this.readManyJSON(keys, timing).catch(() => ({}));
  }

  /** For user work, a failed read must not look like an empty store. */
  async readProtected(prefix: string): Promise<Record<string, unknown>> {
    const { keys } = await this.bridge.call("storage.list", { prefix });
    return this.readManyJSON(keys);
  }

  private async readManyJSON(keys: string[], timing?: ReadTiming): Promise<Record<string, unknown>> {
    if (!keys.length) return {};
    const t0 = performance.now();
    const raw = await this.bridge.call("storage.getMany", { keys });
    const t1 = performance.now();
    const out: Record<string, unknown> = {};
    const kb: Record<string, number> = {};
    for (const [k, v] of Object.entries(raw)) {
      if (v == null) continue;
      kb[k] = Math.round(v.length / 1024);
      try { out[k] = JSON.parse(v); } catch { /* corrupt entry */ }
    }
    timing?.({ storageMs: Math.round(t1 - t0), parseMs: Math.round(performance.now() - t1), kb });
    return out;
  }

  setJSON(key: string, value: unknown): Promise<void> {
    this.cancel(key);
    return this.bridge.call("storage.set", { key, value: JSON.stringify(value) }).then(() => {}, () => {});
  }

  remove(key: string): Promise<void> {
    this.cancel(key);
    return this.bridge.call("storage.remove", { key }).then(() => {}, () => {});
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

  private cancel(key: string): void {
    const t = this.timers.get(key);
    if (t) clearTimeout(t);
    this.timers.delete(key);
    this.pendingValues.delete(key);
  }

  private async flushKey(key: string): Promise<void> {
    const produce = this.pendingValues.get(key);
    this.timers.delete(key);
    this.pendingValues.delete(key);
    if (!produce) return;
    let value: string | null;
    try { value = produce(); } catch { return; }
    try {
      if (value === null) await this.bridge.call("storage.remove", { key });
      else await this.bridge.call("storage.set", { key, value });
    } catch {
      // storage failures are non-fatal; the next change retries
    }
  }

  /** Write every scheduled value now (before reload / backgrounding). */
  async flush(): Promise<void> {
    const entries: Record<string, string> = {};
    const removals: string[] = [];
    for (const [key, produce] of this.pendingValues) {
      const t = this.timers.get(key);
      if (t) clearTimeout(t);
      try {
        const v = produce();
        if (v === null) removals.push(key);
        else entries[key] = v;
      } catch { /* skip */ }
    }
    this.timers.clear();
    this.pendingValues.clear();
    const jobs: Promise<unknown>[] = [];
    if (Object.keys(entries).length) jobs.push(this.bridge.call("storage.setMany", { entries }).catch(() => {}));
    for (const key of removals) jobs.push(this.bridge.call("storage.remove", { key }).catch(() => {}));
    await Promise.all(jobs);
  }
}
