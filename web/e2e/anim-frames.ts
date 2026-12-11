/**
 * Frame timings for the chat's element animations (owner report Dec 11: the
 * swipe-to-reply bubble and the composer rising with the keyboard looked
 * ~20 fps while the pager's native swipe was smooth), against a PRIVATE demo
 * daemon through the dev bridge (see owner-chat.ts's header and its safety
 * notes). Read-only: it sends nothing and the swipe is let go short of a reply.
 *
 *   EXO_WEB_URL=http://127.0.0.1:5362/ bun e2e/anim-frames.ts --conv <id> [--cpu 4] [--runs 3] [--json out.json]
 *
 * For each gesture: the rAF frame intervals while it runs (median, p95, frames
 * over 20 ms), and the main thread's work per frame from CDP Performance
 * metrics (layouts, style recalcs, layout/style/script ms). `--cpu` slows the
 * CPU (CDP throttling) to stand in for a busier phone; the per-frame layout and
 * style counts don't depend on it.
 *
 * The keyboard is the shell's `keyboard` event (ShellViewController.report),
 * injected into the bridge as the native shell would send it. The swipe is
 * touch events dispatched in the page every ~8 ms (WebKit has no CDP input).
 *
 * Self-contained (only playwright-core): WebKit by default (run it on a Mac,
 * where Playwright's WebKit runs: the closest harness to the phone's
 * WKWebView), Chromium with EXO_E2E_CHROMIUM=<chrome> (adds the CDP metrics
 * and --cpu).
 */
import { writeFileSync } from "node:fs";
import { chromium, devices, webkit } from "playwright-core";

const argv = process.argv.slice(2);
const opt = (name: string, fallback?: string) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : fallback; };
const convId = opt("conv", "1789038000000-pmount")!;
const cpu = Number(opt("cpu", "4"));
const runs = Number(opt("runs", "3"));
const jsonOut = opt("json");

const BASE_URL = process.env.EXO_WEB_URL ?? "http://127.0.0.1:5362/";
const chromePath = process.env.EXO_E2E_CHROMIUM;
const browser = chromePath ? await chromium.launch({ executablePath: chromePath }) : await webkit.launch();
const context = await browser.newContext({ ...devices["iPhone 13"] });
const p = await context.newPage();
await p.goto(`${BASE_URL}?safe=47,34&debug`);
await p.waitForFunction(() => (window as any).__exoApp?.client.status.value === "ready" && (window as any).__exoApp.sidebar.loaded.value, null, { timeout: 40000 });
await p.evaluate((c) => { const a = (window as any).__exoApp; a.setView?.("chat"); a.openConversation(c); }, convId);
await p.waitForFunction((id) => (window as any).__exoApp.transcripts.peek(id)?.current.loaded, convId, { timeout: 20000 });
await p.waitForTimeout(2500);
const cdp = chromePath ? await context.newCDPSession(p) : null;
await cdp?.send("Performance.enable");
await cdp?.send("Emulation.setCPUThrottlingRate", { rate: cpu });

const METRICS = ["LayoutCount", "RecalcStyleCount", "LayoutDuration", "RecalcStyleDuration", "ScriptDuration", "TaskDuration"] as const;
type M = Record<(typeof METRICS)[number], number>;
const metrics = async (): Promise<M> => {
  if (!cdp) return Object.fromEntries(METRICS.map((n) => [n, 0])) as M;
  const { metrics: list } = await cdp.send("Performance.getMetrics") as { metrics: { name: string; value: number }[] };
  return Object.fromEntries(METRICS.map((n) => [n, list.find((m) => m.name === n)?.value ?? 0])) as M;
};

