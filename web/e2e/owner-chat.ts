/**
 * Owner chat (Exocortex docs/owner-chat.md) on the phone, against a PRIVATE
 * demo daemon (Exocortex scripts/dev/owner-chat-demo: the busy-day fixture,
 * a fake model, no real account), never the main one:
 *
 *   # in the Exocortex repo: build-fixture.ts --variant after, fake-model.ts, daemon.sh start (see its README)
 *   bun run build && bun dev/bridge-server.ts --port 5361 --serve dist --storage /tmp/x --daemon-socket <socket> &
 *   EXO_WEB_URL=http://127.0.0.1:5361/ bun e2e/owner-chat.ts --conv <paramount id> [--prefix after] [--out dir] [--live]
 *
 * Shots of every view (Chat, Messages, Work, Detail) of the conversation;
 * `--live` also sends on the fake model: an owner turn (Working row only), a
 * message sent while it works (shown at once as delivered, no queue row, no
 * picker), a quiet turn (nothing shows), and a new conversation's first frame.
 * Every live step checks what each frame shows, not only the end state.
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "playwright-core";
import { openPhone } from "./browser";

const argv = process.argv.slice(2);
const opt = (name: string, fallback?: string) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : fallback; };
const convId = opt("conv")!;
const prefix = opt("prefix", "after")!;
const out = opt("out", join(import.meta.dir, "../.artifacts/owner-chat"))!;
const live = argv.includes("--live");
const sock = opt("socket");
mkdirSync(out, { recursive: true });

const failures: string[] = [];
const check = (ok: unknown, what: string) => { console.log(`${ok ? "✓" : "✗"} ${what}`); if (!ok) failures.push(what); };

const s = await openPhone("safe=47,34&debug");
const p = s.page;
const app = <T>(f: string): Promise<T> => p.evaluate(`(() => { const app = window.__exoApp; ${f} })()`) as Promise<T>;
await p.waitForFunction(() => (window as any).__exoApp?.client.status.value === "ready" && (window as any).__exoApp.sidebar.loaded.value, null, { timeout: 40000 });
const shot = async (name: string) => { await p.screenshot({ path: join(out, `${prefix}-${name}.png`) }); };

/** The rows on screen, one line each (class: text). */
const rows = (page: Page) => page.evaluate(() => [...document.querySelectorAll(".vrows > *")]
  .filter((r) => (r as HTMLElement).offsetHeight > 0)
  .map((r) => `${r.className.split(" ")[0]}: ${(r as HTMLElement).innerText.replace(/\s+/g, " ").slice(0, 100)}`));

async function setView(view: "chat" | "messages" | "work" | "detail"): Promise<void> {
  await p.evaluate((v) => {
    const a = (window as any).__exoApp;
    if (a.setView) a.setView(v);
    else a.settings.update({ showTurnWork: v === "work" || v === "detail" });
  }, view);
  await p.waitForTimeout(900);
}

await app(`app.openConversation(${JSON.stringify(convId)});`);
await p.waitForFunction((id) => (window as any).__exoApp.transcripts.peek(id)?.current.loaded, convId, { timeout: 20000 });
await p.waitForTimeout(1500);

for (const view of ["chat", "messages", "work", "detail"] as const) {
  await setView(view);
  await shot(`${view}`);
  console.log(`--- ${view}\n${(await rows(p)).slice(-12).join("\n")}`);
}
await setView("chat");
{
  // Footer rows read like the TUI's: "Opus-5.5 | 11s | 10:32am", "↗ Opus-5.5 | 1m 26s | yesterday 8:01pm | phone".
  const lines = await p.evaluate(() => [...document.querySelectorAll(".chat-meta, .sent-line")].map((e) => (e as HTMLElement).innerText.trim()));
  const tui = /^(↗ )?[A-Z][\w .-]* \| (\d+[wdhms] ?)+ \| ((yesterday|[A-Z][a-z]{2} \d+( \d{4})?) )?\d{1,2}:\d\d(am|pm)( \| phone)?$/;
  console.log(`--- chat footers\n${lines.join("\n")}`);
  check(lines.length > 0 && lines.every((l) => tui.test(l)), "chat footers: the TUI's text exactly (case, separators, am/pm)");
  // Names as the messages view writes them (Opus-5.5, GPT-6-Astra), never with the hyphen turned into a space.
  check(!lines.some((l) => /\b(Opus|Sonnet|Haiku|Fable) \d|GPT-\d+ [A-Z]/.test(l)), "chat footers: model name as the messages view writes it (Opus-5.5)");
}

