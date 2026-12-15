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
 *
 * Safety (the demo daemon once reaped the owner's real cal/Discord/Gmail/Twitter/
 * WhatsApp tool daemons and ran copies on his real accounts, Dec 10):
 * - Start daemon.sh with a git WORKTREE as its worktree argument (its
 *   external-tools/ has no manifests), never the main checkout.
 * - Never set EXOCORTEX_SUPERVISE_EXTERNAL_DAEMONS=1 for the demo (daemon.sh sets 0).
 * - Check the demo log before testing: `tools: 0 external tool(s)` (worktree) or
 *   `secondary instance — leaving N shared daemon(s) to the primary one`; anything
 *   saying it supervises daemons means stop it at once.
 * - A worktree daemon keeps its own database in <config>/data/instances/<worktree name>/.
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
/** The Chat-view finish (FINISH.md F1-F4, F12-F14): needs the scripted fake model (e2e/chat-fake-model.ts). */
const finish = argv.includes("--finish");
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
  // The clock has no day: the day rows carry it (F3).
  // The clock names its day unless it's today: `Yesterday 3:03pm`, `Tuesday 2:10pm`, `Dec 8 2:10pm`, `Dec 8 2025 2:10pm`.
  const tui = /^(↗ )?[A-Z][\w .-]* \| (\d+[wdhms] ?)+ \| ((Yesterday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday|[A-Z][a-z]{2} \d{1,2}( \d{4})?) )?\d{1,2}:\d\d(am|pm)( \| (phone|phone failed))?$/;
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
  const beforeRows = await rows(p);
  await ipc({ type: "send_message", reqId: `q-${Date.now()}`, convId, text: "[mail sweep] 2 new messages in the inbox", startedAt: Date.now(), acceptAck: true, delegation: true });
  await sample(6000, 250);
  await shot("live-5-quiet-running");
  const quiet = frames.splice(0);
  dumpBad("quiet turn", quiet, (f) => workingRows(f) === 0);
  check(quiet.length > 0 && quiet.every((f) => workingRows(f) === 0), "quiet turn: no Working row");
  await sample(12000, 400);
  frames.splice(0);
  await shot("live-6-quiet-done");
  // The bottom of the chat is unchanged (the virtual window may mount or drop rows far above).
  const afterRows = await rows(p);
  const tail = (r: string[]) => r.slice(-10).join("\n");
  if (tail(afterRows) !== tail(beforeRows)) console.log(`  rows before:\n    ${beforeRows.slice(-4).join("\n    ")}\n  after:\n    ${afterRows.slice(-4).join("\n    ")}`);
  check(tail(afterRows) === tail(beforeRows), "quiet turn: leaves no row");
  // 3b. His message queued on a quiet turn (TUI 4b634f33): the Working row at once, timed from his message, the work hidden.
  await ipc({ type: "send_message", reqId: `q2-${Date.now()}`, convId, text: "[mail sweep] 1 new message in the inbox", startedAt: Date.now(), acceptAck: true, delegation: true });
  await sample(4000, 250);
  const quietAgain = frames.splice(0);
  check(quietAgain.length > 0 && quietAgain.every((f) => workingRows(f) === 0), "quiet turn again: no Working row before he sends");
  await p.locator(".composer textarea").fill("is the gym still on?");
  await p.locator(".cbtn.send").tap();
  await sample(2500, 250);
  await shot("live-6b-queued-on-quiet");
  const queuedFrames = frames.splice(0).slice(1);
  const clock = (f: string[]) => Number(/^row-assistant: Working · (\d+)s/.exec(f.find((r) => /^row-assistant: Working/.test(r)) ?? "")?.[1] ?? NaN);
  dumpBad("queued on a quiet turn", queuedFrames, (f) => workingRows(f) === 1 && clock(f) <= 3 && !f.some((r) => /mail sweep|tok\/s|tool call/i.test(r)));
  check(queuedFrames.length > 0 && queuedFrames.every((f) => workingRows(f) === 1 && clock(f) <= 3), "his message queued on a quiet turn: the Working row at once, its clock from his message");
  check(queuedFrames.every((f) => !f.some((r) => /mail sweep|tok\/s|tool call/i.test(r))), "his message queued on a quiet turn: the quiet work stays hidden");
  await p.waitForFunction((id) => !(window as any).__exoApp.isStreaming(id), convId, { timeout: 90000, polling: 250 }).catch(() => console.log("  (turn still running after 90s)"));
  frames.splice(0);
  // 4. A new conversation: Chat from its first frame.
  await app(`app.openConversation(null);`);
  await p.waitForTimeout(600);
  await p.locator(".composer textarea").fill("hello");
  await p.locator(".cbtn.send").tap();
  const titles: string[] = [];
  for (let i = 0; i < 12; i++) { frames.push(await rows(p)); titles.push(await p.evaluate(() => (document.querySelector(".chat-page .chat-title-text") as HTMLElement | null)?.innerText.trim() ?? "")); await p.waitForTimeout(50); }
  await shot("live-7-new-first-frames");
  console.log(`  new conversation titles: ${[...new Set(titles)].join(" → ")}`);
  check(titles.includes("pending") && titles.every((t) => t !== ""), "new conversation: the top bar shows `pending` until its title lands, never nothing (TUI c0e3d87f)");
  const fresh = frames.splice(0);
  check(fresh.every((f) => !f.some((r) => /tok\/s/.test(r))), "new conversation: no messages-view metadata in its first frames");
  await sample(3000);
  await shot("live-8-new-working");
  check(frames.splice(0).every((f) => workingRows(f) <= 1 && !f.some((r) => /tok\/s/.test(r))), "new conversation: chat working row only");
}