/** Start recording rAF timestamps in the page. */
const startFrames = () => p.evaluate(() => {
  const w = window as any;
  w.__frames = [];
  w.__recording = true;
  w.__path = [];
  // What the eye follows: the composer's top and a row on screen (the one mid-transcript at the start),
  // read after the frame painted (a MessageChannel task after rAF), so the ResizeObserver's fix-ups are in.
  const t = document.querySelector(".transcript") as HTMLElement;
  const tr = t.getBoundingClientRect();
  const mid = (tr.top + tr.bottom) / 2;
  const rows = [...document.querySelectorAll(".vrows > [data-key]")] as HTMLElement[];
  const key = (rows.find((r) => { const b = r.getBoundingClientRect(); return b.height > 0 && b.bottom > mid; }) ?? rows[rows.length - 1])?.dataset.key ?? "";
  const ch = new MessageChannel();
  ch.port1.onmessage = () => {
    const c = document.querySelector(".chat-page .composer")?.getBoundingClientRect().top ?? 0;
    const r = (document.querySelector(`.vrows > [data-key="${CSS.escape(key)}"]`) as HTMLElement | null)?.getBoundingClientRect().top ?? 0;
    w.__path.push([Math.round(c * 10) / 10, Math.round(r * 10) / 10]);
  };
  const tick = (t: number) => {
    if (!w.__recording) return;
    w.__frames.push(t);
    ch.port2.postMessage(0);
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
});
const stopFrames = () => p.evaluate(() => { const w = window as any; w.__recording = false; return { ts: w.__frames as number[], path: w.__path as [number, number][] }; });

/** Direction reversals and the biggest one-frame step of a position trace (a jump or jitter shows as either). */
function smoothness(xs: number[]): { reversals: number; maxStep: number } {
  let reversals = 0, dir = 0, maxStep = 0;
  for (let i = 1; i < xs.length; i++) {
    const d = xs[i]! - xs[i - 1]!;
    maxStep = Math.max(maxStep, Math.abs(d));
    if (Math.abs(d) < 0.5) continue;
    const sgn = Math.sign(d);
    if (dir && sgn !== dir) reversals++;
    dir = sgn;
  }
  return { reversals, maxStep: Math.round(maxStep) };
}

interface Result { gesture: string; composerReversals: number; composerMaxStep: number; rowReversals: number; rowMaxStep: number; frames: number; medianMs: number; p95Ms: number; over20: number; layoutsPerFrame: number; stylesPerFrame: number; layoutMsPerFrame: number; styleMsPerFrame: number; scriptMsPerFrame: number; taskMsPerFrame: number }

async function measure(gesture: string, run: () => Promise<void>): Promise<Result> {
  const before = await metrics();
  await startFrames();
  await run();
  const { ts, path } = await stopFrames();
  const comp = smoothness(path.map((x) => x[0])), row = smoothness(path.map((x) => x[1]));
  if (process.env.TRACE) console.log(gesture, JSON.stringify(path));
  const after = await metrics();
  const iv = ts.slice(1).map((t, i) => t - ts[i]!).sort((a, b) => a - b);
  const n = Math.max(1, iv.length);
  const d = (k: keyof M) => after[k] - before[k];
  return {
    gesture, composerReversals: comp.reversals, composerMaxStep: comp.maxStep, rowReversals: row.reversals, rowMaxStep: row.maxStep, frames: iv.length,
    medianMs: +(iv[Math.floor(iv.length / 2)] ?? 0).toFixed(1),
    p95Ms: +(iv[Math.floor(iv.length * 0.95)] ?? 0).toFixed(1),
    over20: iv.filter((x) => x > 20).length,
    layoutsPerFrame: +(d("LayoutCount") / n).toFixed(2),
    stylesPerFrame: +(d("RecalcStyleCount") / n).toFixed(2),
    layoutMsPerFrame: +((d("LayoutDuration") * 1000) / n).toFixed(2),
    styleMsPerFrame: +((d("RecalcStyleDuration") * 1000) / n).toFixed(2),
    scriptMsPerFrame: +((d("ScriptDuration") * 1000) / n).toFixed(2),
    taskMsPerFrame: +((d("TaskDuration") * 1000) / n).toFixed(2),
  };
}

const keyboard = (visible: boolean) => p.evaluate((visible) => {
  // As ShellViewController.report sends it: the keyboard's height over the web view, UIKit's duration and curve.
  (window as any).__exoApp.bridge.dispatch([{ type: "keyboard", visible, height: visible ? 336 : 0, duration: 0.35, curve: "cubic-bezier(0.38, 0.7, 0.125, 1)" }]);
}, visible);

/** A rightward drag on his newest bubble, one touchmove every ~8 ms (a 120 Hz touch panel), let go short of replying. */
async function swipeBubble(): Promise<void> {
  const ok = await p.evaluate(() => new Promise<boolean>((done) => {
    const t = document.querySelector(".transcript") as HTMLElement;
    const rows = [...document.querySelectorAll(".vrows > .row-user[data-key]")] as HTMLElement[];
    const tr = t.getBoundingClientRect();
    const row = rows.reverse().find((r) => { const b = r.querySelector(".bubble")!.getBoundingClientRect(); return b.top > tr.top + 10 && b.bottom < tr.bottom - 10; });
    const bubble = row?.querySelector(".bubble") as HTMLElement | undefined;
    if (!bubble) { done(false); return; }
    const b = bubble.getBoundingClientRect();
    const y = b.top + b.height / 2, x0 = b.left + 30;
    // WebKit on a Mac has no Touch constructor: an Event carrying the fields the app reads.
    const fire = (type: string, x: number) => {
      const tp = { identifier: 1, target: bubble, clientX: x, clientY: y, pageX: x, pageY: y, screenX: x, screenY: y };
      const list = type === "touchend" ? [] : [tp];
      const e = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperties(e, { touches: { value: list }, targetTouches: { value: list }, changedTouches: { value: [tp] } });
      bubble.dispatchEvent(e);
    };
    fire("touchstart", x0);
    let i = 0;
    let moved = false;
    const timer = setInterval(() => {
      i++;
      // Out to 50 px (short of the 60 px threshold) and back, smoothly.
      fire("touchmove", x0 + 50 * Math.sin((Math.PI * i) / 60));
      if (i === 30) moved = /translate/.test(row!.style.transform);
      if (i >= 60) { clearInterval(timer); fire("touchend", x0); done(moved); }
    }, 8);
  }));
  if (!ok) throw new Error("the swipe didn't move the row");
  await p.waitForTimeout(300);
}

/** At the newest message (the transcript follows it), or scrolled 400 px up. */
const place = async (bottom: boolean) => {
  await p.evaluate((bottom) => {
    const t = document.querySelector(".transcript") as HTMLElement;
    t.scrollTop = t.scrollHeight;
    if (!bottom) t.scrollTop -= 400;
  }, bottom);
  await p.waitForTimeout(700);
};

const results: Result[] = [];
for (let r = 0; r < runs; r++) {
  for (const bottom of [true, false]) {
    await place(bottom);
    const where = bottom ? "" : "-scrolled";
    results.push(await measure(`keyboard-open${where}`, async () => { await keyboard(true); await p.waitForTimeout(450); }));
    await p.waitForTimeout(400);
    results.push(await measure(`keyboard-close${where}`, async () => { await keyboard(false); await p.waitForTimeout(450); }));
    await p.waitForTimeout(400);
  }
  await place(true);
  results.push(await measure("swipe-reply", swipeBubble));
  await p.waitForTimeout(400);
}
await cdp?.send("Emulation.setCPUThrottlingRate", { rate: 1 });
await browser.close();

const by = new Map<string, Result[]>();
for (const r of results) { const l = by.get(r.gesture) ?? []; l.push(r); by.set(r.gesture, l); }
console.log(`${chromePath ? `chromium, cpu throttle ${cpu}x` : "webkit (no CDP metrics)"}, ${runs} runs each (median of runs)`);
const med = (xs: number[]) => xs.sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;
const summary: Record<string, Record<string, number>> = {};
for (const [g, list] of by) {
  const keys = Object.keys(list[0]!).filter((k) => k !== "gesture") as (keyof Result)[];
  summary[g] = Object.fromEntries(keys.map((k) => [k, med(list.map((x) => x[k] as number))]));
  console.log(`${g.padEnd(15)} ${keys.map((k) => `${k}=${summary[g]![k]}`).join(" ")}`);
}
if (jsonOut) writeFileSync(jsonOut, JSON.stringify({ cpu, runs, summary, results }, null, 2));
