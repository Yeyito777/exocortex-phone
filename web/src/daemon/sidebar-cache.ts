/**
 * Transport-only copy of the daemon's sidebar for `sidebar-digest-sync`
 * (Exocortex tui/src/sidebar-cache.ts, shared/src/sidebar-digest.ts).
 *
 * The full conversation list is several MB (thousands of conversations) and
 * used to be resent on every connect, holding the phone's link for seconds.
 * This keeps the last list as the daemon's exact serialized rows, follows the
 * sidebar events to stay close to the daemon's copy, persists it, and sends a
 * digest with the next connection's capabilities. The daemon answers with only
 * the rows of buckets whose hash differs; the list is rebuilt here before any
 * other code sees it. Buckets are reused only when their exact content hash
 * matches, so drift in this copy costs bytes, never correctness.
 */
import type { Event } from "./types";

export const SIDEBAR_DIGEST_BUCKETS = 256;

export interface SidebarDigest {
  buckets: string[];
  folders: string;
}

/** FNV-1a over UTF-16 code units (the daemon's bucket function). */
export function sidebarBucket(id: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) {
    hash ^= id.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0) % SIDEBAR_DIGEST_BUCKETS;
}

// ── SHA-256 (WebCrypto when the page has it, else this) ─────────────

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

export function sha256Hex(bytes: Uint8Array): string {
  const h = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  const len = bytes.length;
  const total = ((len + 9 + 63) >> 6) << 6;
  const buf = new Uint8Array(total);
  buf.set(bytes);
  buf[len] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(total - 8, Math.floor(len / 0x20000000));
  view.setUint32(total - 4, (len << 3) >>> 0);
  const w = new Uint32Array(64);
  for (let off = 0; off < total; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4);
    for (let i = 16; i < 64; i++) {
      const a = w[i - 15]!, b = w[i - 2]!;
      const s0 = ((a >>> 7) | (a << 25)) ^ ((a >>> 18) | (a << 14)) ^ (a >>> 3);
      const s1 = ((b >>> 17) | (b << 15)) ^ ((b >>> 19) | (b << 13)) ^ (b >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) | 0;
    }
    let a = h[0]!, b = h[1]!, c = h[2]!, d = h[3]!, e = h[4]!, f = h[5]!, g = h[6]!, hh = h[7]!;
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const t1 = (hh + S1 + ((e & f) ^ (~e & g)) + K[i]! + w[i]!) | 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const t2 = (S0 + ((a & b) ^ (a & c) ^ (b & c))) | 0;
      hh = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
    }
    h[0] = (h[0]! + a) | 0; h[1] = (h[1]! + b) | 0; h[2] = (h[2]! + c) | 0; h[3] = (h[3]! + d) | 0;
    h[4] = (h[4]! + e) | 0; h[5] = (h[5]! + f) | 0; h[6] = (h[6]! + g) | 0; h[7] = (h[7]! + hh) | 0;
  }
  let out = "";
  for (const x of h) out += (x >>> 0).toString(16).padStart(8, "0");
  return out;
}

const encoder = new TextEncoder();

export async function digestHex(text: string): Promise<string> {
  const bytes = encoder.encode(text);
  const subtle = typeof crypto !== "undefined" ? crypto.subtle : undefined;
  if (subtle) {
    try {
      const d = new Uint8Array(await subtle.digest("SHA-256", bytes));
      let hex = "";
      for (const x of d) hex += x.toString(16).padStart(2, "0");
      return hex;
    } catch { /* not a secure context: fall through */ }
  }
  return sha256Hex(bytes);
}

async function hashText(text: string): Promise<string> {
  return (await digestHex(text)).slice(0, 16);
}

/** Digest rows given as id → JSON.stringify(summary) (shared computeSidebarDigest). */
export async function computeSidebarDigest(rows: Iterable<[string, string]>, foldersJson: string): Promise<SidebarDigest> {
  const buckets: Array<Array<[string, string]>> = Array.from({ length: SIDEBAR_DIGEST_BUCKETS }, () => []);
  for (const row of rows) buckets[sidebarBucket(row[0])]!.push(row);
  const hashes = await Promise.all(buckets.map((bucket) => hashText(bucket
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([id, json]) => `${id}\n${json}`)
    .join("\n"))));
  return { buckets: hashes, folders: await hashText(foldersJson) };
}

interface Snapshot {
  rows: Map<string, string>;
  foldersJson: string;
}

/** Persisted form: scope line, folders line, then one row per line (JSON never holds a raw newline). */
export function encodeRows(scope: string, rows: Map<string, string>, foldersJson: string): string {
  return [scope, foldersJson, ...rows.values()].join("\n");
}

