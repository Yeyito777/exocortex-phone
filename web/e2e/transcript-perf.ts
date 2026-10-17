/**
 * Transcript performance (PAR-341, PAR-348, PAR-349, PAR-164) — no daemon
 * needed (`?bridge=fake`). Serve the app first (`bun run serve:dist` or dev):
 *
 *   EXO_WEB_URL=http://127.0.0.1:5351/ bun e2e/transcript-perf.ts
 *
 * 1. A 2,000-message transcript mounts a bounded number of rows/DOM nodes.
 * 2. Scrolling it end to end (one step per frame) keeps frames under budget,
 *    the mounted window bounded, and visible text moving exactly with the
 *    scroll (virtualisation never jumps).
 * 3. A long streaming turn (1,500 chunks at 60 Hz into markdown/code) never
 *    blocks the main thread > 50 ms and stays pinned to the tail.
 */
import { openPhone } from "./browser";
import { syntheticEntries } from "./synthetic";

const results: { name: string; ok: boolean; detail: string }[] = [];
async function check(name: string, f: () => Promise<string>): Promise<void> {
  try { results.push({ name, ok: true, detail: await f() }); } catch (e) { results.push({ name, ok: false, detail: e instanceof Error ? e.message : String(e) }); }
  const r = results.at(-1)!;
  console.log(`${r.ok ? "✓" : "✗"} ${name} — ${r.detail}`);
}
function assert(c: unknown, m: string): asserts c { if (!c) throw new Error(m); }

const s = await openPhone("bridge=fake&safe=47,34");
const p = s.page;
await p.waitForFunction(() => !!(window as any).__exoApp, null, { timeout: 15000 });
const CONV = "perf-2000";
const entries = syntheticEntries(2000);

await check("2,000-message transcript mounts a bounded window", async () => {
  await p.evaluate(({ id, entries }) => {
    const app = (window as any).__exoApp;
    const store = app.transcripts.get(id);
    store.dispatch({ type: "conversation_loaded", convId: id, provider: "anthropic", model: "claude-opus-5-5", effort: "high", fastMode: false, entries,
      historyStartIndex: 0, historyTotalEntries: entries.length, hasOlderHistory: false, contextTokens: 1000, toolOutputsIncluded: false });
    app.ui.openConvId.value = id;
    app.setPage("chat");
  }, { id: CONV, entries });
  await p.waitForSelector(".transcript.placed", { timeout: 10000 });
  await p.waitForTimeout(800);
  const m = await p.evaluate(() => ({ rows: document.querySelectorAll(".vrows > [data-key]").length, nodes: document.querySelectorAll(".transcript *").length }));
  await s.shot("perf-01-tail");
  assert(m.rows < 120, `${m.rows} rows mounted`);
  assert(m.nodes < 6000, `${m.nodes} DOM nodes in the transcript`);
  return `${m.rows} of 2000 rows mounted, ${m.nodes} transcript DOM nodes`;
});

if (!process.env.SKIP_SCROLL) await check("scrolling the whole transcript stays within the frame budget without jumps", async () => {
  // Headless WebKit throttles requestAnimationFrame (~5 Hz even on a blank page), so frames are
  // driven by a 16 ms timer and each step's main-thread cost is measured: scroll handler, render
  // and a forced style/layout (what the next frame would have to do before painting).
  const r = await p.evaluate(async () => {
    const sc = document.querySelector<HTMLElement>(".transcript")!;
    const costs: number[] = [];
    let maxRows = 0, worstJump = 0, steps = 0;
    const firstVisible = () => {
      const top = sc.getBoundingClientRect().top;
      for (const el of document.querySelectorAll<HTMLElement>(".vrows > [data-key]")) {
        const r = el.getBoundingClientRect();
        if (r.bottom > top + 1) return { key: el.dataset.key!, y: r.top };
      }
      return null;
    };
    const run = async (dir: number, n: number) => {
      let prev = firstVisible();
      while (n-- > 0) {
        const t0 = performance.now();
        // Visible text moves exactly with the scroll: compare with the position right after the last step.
        if (prev) {
          const el = document.querySelector<HTMLElement>(`.vrows > [data-key="${CSS.escape(prev.key)}"]`);
          if (el) worstJump = Math.max(worstJump, Math.abs(el.getBoundingClientRect().top - prev.y));
        }
        const before = sc.scrollTop;
        sc.scrollTop = before + dir * 45;
        sc.dispatchEvent(new Event("scroll"));
        await Promise.resolve(); await Promise.resolve(); // Preact's debounced render
        prev = firstVisible(); // forces style + layout
        costs.push(performance.now() - t0);
        maxRows = Math.max(maxRows, document.querySelectorAll(".vrows > [data-key]").length);
        steps += 1;
        if (dir < 0 ? sc.scrollTop <= 0 : sc.scrollTop + sc.clientHeight >= sc.scrollHeight - 1) break;
        await new Promise((res) => setTimeout(res, 16));
      }
    };
    await run(-1, 20000);
    const atTop = sc.scrollTop;
    await new Promise((res) => setTimeout(res, 400));
    await run(1, 20000);
    const sorted = [...costs].sort((a, b) => b - a);
    return { steps, maxRows, worstJump, atTop, p95: sorted[Math.floor(sorted.length * 0.05)] ?? 0, worst: sorted[0] ?? 0, slow: costs.filter((f) => f > 16).length, avg: costs.reduce((a, b) => a + b, 0) / costs.length, height: sc.scrollHeight };
  });
  await s.shot("perf-02-after-scroll");
  assert(r.maxRows < 160, `window grew to ${r.maxRows} rows`);
  assert(r.worstJump < 1, `visible text jumped ${r.worstJump.toFixed(1)} px between steps`);
  assert(r.p95 < 12, `p95 step cost ${r.p95.toFixed(1)} ms`);
  assert(r.slow <= Math.max(5, r.steps * 0.01), `${r.slow} steps over 16 ms (worst ${r.worst.toFixed(0)} ms)`);
  return `${r.steps} steps over ${Math.round(r.height / 1000)}k px: avg ${r.avg.toFixed(2)} ms, p95 ${r.p95.toFixed(2)} ms, worst ${r.worst.toFixed(1)} ms, ${r.slow} over 16 ms; ≤${r.maxRows} rows mounted; worst jump ${r.worstJump.toFixed(2)} px`;
});

