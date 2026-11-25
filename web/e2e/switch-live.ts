/**
 * Switching chats while a turn runs, on the real path: the web build + dev
 * bridge against a worktree TEST daemon (never the main one). Chat A runs a
 * cheap model through several `sleep` calls; the page switches to chat B and
 * back (slowly, quickly, around tool-call starts and ends). On every frame A
 * is shown while its turn runs, its live row (Working + the newest step) must
 * be there.
 *
 *   scripts/dev/testd start <worktree>          # in the Exocortex repo; prints the socket
 *   bun run build && bun dev/bridge-server.ts --port 5363 --serve dist --storage /tmp/x --daemon-socket <socket> &
 *   EXO_WEB_URL=http://127.0.0.1:5363/ [B_RUNNING=1] bun e2e/switch-live.ts <socket>
 *
 * Screenshots of bad frames: web/.artifacts/switch-*.png
 */
import { openPhone } from "./browser";

const sock = process.argv[2]!;
const events: any[] = [];
let buf = "";
const conn = await Bun.connect({
  unix: sock,
  socket: {
    data(_s, d) {
      buf += d.toString();
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) { const line = buf.slice(0, nl); buf = buf.slice(nl + 1); try { events.push(JSON.parse(line)); } catch {} }
    },
  },
});
const send = (cmd: object) => conn.write(JSON.stringify(cmd) + "\n");
const waitFor = async (f: (e: any) => boolean, ms = 60000) => { const end = Date.now() + ms; let i = 0; while (Date.now() < end) { for (; i < events.length; i++) if (f(events[i])) return events[i]; await Bun.sleep(50); } throw new Error("timeout"); };

const s = await openPhone("safe=47,34&debug");
const p = s.page;
await p.waitForFunction(() => (window as any).__exoApp?.client.status.value === "ready" && (window as any).__exoApp.sidebar.loaded.value, null, { timeout: 40000 });

const model = { provider: "anthropic", model: process.env.MODEL ?? "claude-haiku-5-5", effort: process.env.EFFORT ?? "low" };
const SLEEPS = "Use your bash tool to run `sleep 6`, then `sleep 6`, then `sleep 6`, then `sleep 6`, then `sleep 6`, one call at a time. Then reply with one word: done.";
const create = async (title: string, text: string) => {
  const convId = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  send({ type: "new_conversation", reqId: `r-${convId}`, convId, ...model, title, folderId: null, initialMessage: { text, startedAt: Date.now() } });
  await waitFor((e) => (e.type === "conversation_created" && e.convId === convId) || (e.type === "error" && e.reqId === `r-${convId}`));
  return convId;
};
const B = await create("chat-b", process.env.B_RUNNING ? "Use bash to run `sleep 20` three times, one after another. Then reply: ok." : "Reply with one word: hi.");
await waitFor((e) => e.type === "streaming_stopped" && e.convId === B, 60000).catch(() => {});
// SEND=1: chat A is idle; its prompt is sent from the phone's composer and the page switches away at once.
const A = await create("chat-a", process.env.SEND ? "Reply with one word: ready." : SLEEPS);
send({ type: "subscribe", convId: A });
if (process.env.SEND) await waitFor((e) => e.type === "streaming_stopped" && e.convId === A, 60000).catch(() => {});

const open = (id: string) => p.evaluate((id) => (window as any).__exoApp.openConversation(id), id);
const frameOf = () => p.evaluate(() => {
  const app = (window as any).__exoApp;
  const live = document.querySelector(".row-assistant.live") as HTMLElement | null;
  return { conv: app.ui.openConvId.value, live: live ? live.innerText.replace(/\s+/g, " ").slice(0, 80) : null, rows: document.querySelectorAll(".vrows > [data-key]").length };
});

let stopped = false;
const armStop = () => { const mark = events.length; void waitFor((e) => e.type === "streaming_stopped" && e.convId === A && events.indexOf(e) >= mark, 180000).then(() => { stopped = true; }).catch(() => {}); };
await open(A);
if (process.env.SEND) {
  await p.waitForTimeout(1500);
  armStop();
  await p.locator(".composer textarea").fill(SLEEPS);
  await p.locator(".cbtn.send").tap();
  await open(B); await p.waitForTimeout(150); await open(A); await p.waitForTimeout(100); await open(B); await p.waitForTimeout(600); await open(A);
} else armStop();
for (let i = 0; i < 200 && !(await frameOf()).live; i++) await p.waitForTimeout(100);

const bad: string[] = [];
if (process.env.DEBUG) console.log("A events:", events.filter((e) => e.convId === A).map((e) => e.type + (e.message ? `(${e.message})` : "")).slice(0, 15).join(" "));
let shots = 0;
let sampled = 0;
const t0 = Date.now();
/** Sample A's frames for `ms`: once it has settled (the open's load answered), its live row must be there. */
const watchA = async (ms: number, settle = 1200) => {
  const from = Date.now();
  while (Date.now() - from < ms && !stopped) {
    const f = await frameOf();
    if (f.conv === A && !f.live && Date.now() - from > settle && !stopped) {
      const ended = await p.evaluate((id) => { const app = (window as any).__exoApp; return !app.transcripts.peek(id).current.pending && !app.sidebar.conversations.value.get(id)?.streaming; }, A);
      if (ended) { stopped = true; break; }
      const st = await p.evaluate((id) => { const app = (window as any).__exoApp; const t = app.transcripts.peek(id); const c = t.current; return JSON.stringify({ loaded: c.loaded, fromCache: c.fromCache, pending: c.pending ? { key: c.pending.key, n: c.pending.blocks.length } : null, sig: t.pending.value ? t.pending.value.key : null, msgs: c.messages.map((m: any) => m.key), streaming: app.sidebar.conversations.value.get(id)?.streaming, page: app.ui.page.value, paging: app.ui.paging.value }); }, A);
      bad.push(`[${Date.now() - t0}ms] no live row in A (${f.rows} rows) ${st}`);
      if (shots++ < 4) await s.shot(`switch-bad-${Date.now() - t0}`);
    }
    if (f.conv === A && Date.now() - from > settle) sampled++;
    await p.waitForTimeout(40);
  }
};
const pattern = (process.env.PATTERN ?? "slow,quick,quick,slow,edges,slow,quick").split(",");
for (let round = 0; !stopped && round < 40; round++) {
  const kind = pattern[round % pattern.length];
  if (kind === "slow") { await open(B); await p.waitForTimeout(2500); await open(A); await watchA(3000); }
  else if (kind === "quick") { for (let k = 0; k < 4; k++) { await open(B); await p.waitForTimeout(80); await open(A); await p.waitForTimeout(80); } await watchA(2500); }
  else if (kind === "edges") {
    // Away exactly while a tool call starts or ends.
    const mark = events.length;
    await open(B);
    await waitFor((e) => e.convId === A && (e.type === "tool_call" || e.type === "tool_result") && events.indexOf(e) >= mark, 20000).catch(() => {});
    await p.waitForTimeout(30);
    await open(A);
    await watchA(2500);
  }
}
if (process.env.DEBUG) console.log("A end events:", events.filter((e) => e.convId === A).map((e) => e.type + (e.text ? `(${String(e.text).slice(0, 80)})` : "")).filter((x) => !x.startsWith("thinking_chunk") && !x.startsWith("text_chunk")).join(" "));
console.log(bad.length ? `✗ ${bad.length} bad frames\n${bad.slice(0, 30).join("\n")}` : `✓ A's live row was there on all ${sampled} settled frames`);
await s.close();
conn.end();
process.exit(bad.length ? 1 : 0);