/** gzip + base64 when the page can (the list compresses ~8x; storage moves strings only). */
export async function packRows(text: string): Promise<string> {
  if (typeof CompressionStream === "undefined") return text;
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"));
  const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return `gz:${btoa(bin)}`;
}

export async function unpackRows(stored: string): Promise<string> {
  if (!stored.startsWith("gz:")) return stored;
  const bin = atob(stored.slice(3));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Response(stream).text();
}

export function decodeRows(text: string): { scope: string; rows: Map<string, string>; foldersJson: string } | null {
  const lines = text.split("\n");
  if (lines.length < 2) return null;
  const [scope, foldersJson, ...rest] = lines;
  const rows = new Map<string, string>();
  for (const json of rest) {
    const m = /^\{"id":"([^"\\]+)"/.exec(json);
    if (!m) return null; // the daemon's summaries start with their id
    rows.set(m[1]!, json);
  }
  return { scope: scope!, rows, foldersJson: foldersJson! };
}

export class SidebarCache {
  private rows = new Map<string, string>();
  private foldersJson: string | null = null;
  /** Which daemon the rows came from (SSH host + host key); a digest is never offered to another. */
  private scope: string | null = null;
  private pinned: Snapshot | null = null;
  /** Bumps on every change (the owner persists on its own schedule). */
  revision = 0;

  get size(): number {
    return this.rows.size;
  }

  private restoring: Event[] | null = null;

  /** Open-chat traffic can arrive while native storage is reading the list.
   * Replay only sidebar changes onto the stored base, never onto a live list. */
  async restore(read: Promise<string | null>): Promise<{ kb: number; rows: number } | null> {
    const changes: Event[] = [];
    this.restoring = changes;
    try {
      const packed = await read;
      if (!packed || this.foldersJson !== null) return null;
      const text = await unpackRows(packed).catch(() => null);
      const stored = text ? decodeRows(text) : null;
      // A live list has foldersJson even when it has no conversations.
      if (!stored || this.foldersJson !== null || (this.scope !== null && this.scope !== stored.scope)) return null;
      // A patch can expose a damaged stored row. Keep the live state and
      // bootstrap without a digest if replay cannot read that row.
      const base = new SidebarCache();
      base.scope = stored.scope;
      base.rows = stored.rows;
      base.foldersJson = stored.foldersJson;
      try {
        for (const change of changes) base.receive(change, stored.scope);
      } catch { return null; }
      this.scope = stored.scope;
      this.rows = base.rows;
      this.foldersJson = base.foldersJson;
      this.revision++;
      this.prewarm();
      return { kb: Math.round(packed.length / 1024), rows: this.rows.size };
    } finally {
      this.restoring = null;
    }
  }

  /** Serialized for storage, or null with nothing worth keeping. */
  encode(): string | null {
    if (!this.scope || this.foldersJson === null || !this.rows.size) return null;
    return encodeRows(this.scope, this.rows, this.foldersJson);
  }

  /** The held list parsed (a cached sidebar for when no live list is in yet). */
  parsed(): { conversations: unknown[]; folders: unknown[] } | null {
    if (this.foldersJson === null || !this.rows.size) return null;
    // decodeRows reads only the id prefix. An unreadable offline copy
    // should leave the smaller first-paint cache on screen.
    try {
      const folders = JSON.parse(this.foldersJson);
      if (!Array.isArray(folders) || folders.some(f => typeof f?.id !== "string")) return null;
      const conversations = JSON.parse(`[${[...this.rows.values()].join(",")}]`);
      return { conversations, folders };
    } catch { return null; }
  }

  private precomputed: { revision: number; snapshot: Snapshot; digest: Promise<SidebarDigest> } | null = null;

  /** Compute the digest ahead of the connection (it takes ~0.1 s without WebCrypto). */
  prewarm(): void {
    if (this.foldersJson === null || !this.rows.size) return;
    if (this.precomputed?.revision === this.revision) return;
    const snapshot = { rows: new Map(this.rows), foldersJson: this.foldersJson };
    this.precomputed = { revision: this.revision, snapshot, digest: computeSidebarDigest(snapshot.rows, snapshot.foldersJson) };
  }

  /** Digest to send with the next connection to `scope`, or null when nothing can be reused. */
  async beginSync(scope: string): Promise<SidebarDigest | null> {
    this.pinned = null;
    if (this.scope !== scope || this.foldersJson === null || this.rows.size === 0) return null;
    this.prewarm();
    const { snapshot, digest } = this.precomputed!;
    this.pinned = snapshot;
    return digest;
  }

  /** Forget a digest that was not sent. */
  cancelSync(): void {
    this.pinned = null;
  }

