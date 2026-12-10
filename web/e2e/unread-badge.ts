/**
 * Chat view's unread counts (Exocortex 1a9c2694, PARITY PAR-426) against a
 * PRIVATE demo daemon (see owner-chat.ts's header for how to start it, and its
 * safety notes), never the main one: every mutation goes straight to --socket.
 *
 *   bun e2e/unread-badge.ts --socket <demo socket> [--out dir]
 *
 * Creates three conversations (one at the root, two in a new folder, one of
 * them muted), runs `[S-TWO]` (two sent messages) in each on the scripted fake
 * model while the phone shows the sidebar, then checks: each unmuted row's red
 * pill = its `unreadCount`; the muted one shows none; the collapsed folder sums
 * its unmuted children; Messages and Work views show the dots, not pills; the
 * app icon badge (`notifications.setBadge`) = the sum over unmuted
 * conversations. Deletes what it created.
 */
import { mkdirSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { openPhone } from "./browser";
import { newConvId } from "./daemon";

const argv = process.argv.slice(2);
const opt = (name: string, fallback?: string) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : fallback; };
const sock = opt("socket");
if (!sock) { console.error("--socket <demo daemon socket> is required"); process.exit(2); }
const out = opt("out", join(import.meta.dir, "../.artifacts/unread-badge"))!;
mkdirSync(out, { recursive: true });

const failures: string[] = [];
const check = (ok: unknown, what: string) => { console.log(`${ok ? "✓" : "✗"} ${what}`); if (!ok) failures.push(what); };

/** One command on its own connection; resolves on the first line naming its reqId (or any line after 2 s). */
let seq = 0;
const ipc = (command: Record<string, unknown>) => new Promise<unknown>((resolve, reject) => {
  const reqId = `ub-${Date.now()}-${seq++}`;
  const c = connect(sock);
  let buf = "";
  const done = (v: unknown) => { clearTimeout(t); c.end(); resolve(v); };
  const t = setTimeout(() => done(null), 2000);
  c.on("connect", () => c.write(`${JSON.stringify({ ...command, reqId })}\n`));
  c.on("data", (d) => {
    buf += d.toString();
    for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      try { const m = JSON.parse(line); if (m.reqId === reqId) { if (m.type === "error") reject(new Error(m.message ?? line)); else done(m); return; } } catch { /* partial */ }
    }
  });
  c.on("error", reject);
});

const s = await openPhone("safe=47,34&debug");
const p = s.page;
const app = <T>(f: string): Promise<T> => p.evaluate(`(() => { const app = window.__exoApp; ${f} })()`) as Promise<T>;
await p.waitForFunction(() => (window as any).__exoApp?.client.status.value === "ready" && (window as any).__exoApp.sidebar.loaded.value, null, { timeout: 40000 });

// The demo daemon only: its fixture conversation is there and the list is small.
const guard = await app<{ fixture: boolean; n: number }>(`return { fixture: app.sidebar.conversations.value.has("1789038000000-pmount"), n: app.sidebar.conversations.value.size };`);
if (!guard.fixture || guard.n > 200) { console.error(`refusing: the phone is not on the demo daemon (${JSON.stringify(guard)})`); await s.close(); process.exit(2); }

// Record every app icon badge the app sets.
await app(`window.__badges = []; const send = app.bridge.send.bind(app.bridge); app.bridge.send = (m, a) => { if (m === "notifications.setBadge") window.__badges.push(a.count); return send(m, a); }; return null;`);
await app(`app.setView ? app.setView("chat") : app.settings.update({ showTurnWork: false, showAllMessages: false }); app.setPage("sidebar"); return null;`);

const tag = Date.now().toString(36).slice(-4);
const ids = { root: newConvId(), inFolder: newConvId(), muted: newConvId() };
for (const [k, id] of Object.entries(ids)) await ipc({ type: "new_conversation", convId: id, title: `UB ${k} ${tag}` });
await ipc({ type: "create_folder", name: `UB folder ${tag}`, items: [{ type: "conversation", id: ids.inFolder }, { type: "conversation", id: ids.muted }] });
await ipc({ type: "mute_conversation", convId: ids.muted, muted: true });
await p.waitForFunction((n) => [...(window as any).__exoApp.sidebar.folders.value.values()].some((f: any) => f.name === n), `UB folder ${tag}`, { timeout: 10000 });
const folderId = await app<string>(`return [...app.sidebar.folders.value.values()].find((f) => f.name === ${JSON.stringify(`UB folder ${tag}`)}).id;`);

for (const id of Object.values(ids)) await ipc({ type: "send_message", convId: id, text: `[S-TWO] book the Copa flight ${tag}`, startedAt: Date.now(), detached: true });
// Turns end (~10 s on --hold 3; longer on --hold 12) and leave each unread.
// (A muted conversation is never marked unread.)
await p.waitForFunction((ids) => {
  const c = (window as any).__exoApp.sidebar.conversations.value;
  return ids.every((id: string) => { const x = c.get(id); return x && !x.streaming && x.messageCount >= 4 && (x.unread || x.muted); });
}, Object.values(ids), { timeout: 180000, polling: 500 });
await p.waitForTimeout(1200);