await check("a long streaming turn causes no long tasks and stays pinned", async () => {
  // Back to the tail and follow.
  await p.locator(".jump-latest").click({ force: true }).catch(() => {});
  await p.evaluate(() => { const sc = document.querySelector<HTMLElement>(".transcript")!; sc.scrollTop = sc.scrollHeight; sc.dispatchEvent(new Event("scroll")); });
  await p.waitForTimeout(400);
  const r = await p.evaluate(async (id) => {
    const app = (window as any).__exoApp;
    const store = app.transcripts.get(id);
    const sc = document.querySelector<HTMLElement>(".transcript")!;
    const lag: number[] = [];
    const where: string[] = [];
    let phase = "start";
    let expect = performance.now() + 10;
    const probe = setInterval(() => { const now = performance.now(); const l = now - expect; lag.push(l); if (l > 50) where.push(`${phase}:${Math.round(l)}`); expect = now + 10; }, 10);
    const startedAt = Date.now();
    store.dispatch({ type: "streaming_started", convId: id, startedAt, model: "claude-opus-5-5", provider: "anthropic", snapshotKind: "start" });
    let maxDist = 0;
    const pieces = ["The ", "anchor ", "stays ", "put; ", "**bold** ", "and `code` ", "with math $x^2$ ", "and more.\n\n", "```ts\nconst a = 1;\n", "const b = 2;\n```\n\n", "- item\n", "| a | b |\n|---|---|\n| 1 | 2 |\n\n"];
    for (let i = 0; i < 1500; i++) {
      phase = `chunk ${i}`;
      store.dispatch({ type: "text_chunk", convId: id, text: pieces[i % pieces.length] });
      if (i % 100 === 0) store.dispatch({ type: "tokens_update", convId: id, tokens: i * 3, generationThroughput: { provider: "anthropic", model: "claude-opus-5-5", rates: [70 + (i % 20)] } });
      await new Promise((res) => setTimeout(res, 16));
      if (i > 5 && i % 10 === 0) maxDist = Math.max(maxDist, sc.scrollHeight - sc.clientHeight - sc.scrollTop);
    }
    const len = store.current.pending.blocks.at(-1).text.length;
    phase = "complete";
    store.dispatch({ type: "message_complete", convId: id, startedAt, endedAt: Date.now(), tokens: 4500, blocks: store.current.pending.blocks });
    await new Promise((res) => setTimeout(res, 300));
    clearInterval(probe);
    const g = lag.slice(3).sort((a, b) => b - a);
    return { where: where.join(" "), worst: g[0] ?? 0, over50: g.filter((x) => x > 50).length, maxDist, len, endDist: sc.scrollHeight - sc.clientHeight - sc.scrollTop, rows: document.querySelectorAll(".vrows > [data-key]").length };
  }, CONV);
  await s.shot("perf-03-streamed");
  assert(r.over50 === 0, `main thread blocked > 50 ms ${r.over50} times (worst ${r.worst.toFixed(0)} ms) at ${r.where}`);
  assert(r.endDist <= 1, `not at the tail after completion (${r.endDist.toFixed(1)} px)`);
  assert(r.rows < 160, `${r.rows} rows mounted after streaming`);
  return `${r.len} chars streamed; worst main-thread lag ${r.worst.toFixed(0)} ms; max distance from tail while streaming ${r.maxDist.toFixed(1)} px; ${r.rows} rows mounted`;
});

const errors = s.logs.filter((l) => (l.startsWith("[pageerror]") || l.startsWith("[error]")) && !l.includes("interactive-widget") && !l.includes("ResizeObserver loop"));
await check("no page errors", async () => { assert(!errors.length, errors.slice(0, 3).join(" | ")); return "clean console"; });
await s.close();
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