if (live && sock) {
  const { connect } = await import("node:net");
  const ipc = (command: object) => new Promise<void>((resolve, reject) => {
    const c = connect(sock);
    c.on("connect", () => c.write(`${JSON.stringify(command)}\n`));
    c.on("data", () => { c.end(); resolve(); });
    c.on("error", reject);
  });
  const frames: string[][] = [];
  const sample = async (ms: number, every = 150) => { const end = Date.now() + ms; while (Date.now() < end) { frames.push(await rows(p)); await p.waitForTimeout(every); } };
  // The TUI's text exactly ("Working · 3s"): innerText follows text-transform, so case is checked too.
  const workingRows = (f: string[]) => f.filter((r) => /^row-assistant: Working · \d+[smhdw]/.test(r)).length;
  const dumpBad = (label: string, list: string[][], ok: (f: string[]) => boolean) => {
    const bad = list.find((f) => !ok(f));
    if (bad) console.log(`  first bad frame (${label}):\n    ${bad.slice(-6).join("\n    ")}`);
  };

  // 1. He sends from an idle chat: his bubble, then only "Working · Ns" until the reply.
  await p.locator(".composer textarea").fill("what time is the tutorial?");
  await p.locator(".cbtn.send").tap();
  await p.waitForTimeout(300);
  await shot("live-1-sent");
  await sample(2500);
  await shot("live-2-working");
  const during = frames.splice(0);
  dumpBad("owner turn", during, (f) => workingRows(f) === 1);
  check(during.every((f) => workingRows(f) === 1), "owner turn: one Working row in every frame");
  check(during.every((f) => !f.some((r) => /tok\/s|tool call/i.test(r))), "owner turn: no streamed text, tool rows or tokens/s");
  // 2. A message sent while it works: a plain bubble at once, no picker, no queue label.
  await p.locator(".composer textarea").fill("also book the Copa flight");
  await p.locator(".cbtn.send").tap();
  await p.waitForTimeout(250);
  const picker = await p.locator(".action-item", { hasText: "Message end" }).count();
  check(picker === 0, "chat send mid-turn: no delivery picker");
  const dim = await p.evaluate(() => [...document.querySelectorAll(".vrows > .row-user")].filter((r) => (r as HTMLElement).innerText.includes("also book the Copa flight"))
    .map((r) => { let o = 1; for (let e: Element | null = r; e; e = e.parentElement) o *= Number(getComputedStyle(e).opacity); return o; }));
  check(dim.length > 0 && dim.every((o) => o === 1), "chat send mid-turn: full colour, never dimmed");
  await shot("live-3-sent-while-working");
  const after = await rows(p);
  check(after.some((r) => r.includes("also book the Copa flight")), "chat send mid-turn: bubble shows at once");
  check(!after.some((r) => /next turn|message end/i.test(r)), "chat send mid-turn: no queue timing label");
  await sample(16000, 250);
  await shot("live-4-answered");
  const toEnd = frames.splice(0);
  dumpBad("to the answer", toEnd, (f) => workingRows(f) <= 1);
  check(toEnd.every((f) => workingRows(f) <= 1), "never two Working rows");
  check(toEnd.some((f) => workingRows(f) === 1) && workingRows(toEnd[toEnd.length - 1]!) === 0, "the Working row stays until the reply, then goes");
  check(toEnd.every((f) => !f.some((r) => /tok\/s/.test(r))), "chat: no tokens/s at any frame");
  // TUI rule (c0e6dbec): his mid-turn message sits right after his previous bubble, above Working, and stays put when delivered.
  // Earlier runs leave the same words above, so look from this run's first bubble down.
  const thisTurn = (f: string[]) => f.slice(f.findLastIndex((r) => r === "row-user: what time is the tutorial?"));
  const placed = (f: string[]) => {
    const t = thisTurn(f), at = t.findIndex((r) => r.includes("also book the Copa flight")), working = t.findIndex((r) => /^row-assistant: Working/.test(r));
    return t.filter((r) => r.includes("also book the Copa flight")).length === 1 && at === 1 && t[at] === "row-user: also book the Copa flight" && (working < 0 || working > at);
  };
  dumpBad("mid-turn bubble", toEnd, (f) => !!placed(f));
  check(toEnd.every((f) => placed(f)), "mid-turn bubble: once, right after his previous bubble, in every frame through delivery");
  // 3. A quiet turn (an exo delegation): nothing shows while it runs or after.
  const before = (await rows(p)).length;
  await ipc({ type: "send_message", reqId: `q-${Date.now()}`, convId, text: "[mail sweep] 2 new messages in the inbox", startedAt: Date.now(), acceptAck: true, delegation: true });
  await sample(6000, 250);
  await shot("live-5-quiet-running");
  const quiet = frames.splice(0);
  dumpBad("quiet turn", quiet, (f) => workingRows(f) === 0);
  check(quiet.length > 0 && quiet.every((f) => workingRows(f) === 0), "quiet turn: no Working row");
  await sample(12000, 400);
  frames.splice(0);
  await shot("live-6-quiet-done");
  check((await rows(p)).length === before, "quiet turn: leaves no row");
  // 4. A new conversation: Chat from its first frame.
  await app(`app.openConversation(null);`);
  await p.waitForTimeout(600);
  await p.locator(".composer textarea").fill("hello");
  await p.locator(".cbtn.send").tap();
  for (let i = 0; i < 12; i++) { frames.push(await rows(p)); await p.waitForTimeout(50); }
  await shot("live-7-new-first-frames");
  const fresh = frames.splice(0);
  check(fresh.every((f) => !f.some((r) => /tok\/s/.test(r))), "new conversation: no messages-view metadata in its first frames");
  await sample(3000);
  await shot("live-8-new-working");
  check(frames.splice(0).every((f) => workingRows(f) <= 1 && !f.some((r) => /tok\/s/.test(r))), "new conversation: chat working row only");
}

console.log(s.logs.filter((l) => l.includes("pageerror")).join("\n"));
await s.close();
if (failures.length) { console.log(`${failures.length} failed`); process.exit(1); }
