#!/usr/bin/env bun
/**
 * Swipe to reply on native scrolling (swipe-reply.ts): a drag to the left
 * scrolls the pager into its ↩ room past the chat, and only the row under the
 * finger moves. Checks, against a PRIVATE demo daemon behind the dev bridge
 * (never the real daemon: see owner-chat.ts's safety notes), in Chromium with
 * touch emulation (its CDP touches drive real native scrolling, which WebKit's
 * Playwright touches can't):
 *  - no row is a horizontal scroller, in any view. On iOS that alone would keep
 *    a swipe right on a message from leaving the chat; Chromium wouldn't show it;
 *  - a drag left past the threshold moves the row with the pager's scroll, the
 *    page staying put, shows the reply bar and comes back; a short one comes
 *    back and doesn't reply;
 *  - a drag right pages back to the sidebar and never replies: on the agent's
 *    message, on his bubble, beside it and from the screen's left edge;
 *  - a vertical drag over a row scrolls the transcript, not the row.
 * Read-only on the daemon: the reply bar is local; nothing is sent.
 * Seed the demo with build-fixture.ts --quiet-tail 0 (reply rows on screen in every view), and give the
 * bridge a fresh --storage after reseeding: its saved history would show the old messages.
 *
 *   EXO_E2E_CHROMIUM=<chrome> EXO_WEB_URL=http://127.0.0.1:5362/ bun e2e/swipe-native.ts --conv <id>
 */
import { chromium, devices, type CDPSession, type Page } from "playwright-core";

const argv = process.argv.slice(2);
const opt = (name: string, fallback?: string) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : fallback; };
const convId = opt("conv", "1789038000000-pmount")!;
const BASE_URL = process.env.EXO_WEB_URL ?? "http://127.0.0.1:5362/";
const chromePath = process.env.EXO_E2E_CHROMIUM;
if (!chromePath) throw new Error("EXO_E2E_CHROMIUM=<chrome> is required (Chromium's CDP touches drive native scrolling)");