if (finish && sock) {
  const frames: string[][] = [];
  const sample = async (ms: number, every = 150) => { const end = Date.now() + ms; while (Date.now() < end) { frames.push(await rows(p)); await p.waitForTimeout(every); } };
  const send = async (text: string) => { await p.locator(".composer textarea").fill(text); await p.locator(".cbtn.send").tap(); };
  const pos = () => p.evaluate(() => { const e = document.querySelector(".transcript") as HTMLElement; return e.scrollHeight - e.clientHeight - e.scrollTop; });
  const scrollUp = async (px = 1600) => { await p.evaluate((d) => { const e = document.querySelector(".transcript") as HTMLElement; e.scrollTop = Math.max(0, e.scrollHeight - e.clientHeight - d); }, px); await p.waitForTimeout(400); };
  const cue = () => p.evaluate(() => (document.querySelector(".new-messages") as HTMLElement | null)?.innerText ?? null);
  const runTag = Date.now().toString(36).slice(-5);
  const idle = () => p.waitForFunction((id) => !(window as any).__exoApp.isStreaming(id), convId, { timeout: 90000, polling: 250 }).then(() => p.waitForTimeout(600), () => console.log("  (turn still running after 90s)"));
  // One mounted transcript (the live pass leaves its new conversation's page mounted too).
  await p.reload();
  await p.waitForFunction(() => (window as any).__exoApp?.client.status.value === "ready" && (window as any).__exoApp.sidebar.loaded.value, null, { timeout: 40000 });
  await app(`app.openConversation(${JSON.stringify(convId)});`);
  await p.waitForFunction((id) => (window as any).__exoApp.transcripts.peek(id)?.current.loaded, convId, { timeout: 20000 });
  await p.waitForTimeout(800);
  await setView("chat");
  await p.locator(".jump-latest").evaluate((b) => (b as HTMLElement).click()).catch(() => {});
  await p.waitForTimeout(600);

  // F3: a centred dim day row before each day's first message; no day in the clocks.
  {
    // Up through the history (older pages page in), collecting every row seen on the way.
    const all: string[] = [];
    const snaps: string[][] = [];
    let rule = null as { ratio: number; line: string } | null;
    const look = async () => {
      rule ??= await p.evaluate(() => {
        const d = document.querySelector(".chat-day") as HTMLElement | null;
        const t = document.querySelector(".transcript") as HTMLElement;
        return d ? { ratio: d.getBoundingClientRect().width / t.clientWidth, line: getComputedStyle(d, "::before").height } : null;
      });
      const snap = await rows(p);
      snaps.push(snap);
      for (const r of snap) if (!all.includes(r)) all.push(r);
    };
    const todayLabel = new Date().toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" });
    // The demo conversation grows with every run (one day can hold 800+ messages): page to the
    // beginning first, then walk down two screens at a time through the oldest days.
    for (let i = 0; i < 120; i++) {
      await p.evaluate(() => { (document.querySelector(".transcript") as HTMLElement).scrollTop = 0; });
      await p.waitForTimeout(600);
      await look();
      if (await p.evaluate((id) => (window as any).__exoApp.transcripts.peek(id)?.current.window?.hasOlder === false, convId)) break;
    }
    for (let i = 0; i < 60; i++) {
      await p.evaluate(() => { const e = document.querySelector(".transcript") as HTMLElement; e.scrollTop += e.clientHeight * 2; });
      await p.waitForTimeout(250);
      await look();
      if (all.some((r) => r === `chat-day: ${todayLabel}`)) break;
    }
    await shot("finish-days");
    await p.evaluate(() => { const e = document.querySelector(".transcript") as HTMLElement; e.scrollTop = e.scrollHeight; });
    await p.waitForTimeout(600);
    const days = [...new Set(all.filter((r) => r.startsWith("chat-day: ")).map((r) => r.slice(10)))];
    console.log(`  day rows: ${days.join(" / ")}`);
    if (!days.length) console.log(`  first window:\n    ${(snaps[0] ?? []).slice(0, 6).join("\n    ")}\n  view: ${await app<string>("return app.viewOf(app.ui.openConvId.value);")}`);
    const label = /^(January|February|March|April|May|June|July|August|September|October|November|December) \d{1,2}, \d{4}$/;
    check(days.length >= 2 && days.every((d) => label.test(d)), "F3: Discord's dividers read the full date (`December 10, 2026`), never Today");
    console.log(`  divider ${JSON.stringify(rule)}`);
    check(rule !== null && rule.ratio > 0.8 && rule.line === "1px", "F3: the divider is a thin rule across the chat with the date in it");
    // The info line names the day: earlier days' rows carry `Yesterday 8:01pm` / a weekday / `Dec 8 …`.
    const dayClocks = all.filter((r) => /\| (Yesterday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday|[A-Z][a-z]{2} \d{1,2}) \d{1,2}:\d\d(am|pm)/.test(r));
    console.log(`  info lines with a day: ${dayClocks.length} (${(dayClocks[0] ?? "").slice(-40)})`);
    check(dayClocks.length > 0 && !all.some((r) => /\| yesterday \d/.test(r)), "info line: an earlier day's clock names its day (`Yesterday 3:03pm`)");
    // In each mounted window, a day row is followed by a shown row (hidden quiet work has no height and isn't listed).
    const lone = snaps.find((f) => f.some((r, i) => r.startsWith("chat-day") && (f[i + 1] === undefined || f[i + 1]!.startsWith("chat-day"))));
    if (lone) console.log(`  lone day row in:\n    ${lone.slice(0, 8).join("\n    ")}`);
    check(!lone, "F3: no day row without a message under it");
  }

  // F1 + F12: scrolled up, a send goes to the bottom; his long message is a capped bubble, text flush right.
  {
    await scrollUp();
    const before = await pos();
    const long = "Can you check whether the Copa flight on the 19th still has seats in economy, and if it does hold one near the front, then tell Mom the time I land so she can plan the pickup, and also remind me about the MAT137 problem set again tonight.";
    await send(long);
    await p.waitForTimeout(700);
    const after = await pos();
    console.log(`  scrolled ${Math.round(before)}px up -> ${Math.round(after)}px after the send`);
    check(before > 300 && after < 30, "F1: sending while scrolled up goes to the bottom");
    const bubble = await p.evaluate((t) => {
      const row = [...document.querySelectorAll(".vrows > .row-user")].find((r) => (r as HTMLElement).innerText.includes(t.slice(0, 40))) as HTMLElement | undefined;
      const b = row?.querySelector(".bubble") as HTMLElement | null;
      if (!row || !b) return null;
      // Against the message column: a reply row's own box runs on to the screen's edge (swipe-reply.ts).
      const rr = row.parentElement!.getBoundingClientRect(), br = b.getBoundingClientRect();
      return { ratio: br.width / (rr.width + 24), right: Math.abs(rr.right - br.right), align: getComputedStyle(b.querySelector(".bubble-text")!).textAlign };
    }, long);
    console.log(`  long bubble ${JSON.stringify(bubble)}`);
    await shot("finish-long-bubble");
    check(!!bubble && bubble.ratio <= 0.76 && bubble.right < 2 && bubble.align === "right", "F12: long message: right-anchored bubble capped ~70%, text right-aligned (ragged left)");
    await p.waitForTimeout(14000);
  }

  // F4: the agent's messages sent during his turn sit above Working, in time order.
  {
    await send("[S-TWO] book the Copa flight");
    await sample(15000, 200);
    await shot("finish-sent-live");
    const live = frames.splice(0);
    // Earlier runs leave the same words above: read from this run's bubble down.
    const ordered = (f: string[]) => {
      const t = f.slice(Math.max(0, f.findLastIndex((r) => r.includes("[S-TWO] book the Copa flight"))));
      const w = t.findIndex((r) => /^row-assistant: Working/.test(r));
      const a = t.findIndex((r) => r.includes("First update: Copa")), b = t.findIndex((r) => r.includes("Second update: holding"));
      return (w < 0 || ((a < 0 || a < w) && (b < 0 || b < w))) && (a < 0 || b < 0 || a < b) && (b < 0 || a >= 0);
    };
    const bad = live.find((f) => !ordered(f));
    if (bad) console.log(`  first bad frame:\n    ${bad.slice(-6).join("\n    ")}`);
    check(live.some((f) => f.some((r) => r.includes("First update: Copa")) && f.some((r) => /^row-assistant: Working/.test(r))), "F4: a sent message shows while the turn still works");
    check(live.every(ordered), "F4: sent messages above Working, in time order, in every frame");
  }

  // Message groups (Discord's): the two sent messages, seconds apart, read as one group with one
  // info line at its end, separated by one text line. Today's info line is a bare clock.
  {
    await idle();
    const g = await p.evaluate(() => {
      const rows = [...document.querySelectorAll(".vrows > *")] as HTMLElement[];
      const at = rows.findLastIndex((r) => r.innerText.includes("[S-TWO] book the Copa flight"));
      const find = (t: string) => rows.slice(at).find((r) => r.innerText.includes(t));
      const one = find("First update: Copa"), two = find("Second update: holding");
      if (!one || !two) return null;
      const info = (r: HTMLElement) => (r.querySelector(".sent-line, .chat-meta") as HTMLElement | null)?.innerText ?? null;
      return { lines: [info(one), info(two)], classes: [one.className, two.className], line: parseFloat(getComputedStyle(two).lineHeight), gap: two.getBoundingClientRect().top - one.getBoundingClientRect().bottom };
    });
    console.log(`  group ${JSON.stringify(g)}`);
    check(g && g.lines[0] === null && g.lines[1] !== null, "groups: only the group's last message keeps the info line");
    check(g && Math.abs(g.gap - g.line) < 1, "groups: one blank line between the agent's grouped messages");
    check(g && /\| \d{1,2}:\d\d(am|pm)( \| phone( failed)?)?$/.test(g.lines[1] ?? ""), "info line: today's clock is bare (`9:14am`)");
    // His two quick messages stack: the second (sent while the first's turn works, shown at once) joins the first
    // and keeps its place when it is delivered.
    await send("[S-QSILENT] grouping one");
    await p.waitForTimeout(500);
    await send("[S-QSILENT] grouping two");
    const gapOf = () => p.evaluate(() => {
      const rows = [...document.querySelectorAll(".vrows > .row-user")] as HTMLElement[];
      const a = rows.findLast((r) => r.innerText.includes("grouping one")), b = rows.findLast((r) => r.innerText.includes("grouping two"));
      return a && b ? { gap: Math.round(b.querySelector(".bubble")!.getBoundingClientRect().top - a.querySelector(".bubble")!.getBoundingClientRect().bottom), cont: b.classList.contains("grp-cont") } : null;
    });
    const stack: ({ gap: number; cont: boolean } | null)[] = [];
    for (let i = 0; i < 40; i++) { stack.push(await gapOf()); await p.waitForTimeout(250); }
    await idle();
    stack.push(await gapOf());
    const seen = stack.filter(Boolean) as { gap: number; cont: boolean }[];
    console.log(`  his stack gaps: ${[...new Set(seen.map((s) => `${s.gap}${s.cont ? "" : "!"}`))].join(", ")}`);
    check(seen.length > 0 && seen.every((s) => s.cont && s.gap <= 8), "groups: his quick messages stack (tight gap), queued and once delivered");
    check(seen.length > 0 && new Set(seen.map((s) => s.gap)).size === 1, "groups: nothing jumps when his queued bubble is delivered");
    await shot("finish-groups");
  }

  // His burst to a busy agent (Exocortex f4f3d018): a message he sent before the agent's send shows above
  // it, live while it waits in the queue and once the turn takes it, though the transcript stores the send first.
  {
    await idle();
    const tag = Date.now().toString(36).slice(-4);
    await send(`[S-BURST] burst ${tag}`);
    // During its 4 s tool run: his message waits for the round, after which the agent's send is stored.
    await p.waitForTimeout(2500);
    await send(`burst queued ${tag}`);
    const order = (f: string[]) => {
      const from = f.findLastIndex((r) => r.includes(`[S-BURST] burst ${tag}`));
      const his = f.findIndex((r, i) => i > from && r.includes(`burst queued ${tag}`));
      const agent = f.findIndex((r, i) => i > from && r.includes("On it: the build broke."));
      return { from, his, agent };
    };
    const seen: string[][] = [];
    for (let i = 0; i < 60; i++) {
      seen.push(await rows(p));
      if (!(await p.evaluate((id) => (window as any).__exoApp.isStreaming(id), convId))) break;
      await p.waitForTimeout(200);
    }
    await idle();
    seen.push(await rows(p));
    await shot("finish-burst-order");
    const both = seen.filter((f) => { const o = order(f); return o.his > 0 && o.agent > 0; });
    const bad = both.find((f) => { const o = order(f); return o.his > o.agent; });
    if (bad) console.log(`  first bad frame:\n    ${bad.slice(-6).join("\n    ")}`);
    const stored = await p.evaluate(({ id, t }) => {
      const m = (window as any).__exoApp.transcripts.peek(id).current.messages as any[];
      const his = m.findLastIndex((x) => x.kind === "user" && x.text.includes(`burst queued ${t}`));
      const agent = m.findLastIndex((x) => x.kind === "system" && x.text.includes("On it: the build broke."));
      return { his, agent, queuedAt: m[his]?.metadata?.queuedAt ?? null, startedAt: m[his]?.metadata?.startedAt ?? null, sentAt: m[agent]?.metadata?.startedAt ?? null };
    }, { id: convId, t: tag });
    console.log(`  burst: ${both.length} frames with both; stored ${JSON.stringify(stored)}`);
    check(stored.queuedAt !== null && stored.agent < stored.his && stored.queuedAt < stored.sentAt, "burst: the daemon stored the agent's send first and stamped when he sent his (queuedAt)");
    check(both.length > 0 && !bad, "burst: his message shows above the agent's send made after it, queued and once delivered, in every frame");
  }

  // F13: a sent message's row reads apart from what follows it.
  {
    const gap = await p.evaluate(() => {
      const sentRows = [...document.querySelectorAll(".vrows > .row-sent")] as HTMLElement[];
      const gaps: number[] = [];
      for (const r of sentRows) {
        let next = r.nextElementSibling as HTMLElement | null;
        while (next && next.offsetHeight === 0) next = next.nextElementSibling as HTMLElement | null;
        const line = r.querySelector(".sent-line .meta-rest") as HTMLElement | null;
        if (next && line) gaps.push(next.getBoundingClientRect().top - line.getBoundingClientRect().bottom);
      }
      return gaps;
    });
    console.log(`  gaps after sent rows: ${gap.map((g) => Math.round(g)).join(", ")}`);
    check(gap.length > 0 && gap.every((g) => g >= 20), "F13: a blank gap after a sent message's row");
  }

  // F2: scrolled up while messages to him arrive: `↓ N new message(s)`, gone at the bottom.
  {
    await send("[S-TWO] and the return flight");
    await p.waitForTimeout(1200);
    await scrollUp();
    const seen: string[] = [];
    for (let i = 0; i < 60; i++) { const c = await cue(); if (c && seen.at(-1) !== c) seen.push(c); await p.waitForTimeout(250); }
    console.log(`  cue: ${seen.join(" -> ") || "(none)"}`);
    await shot("finish-new-cue");
    check(seen[0] === "↓ 1 new message" && seen.includes("↓ 2 new messages"), "F2: `↓ 1 new message`, then `↓ 2 new messages`, while scrolled up");
    await p.locator(".new-messages").tap();
    await p.waitForTimeout(700);
    const afterTap = { pos: Math.round(await pos()), cue: await cue() };
    if (afterTap.pos >= 30 || afterTap.cue !== null) {
      await p.waitForTimeout(1500);
      console.log(`  after the tap: ${JSON.stringify(afterTap)}, 1.5 s later: ${JSON.stringify({ pos: Math.round(await pos()), cue: await cue() })}`);
    }
    check(afterTap.pos < 30 && afterTap.cue === null, "F2: tapping it goes to the bottom and clears it");
  }

  // F14: an error ending his turn: a centred dim row with its clock, red only on the ✗.
  {
    await send("[S-ERR400] check the booking");
    let notice: { text: string; mark: string; color: string; align: string } | null = null;
    for (let i = 0; i < 80 && !notice; i++) {
      await p.waitForTimeout(500);
      notice = await p.evaluate(() => {
        const n = [...document.querySelectorAll(".vrows > .chat-notice")].at(-1) as HTMLElement | undefined;
        const mark = n?.querySelector(".chat-notice-mark") as HTMLElement | null;
        return n ? { text: n.innerText, mark: mark ? getComputedStyle(mark).color : "", color: getComputedStyle(n).color, align: getComputedStyle(n).textAlign } : null;
      });
    }
    console.log(`  error row ${JSON.stringify(notice)}`);
    await shot("finish-error");
    check(!!notice && /^✗ .+ \| \d{1,2}:\d\d(am|pm)$/.test(notice.text) && notice.align === "center" && notice.mark !== notice.color, "F14: error row `✗ … | 6:52am`, centred, dim, red ✗");
  }

  // F29: a reply taller than the pane lands at its first row when he was at the bottom.
  {
    // The agent talks through send_user_message: the long reply is a sent message.
    await send("[S-LONGSEND] the full plan please");
    let top: number | null = null;
    for (let i = 0; i < 60 && top === null; i++) {
      await p.waitForTimeout(500);
      top = await p.evaluate(() => {
        const all = [...document.querySelectorAll(".vrows > *")] as HTMLElement[];
        const asked = all.findLastIndex((r) => r.innerText.includes("[S-LONGSEND] the full plan please"));
        const row = asked < 0 ? undefined : all.slice(asked + 1).find((r) => r.innerText.includes("Here is the full plan for the week"));
        const sc = document.querySelector(".transcript") as HTMLElement;
        return row ? row.getBoundingClientRect().top - sc.getBoundingClientRect().top : null;
      });
    }
    await p.waitForTimeout(800);
    const settled = await p.evaluate(() => {
      const all = [...document.querySelectorAll(".vrows > *")] as HTMLElement[];
        const asked = all.findLastIndex((r) => r.innerText.includes("[S-LONGSEND] the full plan please"));
        const row = asked < 0 ? undefined : all.slice(asked + 1).find((r) => r.innerText.includes("Here is the full plan for the week"));
      const sc = document.querySelector(".transcript") as HTMLElement;
      return row ? row.getBoundingClientRect().top - sc.getBoundingClientRect().top : null;
    });
    console.log(`  long reply top: ${top} -> ${settled}`);
    await shot("finish-long-reply");
    check(settled !== null && settled >= 0 && settled < 40, "F29: a reply taller than the pane lands at its first row");
    await p.locator(".jump-latest").evaluate((b) => (b as HTMLElement).click()).catch(() => {});
    await idle();
  }

  // F10: his turn asleep in a long Chrono call shows no row, not even Working: the sidebar's sleeping marker covers it (TUI 074afb89).
  {
    await send("[S-CHRONOLONG] ping me when the TA answers");
    let asleep = false;
    for (let i = 0; i < 60 && !asleep; i++) {
      await p.waitForTimeout(500);
      asleep = await p.evaluate((id) => ((window as any).__exoApp.sidebar.conversations.value.get(id)?.tasks ?? []).some((t: any) => t.kind === "chrono" && t.chronoMode === "sleep"), convId);
    }
    await p.waitForTimeout(1500);
    const tail = (await rows(p)).slice(-4);
    console.log(`  asleep ${asleep}; bottom rows:\n    ${tail.join("\n    ")}`);
    await shot("finish-chrono-sleep");
    check(asleep && !(await p.evaluate(() => !!document.querySelector(".chat-sleep"))) && !tail.some((r) => /◉|Working|of 6m/.test(r)), "F10: a long Chrono sleep shows no row and no Working row");
    // His next message wakes it.
    await send("thanks");
    await idle();
  }

  // F19: a send to a model not signed in waits in place, `waiting for sign-in`, and goes from that bubble.
  {
    await app(`window.__auth = app.daemon.authByProvider.value; app.daemon.authByProvider.value = { ...(window.__auth ?? {}), deepseek: false };`);
    await send(`[S-QSILENT] is the gym open late ${runTag}`);
    await p.waitForTimeout(700);
    const held = await rows(p);
    await shot("finish-signin-wait");
    const waiting = held.findLast((r) => r.includes(`is the gym open late ${runTag}`));
    console.log(`  held: ${waiting}`);
    check(!!waiting && /waiting for sign-in$/.test(waiting) && !held.some((r) => /^row-assistant: Working/.test(r)), "F19: `waiting for sign-in` under his bubble, no Working row");
    await app(`app.daemon.authByProvider.value = window.__auth ?? null;`);
    let sent = await rows(p);
    for (let i = 0; i < 16 && !sent.some((r) => /^row-assistant: Working/.test(r)); i++) { await p.waitForTimeout(250); sent = await rows(p); }
    const bubble = sent.filter((r) => r.includes(`is the gym open late ${runTag}`));
    console.log(`  after: ${JSON.stringify(sent.slice(-4))}`);
    check(bubble.length === 1 && !/waiting for sign-in/.test(bubble[0]!) && sent.some((r) => /^row-assistant: Working/.test(r)), "F19: once signed in it goes from that bubble (one bubble, then Working)");
    await idle();
  }

  // F9: a send while the link is down: `sending…`, no Working row; it goes when the link is back.
  {
    await app(`app.client.status.value = "offline";`);
    await send(`[S-QSILENT] and the pool ${runTag}`);
    await p.waitForTimeout(700);
    const held = await rows(p);
    await shot("finish-offline-send");
    const waiting = held.findLast((r) => r.includes(`and the pool ${runTag}`));
    console.log(`  held: ${waiting}`);
    check(!!waiting && /sending…$/.test(waiting) && !held.some((r) => /^row-assistant: Working/.test(r)), "F9: `sending…` under his bubble, no Working row, while the link is down");
    await p.waitForTimeout(2000);
    await app(`app.client.status.value = "ready";`);
    let sent = await rows(p);
    for (let i = 0; i < 16 && !sent.some((r) => /^row-assistant: Working/.test(r)); i++) { await p.waitForTimeout(250); sent = await rows(p); }
    const bubble = sent.filter((r) => r.includes(`and the pool ${runTag}`));
    console.log(`  after: ${JSON.stringify(sent.slice(-4))}`);
    check(bubble.length === 1 && !/sending…/.test(bubble[0]!) && sent.some((r) => /^row-assistant: Working · [0-2]s/.test(r)), "F9: on reconnect it goes, its time from then");
    await idle();
  }

  // Talking through tools (Exocortex 6716fe81): a reaction is a chip under his message; a reply quotes it.
  {
    const tag = Date.now().toString(36).slice(-4);
    await send(`[S-REACT] thanks for booking ${tag}`);
    await idle();
    const chipUnder = () => p.evaluate((t) => {
      const rows = [...document.querySelectorAll(".vrows > *")] as HTMLElement[];
      const his = rows.findLast((r) => r.classList.contains("row-user") && r.innerText.includes(`thanks for booking ${t}`));
      return his ? { chip: (his.querySelector(".reaction-chip") as HTMLElement | null)?.innerText ?? null, right: his.querySelector(".reaction-chip") ? Math.round(his.querySelector(".bubble")!.getBoundingClientRect().right - his.querySelector(".reaction-chip")!.getBoundingClientRect().right) : null } : null;
    }, tag);
    const reacted = await chipUnder();
    const liveId = await app(`const s = app.transcripts.peek(${JSON.stringify(convId)}).current; return [...s.messages].reverse().find((m) => m.kind === "user" && m.text.includes("thanks for booking ${tag}"))?.metadata?.messageId ?? null;`).catch(() => null);
    console.log(`  live message id: ${liveId}`);
    check(typeof liveId === "string" && /^[a-z0-9]{5}$/.test(liveId), "tools: his live message carries its chat id (user_message.messageId)");
    const after = await rows(p);
    console.log(`  reaction: ${JSON.stringify(reacted)}`);
    await shot("finish-reaction");
    check(reacted?.chip === "👍" && reacted.right !== null && Math.abs(reacted.right) <= 2, "tools: `👍` chip under his message at its right edge");
    check(!after.some((r) => /Work log: reacted|reacted 👍/.test(r)), "tools: no row for the reaction, the work log folds");
    await send(`[S-QUOTE] when is the quiz ${tag}`);
    await idle();
    const quoted = await p.evaluate((t) => {
      const rows = [...document.querySelectorAll(".vrows > *")] as HTMLElement[];
      const at = rows.findLastIndex((r) => r.innerText.includes(`when is the quiz ${t}`) && r.classList.contains("row-user"));
      const sent = rows.slice(at + 1).find((r) => r.classList.contains("row-sent"));
      const q = sent?.querySelector(".sent-quote") as HTMLElement | null;
      return sent ? { quote: q?.innerText.replace(/\s+/g, " ") ?? null, oneRow: q ? q.getBoundingClientRect().height < 30 : false, text: (sent.querySelector(".blk-text") as HTMLElement).innerText } : null;
    }, tag);
    console.log(`  quote: ${JSON.stringify(quoted)}`);
    await shot("finish-quote");
    check(!!quoted?.quote && quoted.quote.startsWith(`▎ [S-QUOTE] when is the quiz ${tag}`) && quoted.oneRow && /Chapters 3 and 4/.test(quoted.text), "tools: `▎ <excerpt>` (no author) one row above the reply that quotes him");
    check(!(await rows(p)).some((r) => /Work log: answered/.test(r)), "tools: his message shows, the turn's work log folds");
    // Both stay after a reload (history ids).
    await p.reload();
    await p.waitForFunction(() => (window as any).__exoApp?.client.status.value === "ready" && (window as any).__exoApp.sidebar.loaded.value, null, { timeout: 40000 });
    await app(`app.openConversation(${JSON.stringify(convId)});`);
    await p.waitForFunction((id) => (window as any).__exoApp.transcripts.peek(id)?.current.loaded, convId, { timeout: 20000 });
    await p.waitForTimeout(1200);
    const again = await chipUnder();
    check(again?.chip === "👍", "tools: the chip is there after a reload");
  }

  // His replies (Exocortex aea60a80): swipe right on a message, the reply bar, his bubble's quote.
  {
    const tag = Date.now().toString(36).slice(-4);
    await send(`[S-QUOTE] when is the exam ${tag}`);
    await idle();
    const cdp = await p.context().newCDPSession(p);
    const swipe = async (selector: string, dx: number) => {
      const box = await p.evaluate((sel) => { const r = (document.querySelector(sel) as HTMLElement).getBoundingClientRect(); return { x: r.left + Math.min(r.width / 2, 120), y: r.top + r.height / 2 }; }, selector);
      const at = (x: number) => [{ x, y: box.y, id: 1 }];
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: at(box.x) });
      for (let i = 1; i <= 8; i++) { await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: at(box.x + (dx * i) / 8) }); await p.waitForTimeout(16); }
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await p.waitForTimeout(400);
    };
    // The newest sent message (this run's): mark it to swipe it.
    await p.evaluate(() => { const rows = [...document.querySelectorAll(".vrows > .row-sent")]; rows.at(-1)!.setAttribute("data-e2e", "target"); });
    const pageBefore = await app<string>("return app.ui.page.value;");
    await swipe(".row-sent[data-e2e=target]", 90);
    const bar = await p.evaluate(() => (document.querySelector(".reply-bar-text") as HTMLElement | null)?.innerText ?? null);
    console.log(`  reply bar: ${bar}`);
    await shot("finish-reply-bar");
    check(!!bar && /^↩ Replying: .+: Chapters 3 and 4, Friday at 10\.$/.test(bar) && (await app<string>("return app.ui.page.value;")) === pageBefore, "reply: a swipe right on a sent message shows `↩ Replying: <title>: <excerpt>`, and stays on the chat");
    await send(`[S-QSILENT] and chapter 5 ${tag}`);
    const quoteOf = () => p.evaluate((t) => {
      const rows = [...document.querySelectorAll(".vrows > .row-user")] as HTMLElement[];
      const his = rows.findLast((r) => r.innerText.includes(`and chapter 5 ${t}`));
      const q = his?.querySelector(".sent-quote") as HTMLElement | null;
      const b = his?.querySelector(".bubble") as HTMLElement | null;
      return q && b ? { text: q.innerText.replace(/\s+/g, " "), right: Math.round(b.getBoundingClientRect().right - q.getBoundingClientRect().right), above: q.getBoundingClientRect().bottom <= b.getBoundingClientRect().top + 1, oneRow: q.getBoundingClientRect().height < 30 } : null;
    }, tag);
    await p.waitForTimeout(300);
    const at0 = await quoteOf();
    const barGone = await p.evaluate(() => !document.querySelector(".reply-bar"));
    console.log(`  his quote: ${JSON.stringify(at0)}`);
    check(!!at0 && /^▎ Chapters 3 and 4/.test(at0.text) && Math.abs(at0.right) <= 2 && at0.above && at0.oneRow && barGone, "reply: his bubble shows `▎ <excerpt…>` (no author) at once, ending at its right edge; the bar goes");
    await idle();
    const echoed = await quoteOf();
    const stored = await p.evaluate(({ id, t }) => {
      const s = (window as any).__exoApp.transcripts.peek(id).current;
      const m = [...s.messages].reverse().find((m: any) => m.kind === "user" && m.text.includes(`and chapter 5 ${t}`));
      return m ? { text: m.text, replyTo: m.metadata?.replyTo ?? null, messageId: m.metadata?.messageId ?? null } : null;
    }, { id: convId, t: tag });
    console.log(`  stored: ${JSON.stringify(stored)}`);
    await shot("finish-reply-sent");
    check(!!echoed && stored?.replyTo?.author === "agent" && !/Replying to/.test(stored?.text ?? ""), "reply: after the echo the quote stays, the model's reply line never shows");
    // Reply from the menu on his own message, then cancel it (a tap with the keyboard up only dismisses it).
    await p.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await p.waitForTimeout(300);
    await p.evaluate((t) => { const rows = [...document.querySelectorAll(".vrows > .row-user")] as HTMLElement[]; (rows.findLast((r) => r.innerText.includes(`and chapter 5 ${t}`))!.querySelector(".bubble") as HTMLElement).click(); }, tag);
    await p.waitForTimeout(500);
    await p.locator(".action-item", { hasText: "Reply" }).first().click();
    await p.waitForTimeout(400);
    const mine = await p.evaluate(() => (document.querySelector(".reply-bar-text") as HTMLElement | null)?.innerText ?? null);
    console.log(`  own reply bar: ${mine}`);
    check(!!mine && mine.startsWith(`↩ Replying: you: [S-QSILENT] and chapter 5 ${tag}`), "reply: Reply on his own message reads `↩ Replying: you: …`");
    await p.locator(".reply-bar-close").click();
    await p.waitForTimeout(300);
    check(await p.evaluate(() => !document.querySelector(".reply-bar")), "reply: × drops it");
    // After a reload the quote is still on his bubble.
    await p.reload();
    await p.waitForFunction(() => (window as any).__exoApp?.client.status.value === "ready" && (window as any).__exoApp.sidebar.loaded.value, null, { timeout: 40000 });
    await app(`app.openConversation(${JSON.stringify(convId)});`);
    await p.waitForFunction((id) => (window as any).__exoApp.transcripts.peek(id)?.current.loaded, convId, { timeout: 20000 });
    await p.waitForTimeout(1200);
    const reloaded = await quoteOf();
    check(!!reloaded && /Chapters 3 and 4/.test(reloaded.text), "reply: the quote is there after a reload");
  }

  // F31: a cold open places the chat once: the newest rows where they stay, no early spinner.
  {
    await p.reload();
    await p.waitForFunction(() => (window as any).__exoApp?.client.status.value === "ready", null, { timeout: 40000 });
    await app(`app.openConversation(${JSON.stringify(convId)});`);
    const placements: { last: string; bottom: number; spinner: boolean; at: number }[] = [];
    const t0 = Date.now();
    while (Date.now() - t0 < 3500) {
      const f = await p.evaluate(() => {
        const sc = document.querySelector(".transcript.placed") as HTMLElement | null;
        if (!sc) return null;
        const kids = [...sc.querySelectorAll(".vrows > *")].filter((r) => (r as HTMLElement).offsetHeight > 0) as HTMLElement[];
        const last = kids.at(-1);
        if (!last) return null;
        return { last: last.innerText.slice(0, 40), bottom: Math.round(sc.getBoundingClientRect().bottom - last.getBoundingClientRect().bottom), spinner: !!sc.querySelector(".edge-loading") };
      });
      if (f) placements.push({ ...f, at: Date.now() - t0 });
      await p.waitForTimeout(40);
    }
    const final = placements.at(-1);
    const moved = placements.filter((f) => f.last !== final?.last || Math.abs(f.bottom - final!.bottom) > 2);
    console.log(`  open frames: ${placements.length}, placed differently from the final one: ${moved.length}${moved[0] ? ` (first at ${moved[0].at}ms: ${JSON.stringify(moved[0])})` : ""}`);
    check(placements.length > 5 && moved.length === 0, "F31: from its first frame the chat is placed where it stays");
    check(!placements.some((f) => f.spinner && f.at < 500), "F31: no older-history spinner in the first 500 ms");
  }
}

console.log(s.logs.filter((l) => l.includes("pageerror")).join("\n"));
await s.close();
if (failures.length) { console.log(`${failures.length} failed`); process.exit(1); }