  /**
   * Observe an event from `scope`. Returns the event to deliver (a digest
   * answer rebuilt into a full list), or null when a digest answer cannot be
   * rebuilt and the caller must ask for the full list.
   */
  receive(event: Event, scope: string): Event | null {
    if (this.scope !== scope) {
      if (this.restoring) this.restoring.length = 0;
      this.rows = new Map();
      this.foldersJson = null;
      this.pinned = null;
      this.scope = scope;
    }
    if (this.restoring && this.foldersJson === null) {
      switch (event.type) {
        case "conversation_updated": case "conversation_restored": case "conversation_unwound":
          this.restoring.push({ type: "conversation_updated", summary: event.summary });
          break;
        case "conversation_deleted": case "conversation_marked": case "conversation_pinned":
        case "sidebar_items_reordered": case "sidebar_state_patched":
          this.restoring.push(event);
          break;
      }
    }
    switch (event.type) {
      case "conversations_list": {
        const base = this.pinned;
        this.pinned = null;
        this.revision++;
        if (!event.sidebarBuckets) {
          this.replace(event.conversations, event.folders ?? []);
          return event;
        }
        if (!base) return null;
        const changed = new Set(event.sidebarBuckets);
        const rows = new Map<string, string>();
        for (const [id, json] of base.rows) if (!changed.has(sidebarBucket(id))) rows.set(id, json);
        for (const conversation of event.conversations) rows.set(conversation.id, JSON.stringify(conversation));
        this.rows = rows;
        this.foldersJson = event.folders ? JSON.stringify(event.folders) : base.foldersJson;
        const { sidebarBuckets: _buckets, ...rest } = event;
        return { ...rest, conversations: JSON.parse(`[${[...rows.values()].join(",")}]`), folders: JSON.parse(this.foldersJson) };
      }
      case "conversation_moved":
        this.revision++;
        this.replace(event.conversations, event.folders ?? this.parsedFolders());
        return event;
      case "conversation_updated":
      case "conversation_restored":
      case "conversation_unwound":
        this.revision++;
        this.rows.set(event.summary.id, JSON.stringify(event.summary));
        return event;
      case "conversation_deleted":
        this.revision++;
        this.rows.delete(event.convId);
        return event;
      case "conversation_marked":
        this.patchRow(event.convId, { marked: event.marked });
        return event;
      case "conversation_pinned":
        this.patchRow(event.convId, { pinned: event.pinned });
        return event;
      case "sidebar_items_reordered": {
        this.revision++;
        const folderOrders = new Map<string, number>();
        for (const update of event.updates) {
          if (update.item.type === "conversation") this.patchRow(update.item.id, { sortOrder: update.sortOrder });
          else folderOrders.set(update.item.id, update.sortOrder);
        }
        if (folderOrders.size > 0) this.patchFolders((folders) => folders.map((folder) =>
          folderOrders.has(folder.id) ? { ...folder, sortOrder: folderOrders.get(folder.id) } : folder));
        return event;
      }
      case "sidebar_state_patched": {
        this.revision++;
        for (const conversation of event.conversations ?? []) this.rows.set(conversation.id, JSON.stringify(conversation));
        for (const id of event.removedConversationIds ?? []) this.rows.delete(id);
        if (event.folders?.length || event.removedFolderIds?.length) {
          const removed = new Set(event.removedFolderIds ?? []);
          const upserts = new Map((event.folders ?? []).map((folder) => [folder.id, folder]));
          this.patchFolders((folders) => {
            const next = folders.filter((folder) => !removed.has(folder.id)).map((folder) => upserts.get(folder.id) ?? folder);
            for (const [id, folder] of upserts) if (!folders.some((existing) => existing.id === id)) next.push(folder);
            return next;
          });
        }
        return event;
      }
      default:
        return event;
    }
  }

  private replace(conversations: Array<{ id: string }>, folders: unknown[]): void {
    this.rows = new Map(conversations.map((conversation) => [conversation.id, JSON.stringify(conversation)]));
    this.foldersJson = JSON.stringify(folders);
  }

  private patchRow(id: string, patch: Record<string, unknown>): void {
    const json = this.rows.get(id);
    if (json === undefined) return;
    this.revision++;
    this.rows.set(id, JSON.stringify({ ...JSON.parse(json), ...patch }));
  }

  private parsedFolders(): Array<{ id: string; [key: string]: unknown }> {
    return this.foldersJson === null ? [] : JSON.parse(this.foldersJson);
  }

  private patchFolders(update: (folders: Array<{ id: string; [key: string]: unknown }>) => unknown[]): void {
    if (this.foldersJson !== null) this.foldersJson = JSON.stringify(update(this.parsedFolders()));
  }
}