let failed = 0;
const check = (ok: boolean, what: string, detail?: unknown) => {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${what}${detail === undefined ? "" : `  ${JSON.stringify(detail)}`}`);
};

const browser = await chromium.launch({ executablePath: chromePath });
const context = await browser.newContext({ ...devices["iPhone 13"] });
const p: Page = await context.newPage();
await p.goto(`${BASE_URL}?safe=47,34&debug`);
await p.waitForFunction(() => (window as any).__exoApp?.client.status.value === "ready" && (window as any).__exoApp.sidebar.loaded.value, null, { timeout: 40000 });
const openChat = async () => {
  await p.evaluate((c) => { const a = (window as any).__exoApp; a.setView?.("chat"); a.openConversation(c); }, convId);
  await p.waitForFunction((id) => (window as any).__exoApp.transcripts.peek(id)?.current.loaded && (window as any).__exoApp.ui.page.value === "chat", convId, { timeout: 20000 });
  await p.waitForTimeout(1200);
};
await openChat();
const cdp: CDPSession = await context.newCDPSession(p);

/** One finger: down at `from`, moved through `steps` points to `to` every 16 ms, up. Samples `probe` along the way. */
async function drag(from: { x: number; y: number }, to: { x: number; y: number }, probe?: string, steps = 12): Promise<number[]> {
  const samples: number[] = [];
  const at = (x: number, y: number) => [{ x, y, id: 1 }];
  const sample = async () => { if (probe) samples.push(await p.evaluate((s) => eval(s), probe) as number); };
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: at(from.x, from.y) });
  for (let i = 1; i <= steps; i++) {
    await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: at(from.x + ((to.x - from.x) * i) / steps, from.y + ((to.y - from.y) * i) / steps) });
    await p.waitForTimeout(16);
    await sample();
  }
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  return samples;
}

/** How far the pager is into the room; NaN when the page moved, or the marked row isn't pulled just as far. */
const PULL = `(() => { const g = document.querySelector(".pager"), row = document.querySelector("[data-e2e=sent]"); const pull = g.scrollLeft - 2 * g.clientWidth, x = new DOMMatrix(getComputedStyle(row).transform).e; if (document.querySelector(".page-chat").getBoundingClientRect().left !== 0 && pull >= 0) return NaN; return Math.abs(x + pull) <= 1 ? pull : NaN; })()`;
const atRest = () => p.evaluate(() => { const g = document.querySelector(".pager") as HTMLElement; return g.scrollLeft === 2 * g.clientWidth && !document.querySelector(".swipe-pulling"); });

const mark = (sel: string, name: string) => p.evaluate(({ sel, name }) => {
  const t = document.querySelector(".transcript")!.getBoundingClientRect();
  const rows = ([...document.querySelectorAll(sel)] as HTMLElement[]).filter((r) => { const b = r.getBoundingClientRect(); return b.top > t.top + 10 && b.bottom < t.bottom - 10; });
  document.querySelectorAll(`[data-e2e=${name}]`).forEach((r) => r.removeAttribute("data-e2e"));
  const row = rows.at(-1);
  row?.setAttribute("data-e2e", name);
  return !!row;
}, { sel, name });
const rect = (sel: string) => p.evaluate((s) => { const r = document.querySelector(s)!.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }; }, sel);
const page = () => p.evaluate(() => (window as any).__exoApp.ui.page.value as string);
const replyBar = () => p.evaluate(() => (document.querySelector(".reply-bar-text") as HTMLElement | null)?.innerText ?? null);
const dropReply = () => p.evaluate(() => (document.querySelector(".reply-bar-close") as HTMLElement | null)?.click());

// 1. No reply row scrolls sideways, and the pager rests at the chat with 76 px of ↩ room past it.
for (const view of ["messages", "work", "detail", "chat"]) {
  await p.evaluate((v) => (window as any).__exoApp.setView(v), view);
  await p.waitForTimeout(900);
  const r = await p.evaluate(() => {
    const rows = [...document.querySelectorAll(".vrows .row-user[data-key], .vrows .row-sent[data-key]")] as HTMLElement[];
    const pager = document.querySelector(".pager") as HTMLElement;
    return { rows: rows.length, scrollers: rows.filter((x) => /auto|scroll/.test(getComputedStyle(x).overflowX)).length, at: pager.scrollLeft / pager.clientWidth, room: pager.scrollWidth - 3 * pager.clientWidth, page: document.querySelector(".page-chat")!.getBoundingClientRect().left };
  });
  check(r.rows >= 2 && r.scrollers === 0 && r.at === 2 && r.room === 76 && r.page === 0, `layout (${view}): no reply row is a scroller; the pager rests at the chat, 76 px of room past it`, r);
}

// 2. A long drag on the agent's message replies, by scrolling the row; it snaps back.
{
  check(await mark(".vrows .row-sent[data-key]", "sent"), "found an agent message on screen");
  const r = await rect("[data-e2e=sent]");
  const y = r.top + Math.min(r.height / 2, 30);
  const pulls = await drag({ x: r.left + 260, y }, { x: r.left + 150, y }, PULL);
  await p.waitForTimeout(700);
  const back = await atRest();
  const bar = await replyBar();
  check(Math.max(...pulls) >= 60, "reply: the row moves with the pager's scroll, the page stays put", pulls.map(Math.round));
  check(!!bar && (await page()) === "chat", "reply: past the threshold the reply bar shows and the chat stays", bar);
  check(back, "reply: the row and the pager come back");
  await dropReply();
  await p.waitForTimeout(300);
}

// 3. A short drag snaps back without replying.
{
  const r = await rect("[data-e2e=sent]");
  const y = r.top + Math.min(r.height / 2, 30);
  const pulls = await drag({ x: r.left + 260, y }, { x: r.left + 220, y }, PULL, 6);
  await p.waitForTimeout(700);
  const back = await atRest();
  check(!(await replyBar()) && back && Math.max(...pulls) > 0, "short drag: moves, snaps back, no reply", { pulls: pulls.map(Math.round), back });
}

// 4. His bubble replies too; the space beside it pages back.
{
  check(await mark(".vrows .row-user[data-key]", "mine"), "found his message on screen");
  const b = await rect("[data-e2e=mine] .bubble, [data-e2e=mine] .queued-hit");
  const y = b.top + b.height / 2;
  await drag({ x: b.right - 10, y }, { x: b.right - 120, y });
  await p.waitForTimeout(700);
  check(!!(await replyBar()) && (await page()) === "chat", "his bubble: a drag on it replies", await replyBar());
  await dropReply();
  await p.waitForTimeout(300);
  if (b.left > 120) {
    await drag({ x: 60, y }, { x: 300, y }, undefined, 14);
    await p.waitForTimeout(900);
    const pg = await page();
    check(pg === "sidebar" && !(await replyBar()), "beside his bubble: a drag pages back", pg);
    if (pg !== "chat") await openChat();
  } else check(true, "beside his bubble: (bubble too wide to test)");
}

// 5. From the screen's left edge over the agent's message: pages back, never replies.
for (const x of [4, 18]) {
  check(await mark(".vrows .row-sent[data-key]", "sent"), `edge ${x}: found an agent message`);
  const r = await rect("[data-e2e=sent]");
  const y = r.top + Math.min(r.height / 2, 30);
  const hit = await p.evaluate(({ x, y }) => { const e = document.elementFromPoint(x, y) as HTMLElement | null; return e ? `${e.className}` : null; }, { x, y });
  await drag({ x, y }, { x: x + 260, y }, undefined, 14);
  await p.waitForTimeout(900);
  const pg = await page();
  check(pg === "sidebar" && !(await replyBar()), `edge: a drag from x=${x} over the agent's message pages back`, { page: pg, hit });
  if (pg !== "chat") await openChat();
}