const summaries = await app<Record<string, { unread: boolean; unreadCount?: number }>>(`const c = app.sidebar.conversations.value; return Object.fromEntries(${JSON.stringify(Object.values(ids))}.map((id) => [id, { unread: c.get(id).unread, unreadCount: c.get(id).unreadCount }]));`);
console.log(`  summaries ${JSON.stringify(summaries)}`);
check(summaries[ids.root]?.unreadCount === 2, "daemon: two sent messages count 2 (unreadCount)");
check(!summaries[ids.muted]?.unread, "daemon: the muted conversation is not marked unread");

const pill = (key: string) => p.evaluate((key) => document.querySelector(`[data-sb-key="${key}"] .sb-badge`)?.textContent ?? null, key);
const dot = (key: string) => p.evaluate((key) => !!document.querySelector(`[data-sb-key="${key}"] .activity`), key);
const reveal = async (key: string) => {
  await app(`app.sidebar.search.value = ""; app.sidebarActions.revealItem(${JSON.stringify(key)}); return null;`);
  await p.waitForSelector(`[data-sb-key="${key}"]`, { timeout: 5000 });
  await p.evaluate((key) => document.querySelector(`[data-sb-key="${key}"]`)?.scrollIntoView({ block: "center" }), key);
  await p.waitForTimeout(400);
};

// Chat view, folder collapsed: root pill, folder pill = unmuted child only.
await app(`app.sidebar.expanded.value = new Set([...app.sidebar.expanded.value].filter((x) => x !== ${JSON.stringify(folderId)})); return null;`);
await reveal(`c:${ids.root}`);
const expectRoot = String(summaries[ids.root]?.unreadCount ?? 1);
check(await pill(`c:${ids.root}`) === expectRoot && !(await dot(`c:${ids.root}`)), `chat: root row shows a ${expectRoot} pill, no dot`);
await reveal(`f:${folderId}`);
await p.screenshot({ path: join(out, "chat-collapsed.png") });
const expectFolder = String(summaries[ids.inFolder]?.unreadCount ?? 1);
check(await pill(`f:${folderId}`) === expectFolder, `chat: collapsed folder sums its unmuted children (${expectFolder})`);

// Open folder: each child shows its own; the muted one none; the folder none.
await app(`app.sidebar.toggleFolder(${JSON.stringify(folderId)}, true); return null;`);
await reveal(`c:${ids.muted}`);
await p.screenshot({ path: join(out, "chat-open.png") });
check(await pill(`c:${ids.inFolder}`) === expectFolder, "chat: the unmuted child shows its pill");
check(await pill(`c:${ids.muted}`) === null, "chat: the muted child shows none");
check(await pill(`f:${folderId}`) === null, "chat: an open folder shows no sum");

// App icon badge = the sum over unmuted conversations (every unread conversation, at least 1).
const expectBadge = await app<number>(`let n = 0; for (const c of app.sidebar.conversations.value.values()) { const a = app.sidebar.activity.value.get(c.id); if (c.unread && !a.muted) n += Math.max(1, c.unreadCount ?? 1); } return n;`);
await p.waitForTimeout(600);
const badges = await app<number[]>(`return window.__badges;`);
console.log(`  setBadge calls ${JSON.stringify(badges)}; expected ${expectBadge}`);
check(badges.at(-1) === expectBadge, "app icon badge: the sum of unread messages over unmuted conversations");

// Messages and Work keep the dots.
for (const view of ["messages", "work"] as const) {
  await app(`app.setView ? app.setView(${JSON.stringify(view)}) : app.settings.update({ showTurnWork: ${view === "work"} }); return null;`);
  await p.waitForTimeout(500);
  await reveal(`c:${ids.root}`);
  await p.screenshot({ path: join(out, `${view}.png`) });
  check(await pill(`c:${ids.root}`) === null && await dot(`c:${ids.root}`), `${view}: the root row shows the unread dot, no pill`);
}
await app(`app.setView ? app.setView("chat") : app.settings.update({ showTurnWork: false }); return null;`);

// Opening the conversation reads it: the pill goes, and the icon badge drops by its count.
await app(`app.openConversation(${JSON.stringify(ids.root)}); return null;`);
await p.waitForFunction((id) => !(window as any).__exoApp.sidebar.conversations.value.get(id)?.unread, ids.root, { timeout: 15000 });
await p.waitForTimeout(900);
const after = await app<number[]>(`return window.__badges;`);
check(after.at(-1) === expectBadge - Number(expectRoot), `reading it drops the icon badge by its count (${after.at(-1)})`);

for (const id of Object.values(ids)) await ipc({ type: "delete_conversation", convId: id });
await ipc({ type: "delete_folder", folderId });
await s.close();
console.log(failures.length ? `\n${failures.length} failed` : "\nall passed");
process.exit(failures.length ? 1 : 0);
