/** PAR-418: sidebar-digest-sync (daemon/sidebar-cache.ts), checked against the daemon's own algorithm. */
import { createHash } from "node:crypto";
import { expect, test } from "bun:test";
import type { ConversationSummary, Event } from "../src/daemon/types";
import { computeSidebarDigest, decodeRows, encodeRows, packRows, SIDEBAR_DIGEST_BUCKETS, SidebarCache, sha256Hex, sidebarBucket, unpackRows } from "../src/daemon/sidebar-cache";

/** Exocortex shared/src/sidebar-digest.ts, verbatim logic (node:crypto). */
function daemonDigest(rows: Map<string, string>, foldersJson: string) {
  const hash = (t: string) => createHash("sha256").update(t).digest("hex").slice(0, 16);
  const buckets: Array<Array<[string, string]>> = Array.from({ length: SIDEBAR_DIGEST_BUCKETS }, () => []);
  for (const row of rows) buckets[sidebarBucket(row[0])]!.push(row);
  return {
    buckets: buckets.map((b) => hash(b.sort((a, c) => (a[0] < c[0] ? -1 : a[0] > c[0] ? 1 : 0)).map(([id, json]) => `${id}\n${json}`).join("\n"))),
    folders: hash(foldersJson),
  };
}

const conv = (i: number, extra: object = {}) => ({ id: `179${String(i).padStart(10, "0")}-abc${i}`, provider: "anthropic", model: "m", title: `Chat ${i} é ✓`, createdAt: i, updatedAt: i, ...extra }) as unknown as ConversationSummary;
const list = (cs: ConversationSummary[], extra: object = {}): Event => ({ type: "conversations_list", conversations: cs, folders: [{ id: "f1", name: "subagents" }], ...extra }) as unknown as Event;

test("sha256 matches node", () => {
  for (const t of ["", "abc", "é".repeat(100), "x".repeat(1000), "a".repeat(55), "a".repeat(56), "a".repeat(64)]) {
    expect(sha256Hex(new TextEncoder().encode(t))).toBe(createHash("sha256").update(t).digest("hex"));
  }
});

test("the digest is the daemon's, bucket for bucket", async () => {
  const rows = new Map(Array.from({ length: 900 }, (_, i) => { const c = conv(i); return [c.id, JSON.stringify(c)] as [string, string]; }));
  expect(await computeSidebarDigest(rows, "[]")).toEqual(daemonDigest(rows, "[]"));
});

test("a delta answer is rebuilt into the whole list; without a base it asks for the full one", async () => {
  const scope = "whale|SHA256:x";
  const all = Array.from({ length: 600 }, (_, i) => conv(i));
  const cache = new SidebarCache();
  cache.receive(list(all), scope);
  const digest = await cache.beginSync(scope);
  expect(digest).not.toBeNull();
  // The daemon changed one conversation: it sends only that bucket.
  const changed = conv(7, { title: "renamed" });
  const now = all.map((c) => (c.id === changed.id ? changed : c));
  const bucket = sidebarBucket(changed.id);
  const delta = list(now.filter((c) => sidebarBucket(c.id) === bucket), { sidebarBuckets: [bucket], folders: undefined });
  const rebuilt = cache.receive(delta, scope) as Extract<Event, { type: "conversations_list" }>;
  expect(rebuilt.sidebarBuckets).toBeUndefined();
  expect(new Map(rebuilt.conversations.map((c) => [c.id, JSON.stringify(c)]))).toEqual(new Map(now.map((c) => [c.id, JSON.stringify(c)])));
  expect(rebuilt.folders).toEqual([{ id: "f1", name: "subagents" } as never]);
  // A delta with no digest outstanding cannot be rebuilt.
  expect(cache.receive(delta, scope)).toBeNull();
  // Another daemon never gets this copy's digest.
  expect(await cache.beginSync("other|SHA256:y")).toBeNull();
});

test("stored form round-trips, compressed", async () => {
  const rows = new Map(Array.from({ length: 300 }, (_, i) => { const c = conv(i); return [c.id, JSON.stringify(c)] as [string, string]; }));
  const text = encodeRows("whale|k", rows, "[{\"id\":\"f1\"}]");
  const packed = await packRows(text);
  expect(packed.startsWith("gz:")).toBe(true);
  expect(packed.length).toBeLessThan(text.length / 3);
  const back = decodeRows(await unpackRows(packed))!;
  expect(back.scope).toBe("whale|k");
  expect(back.rows).toEqual(rows);
  expect(await unpackRows(text)).toBe(text);
});

test("an offline fallback with a damaged stored row or folder keeps the first paint", async () => {
  for (const [row, folders] of [['{"id":"a",broken}', '[]'], ['{"id":"a"}', '['], ['{"id":"a"}', '{}']] as const) {
    const cache = new SidebarCache();
    await cache.restore(Promise.resolve(encodeRows("host|k", new Map([["a", row]]), folders)));
    expect(cache.parsed()).toBeNull();
  }
});
