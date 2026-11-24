/**
 * A message sent while the agent works, on the real path: the web build + dev
 * bridge against a worktree TEST daemon (never the main one), a cheap model
 * running three `sleep 12` calls. Checks that from the delivery on every frame
 * has the live row (Working + the newest step) and never a fold marker line over
 * the running turn, also right after a reload (opened from the on-device cache).
 *
 *   scripts/dev/testd start <worktree>          # in the Exocortex repo; prints the socket
 *   bun run build && bun dev/bridge-server.ts --port 5361 --serve dist --storage /tmp/x --daemon-socket <socket> &
 *   EXO_WEB_URL=http://127.0.0.1:5361/ [RELOAD=1] [DELIVER="Message end"] bun e2e/midturn-live.ts <socket>
 *
 * Screenshots: web/.artifacts/midturn-*.png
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
const waitFor = async (f: (e: any) => boolean, ms = 60000) => { const end = Date.now() + ms; let i = 0; while (Date.now() < end) { for (; i < events.length; i++) if (f(events[i])) return events[i]; await Bun.sleep(100); } throw new Error("timeout"); };

const s = await openPhone("safe=47,34&debug");
const p = s.page;
await p.waitForFunction(() => (window as any).__exoApp?.client.status.value === "ready" && (window as any).__exoApp.sidebar.loaded.value, null, { timeout: 40000 });

const convId = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
send({ type: "subscribe", convId });
send({ type: "new_conversation", reqId: "r1", convId, provider: process.env.PROVIDER ?? "anthropic", model: process.env.MODEL ?? "claude-haiku-5-5", effort: "low", title: "midturn", folderId: null,
  initialMessage: { text: "Use your bash tool to run `sleep 12`. When it finishes, run `sleep 12` again, then run `sleep 12` a third time. Then reply with one word: done.", startedAt: Date.now() } });
await waitFor((e) => e.type === "conversation_created" || e.type === "error");
await p.evaluate((id) => (window as any).__exoApp.openConversation(id), convId);
await p.waitForTimeout(1500);

const dump = async (tag: string) => {
  const text = await p.evaluate(() => {
    const rows = [...document.querySelectorAll(".vrows > *, .vrows ~ *, .row-assistant.live")];
    return rows.map((r) => `${r.className.split(" ")[0]}${r.classList.contains("gutter-line") ? "(LINE)" : ""}: ${(r as HTMLElement).innerText.replace(/\s+/g, " ").slice(0, 120)}`).join("\n");
  });
  console.log(`--- ${tag}\n${text}`);
  await s.shot(`midturn-${tag}`);
};

// Wait for the first tool call to be live.
for (let i = 0; i < 300; i++) { if (await p.locator(".row-assistant.live .blk-tool").count()) break; await p.waitForTimeout(100); }
await dump("1-working");
await p.locator(".composer textarea").fill("also run echo hi");
await p.locator(".cbtn.send").tap();
await p.waitForTimeout(400);
await p.getByText(process.env.DELIVER ?? "Next turn", { exact: true }).tap();
const mark = events.length;
let last = "";
const frames: Array<[number, string]> = [];
const t0 = Date.now();
while (Date.now() - t0 < 45000) {
  const now = await p.evaluate(() => [...document.querySelectorAll(".vrows > *, .vrows ~ *, .row-assistant.live")].map((r) => `${r.className.split(" ")[0]}${r.classList.contains("gutter-line") ? "(LINE)" : ""}: ${(r as HTMLElement).innerText.replace(/\s+/g, " ").slice(0, 60)}`).join(" / "));
  if (process.env.RELOAD && now.includes("also run echo hi") && !now.includes("queued") && !(globalThis as any).reloaded) {
    (globalThis as any).reloaded = true;
    await p.reload();
    await p.waitForFunction(() => (window as any).__exoApp?.client.status.value === "ready" && (window as any).__exoApp.sidebar.loaded.value, null, { timeout: 40000 });
    await p.evaluate((id) => (window as any).__exoApp.openConversation(id), convId);
    await p.waitForTimeout(1500);
    console.log("RELOADED");
    await s.shot("midturn-reloaded");
  }
  if (now !== last) { console.log(`[${Date.now() - t0}ms] ${now}`); frames.push([Date.now() - t0, now]); last = now; if (!now.includes("row-assistant")) await s.shot(`midturn-nolive-${Date.now() - t0}`); }
  await p.waitForTimeout(50);
}
const failures: string[] = [];
for (const [at, frame] of frames) {
  if (!frame.includes("also run echo hi") || frame.includes("queued") || frame.includes("gutter-host")) continue;
  if (frame.includes("LINE")) failures.push(`[${at}ms] a marker line over the running turn: ${frame}`);
  if (!frame.includes("row-assistant: WORKING")) failures.push(`[${at}ms] no live row: ${frame}`);
}
console.log(failures.length ? `✗ ${failures.length} bad frames\n${failures.join("\n")}` : `✓ ${frames.length} frames: the live row stayed, no marker over the running turn`);
console.log("EVENTS", events.slice(mark).filter((e) => e.convId === convId).map((e) => e.type + (e.type === "user_message" ? `(${e.queueId ?? ""})` : e.type === "tool_call" ? `(${e.toolName})` : "")).join(" "));
await waitFor((e) => e.type === "streaming_stopped" && e.convId === convId, 120000).catch(() => {});
await p.waitForTimeout(1000);
await dump("3-done");
console.log("CONV", convId);
await s.close();
conn.end();
process.exit(failures.length ? 1 : 0);