// 5b. A drag to the right on a message itself pages back too, and gives up the composer's focus.
for (const [sel, inner, name] of [[".vrows .row-sent[data-key]", "[data-e2e=back]", "the agent's message"], [".vrows .row-user[data-key]", "[data-e2e=back] .bubble, [data-e2e=back] .queued-hit", "his bubble"]] as const) {
  check(await mark(sel, "back"), `right: found ${name}`);
  await p.evaluate(() => (document.querySelector(".page-chat textarea") as HTMLElement | null)?.focus());
  await p.waitForTimeout(400);
  const r = await rect(inner);
  const x = Math.max(r.left + 10, 60), y = r.top + Math.min(r.height / 2, 30);
  const hit = await p.evaluate(({ x, y }) => !!document.elementFromPoint(x, y)?.closest("[data-e2e=back]"), { x, y });
  await drag({ x, y }, { x: Math.min(x + 260, 385), y }, undefined, 14);
  await p.waitForTimeout(900);
  const pg = await page();
  const focus = await p.evaluate(() => document.activeElement?.tagName ?? null);
  check(hit && pg === "sidebar" && !(await replyBar()) && focus !== "TEXTAREA", `right: a drag on ${name} pages back`, { hit, page: pg, x, focus });
  if (pg !== "chat") await openChat();
}

// 6. A vertical drag over a row scrolls the transcript.
{
  check(await mark(".vrows .row-sent[data-key]", "sent"), "found an agent message for the vertical drag");
  const r = await rect("[data-e2e=sent]");
  const before = await p.evaluate(() => document.querySelector(".transcript")!.scrollTop);
  const x = r.left + 120, y = r.top + Math.min(r.height / 2, 30);
  const side = await drag({ x, y }, { x: x + 6, y: y + 220 }, PULL);
  await p.waitForTimeout(700);
  const after = await p.evaluate(() => document.querySelector(".transcript")!.scrollTop);
  check(before - after > 100 && Math.max(...side) === 0 && !(await replyBar()), "vertical: a drag over a row scrolls the transcript, the row stays", { before, after, side: Math.max(...side) });
}

await browser.close();
console.log(failed ? `${failed} FAILED` : "all passed");
process.exit(failed ? 1 : 0);
