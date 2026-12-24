#!/usr/bin/env bun
/**
 * Swipe to reply on native scrolling (swipe-reply.ts): each reply row is its
 * own horizontal snap scroller. Checks, against a PRIVATE demo daemon behind
 * the dev bridge (never the real daemon: see owner-chat.ts's safety notes),
 * in Chromium with touch emulation (its CDP touches drive real native
 * scrolling, which WebKit's Playwright touches can't):
 *  - the rows lay out exactly as without the scroller, opened at their content;
 *  - a drag left past the threshold moves the row by scrolling (not a transform),
 *    shows the reply bar and snaps back; a short one snaps back and doesn't;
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

// 1. Layout: as without the scrollers, opened at the content, ↩ room to the right only.
{
  const layout = () => p.evaluate(() => ([...document.querySelectorAll(".vrows .row-user[data-key], .vrows .row-sent[data-key]")] as HTMLElement[]).map((r) => {
    const kid = (r.querySelector(".bubble, .queued-hit, .blk-text") as HTMLElement | null)?.getBoundingClientRect();
    return { key: r.dataset.key, top: Math.round(r.getBoundingClientRect().top), kidLeft: Math.round(kid?.left ?? -1), kidRight: Math.round(kid?.right ?? -1), kidW: Math.round(kid?.width ?? -1), kidH: Math.round(kid?.height ?? -1), sl: r.scrollLeft, room: r.scrollWidth - r.clientWidth };
  }));
  for (const view of ["messages", "work", "detail", "chat"]) {
    await p.evaluate((v) => (window as any).__exoApp.setView(v), view);
    await p.waitForTimeout(900);
    const on = await layout();
    const sc = await p.evaluate(() => document.querySelector(".transcript")!.scrollTop);
    await p.evaluate(() => document.querySelector(".transcript")!.classList.remove("swipe-reply"));
    const off = await layout();
    await p.evaluate((sc) => { const t = document.querySelector(".transcript")!; t.classList.add("swipe-reply"); t.scrollTop = sc; }, sc);
    const diffs = on.filter((r, i) => { const o = off[i]!; return r.kidLeft !== o.kidLeft || r.kidRight !== o.kidRight || r.kidW !== o.kidW || r.kidH !== o.kidH || r.top !== o.top; });
    check(on.length >= 2 && diffs.length === 0, `layout (${view}): ${on.length} reply rows sit exactly where they would without the scroller`, diffs.slice(0, 3).map((d) => [d, off[on.indexOf(d)]]));
    check(on.every((r) => r.sl === 0 && r.room === 76), `layout (${view}): each opens at its content with 76 px of ↩ room`, on.filter((r) => r.sl !== 0 || r.room !== 76).slice(0, 3));
  }
}

// 1b. The edge strip adds no scroll room (it once left ~200 px of blank below a short chat), and covers the pane's height.
{
  const r = await p.evaluate(() => {
    const t = document.querySelector(".transcript") as HTMLElement;
    const edge = document.querySelector(".swipe-edge") as HTMLElement;
    const with_ = t.scrollHeight;
    edge.style.display = "none";
    const without = t.scrollHeight;
    edge.style.display = "";
    t.scrollTop = t.scrollHeight;
    const tr = t.getBoundingClientRect();
    return { with_, without, hit: (document.elementFromPoint(4, tr.bottom - 10) as HTMLElement | null)?.className ?? null };
  });
  check(r.with_ === r.without && r.hit === "swipe-edge", "edge strip: no added scroll room; at the bottom it still covers the edge", r);
  await p.waitForTimeout(500);
}

// 2. A long drag on the agent's message replies, by scrolling the row; it snaps back.
{
  check(await mark(".vrows .row-sent[data-key]", "sent"), "found an agent message on screen");
  const r = await rect("[data-e2e=sent]");
  const y = r.top + Math.min(r.height / 2, 30);
  const pulls = await drag({ x: r.left + 260, y }, { x: r.left + 150, y }, `document.querySelector("[data-e2e=sent]").scrollLeft`);
  const transform = await p.evaluate(() => getComputedStyle(document.querySelector("[data-e2e=sent]")!).transform);
  await p.waitForTimeout(700);
  const back = await p.evaluate(() => document.querySelector("[data-e2e=sent]")!.scrollLeft);
  const bar = await replyBar();
  check(Math.max(...pulls) >= 60 && transform === "none", "reply: the row moves by native scroll, not a transform", { pulls: pulls.map(Math.round), transform });
  check(!!bar && (await page()) === "chat", "reply: past the threshold the reply bar shows and the chat stays", bar);
  check(back === 0, "reply: the row snaps back to its content", back);
  await dropReply();
  await p.waitForTimeout(300);
}

// 3. A short drag snaps back without replying.
{
  const r = await rect("[data-e2e=sent]");
  const y = r.top + Math.min(r.height / 2, 30);
  const pulls = await drag({ x: r.left + 260, y }, { x: r.left + 220, y }, `document.querySelector("[data-e2e=sent]").scrollLeft`, 6);
  await p.waitForTimeout(700);
  const back = await p.evaluate(() => document.querySelector("[data-e2e=sent]")!.scrollLeft);
  check(!(await replyBar()) && back === 0 && Math.max(...pulls) > 0, "short drag: moves, snaps back, no reply", { pulls: pulls.map(Math.round), back });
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
  const pulls = await drag({ x, y }, { x: Math.min(x + 260, 385), y }, `document.querySelector("[data-e2e=back]").scrollLeft`, 14);
  await p.waitForTimeout(900);
  const pg = await page();
  const focus = await p.evaluate(() => document.activeElement?.tagName ?? null);
  check(hit && pg === "sidebar" && !(await replyBar()) && Math.max(...pulls) === 0 && focus !== "TEXTAREA", `right: a drag on ${name} pages back`, { hit, page: pg, x, focus });
  if (pg !== "chat") await openChat();
}

// 6. A vertical drag over a row scrolls the transcript.
{
  check(await mark(".vrows .row-sent[data-key]", "sent"), "found an agent message for the vertical drag");
  const r = await rect("[data-e2e=sent]");
  const before = await p.evaluate(() => document.querySelector(".transcript")!.scrollTop);
  const x = r.left + 120, y = r.top + Math.min(r.height / 2, 30);
  const side = await drag({ x, y }, { x: x + 6, y: y + 220 }, `document.querySelector("[data-e2e=sent]").scrollLeft`);
  await p.waitForTimeout(700);
  const after = await p.evaluate(() => document.querySelector(".transcript")!.scrollTop);
  check(before - after > 100 && Math.max(...side) === 0 && !(await replyBar()), "vertical: a drag over a row scrolls the transcript, the row stays", { before, after, side: Math.max(...side) });
}

await browser.close();
console.log(failed ? `${failed} FAILED` : "all passed");
process.exit(failed ? 1 : 0);
