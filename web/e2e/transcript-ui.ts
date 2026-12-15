/**
 * Transcript UI + viewport regressions in WebKit (iPhone 13), no daemon
 * (`?bridge=fake`): every block kind renders (screenshots in all three
 * themes and at large text), the reader / code / math / link / message
 * actions work, Find in chat and Export, and the old app's fixed viewport
 * bugs (todo:scroll-position, chat-switch, jump-to-latest, streaming-stability,
 * header-composer, chat-display; Tests/TranscriptViewportRegressionTests).
 *
 *   EXO_WEB_URL=http://127.0.0.1:5351/ bun e2e/transcript-ui.ts
 */
import type { Page } from "playwright-core";
import { openPhone } from "./browser";
import { richEntries } from "./rich";
import { syntheticEntries } from "./synthetic";

const results: { name: string; ok: boolean; detail: string }[] = [];
async function check(name: string, f: () => Promise<string>): Promise<void> {
  try { results.push({ name, ok: true, detail: await f() }); } catch (e) { results.push({ name, ok: false, detail: e instanceof Error ? e.message.split("\n")[0]! : String(e) }); }
  const r = results.at(-1)!;
  console.log(`${r.ok ? "✓" : "✗"} ${name} — ${r.detail}`);
}
function assert(c: unknown, m: string): asserts c { if (!c) throw new Error(m); }

const s = await openPhone("bridge=fake&safe=47,34&debug");
const p: Page = s.page;
if (process.env.EXO_E2E_FOLDED) await p.addInitScript(() => { (window as any).__exoFolded = true; });
await p.waitForFunction(() => !!(window as any).__exoApp, null, { timeout: 15000 });
await p.evaluate(() => {
  const app = (window as any).__exoApp;
  app.daemon.tools.value = new Map([
    ["bash", { name: "bash", label: "$", color: "#d19a66" }],
    ["exo", { name: "exo", label: "Exocortex", color: "#1d9bf0" }],
  ]);
  app.daemon.externalStyles.value = [{ cmd: "gmail", label: "Gmail", color: "#4ddbb7" }];
  // Every block kind and the scroll mechanics are checked with turns unfolded;
  // folding has its own suite (e2e/turn-fold.ts). EXO_E2E_FOLDED=1 runs these folded.
  app.settings.update({ showTurnWork: !(window as any).__exoFolded });
});

/** Show a conversation from the given entries (no daemon round trip). */
async function show(id: string, entries: unknown[], opts: { startIndex?: number; total?: number; hasOlder?: boolean; included?: boolean } = {}) {
  await p.evaluate(({ id, entries, opts }) => {
    const app = (window as any).__exoApp;
    const store = app.transcripts.get(id);
    const n = entries.filter((e: any) => e.type !== "system_instructions").length;
    store.dispatch({ type: "conversation_loaded", convId: id, provider: "anthropic", model: "claude-opus-5-5", effort: "high", fastMode: false, entries,
      historyStartIndex: opts.startIndex ?? 0, historyTotalEntries: opts.total ?? (opts.startIndex ?? 0) + n, hasOlderHistory: !!opts.hasOlder, contextTokens: 1000, toolOutputsIncluded: opts.included ?? true });
    app.ui.openConvId.value = id;
    app.setPage("chat");
  }, { id, entries, opts });
  await p.waitForFunction((id) => document.querySelector(".transcript.placed") && (window as any).__exoApp.ui.openConvId.value === id, id, { timeout: 10000 });
  await p.waitForTimeout(500);
}
const clipboard = () => p.evaluate(() => { const c = (window as any).__exoApp.bridge.calls.filter((c: any) => c.method === "clipboard.writeText"); return c.length ? c[c.length - 1].params.text as string : ""; });
const closeSheets = async () => { await p.evaluate(async () => { for (let i = 0; i < 5; i++) document.querySelector<HTMLElement>(".overlay-backdrop")?.click(); }); await p.waitForTimeout(400); };
const geom = () => p.evaluate(() => {
  const sc = document.querySelector<HTMLElement>(".transcript")!;
  const t = (window as any).__transcript;
  return { top: sc.scrollTop, dist: sc.scrollHeight - sc.clientHeight - sc.scrollTop, follow: t?.follow.current };
});
/** The first visible message row and its offset from the scroller top. */
const anchorY = () => p.evaluate(() => {
  const sc = document.querySelector<HTMLElement>(".transcript")!;
  const top = sc.getBoundingClientRect().top;
  for (const el of document.querySelectorAll<HTMLElement>(".vrows > [data-key]")) {
    const r = el.getBoundingClientRect();
    if (r.top >= top) return { key: el.dataset.key!, y: r.top - top };
  }
  return null;
});
const yOf = (key: string) => p.evaluate((key) => {
  const sc = document.querySelector<HTMLElement>(".transcript")!;
  const el = document.querySelector<HTMLElement>(`.vrows > [data-key="${CSS.escape(key)}"]`);
  return el ? el.getBoundingClientRect().top - sc.getBoundingClientRect().top : null;
}, key);
const userScroll = (dy: number) => p.evaluate((dy) => { const sc = document.querySelector<HTMLElement>(".transcript")!; sc.scrollTop += dy; sc.dispatchEvent(new Event("scroll")); }, dy);


// ── rendering ───────────────────────────────────────────────────────
await check("every block and message kind renders (TUI tool titles/colours, system kinds, metadata)", async () => {
  await show("rich", richEntries());
  const r = await p.evaluate(() => {
    const q = (sel: string) => [...document.querySelectorAll<HTMLElement>(sel)];
    const labels = q(".tool-label").map((l) => `${l.textContent}@${getComputedStyle(l).color}`);
    return {
      labels,
      instructions: q(".instr-label").map((e) => e.textContent).join(),
      file: q(".file-name").map((e) => e.textContent).join(), truncated: q(".file-size .warning-text").length,
      // Notifications shown in full are the automated bubble, with why they are there below (PAR-402).
      automation: q(".row-notification .automation-label").map((e) => e.textContent).join(),
      divider: q(".row-divider").map((e) => e.textContent).join(),
      notices: q(".row-system").length, hidden: q(".row-hidden").length,
      leakedHost: document.querySelector(".vrows")?.textContent?.includes("client host: macbook"),
      metas: q(".meta-line").map((e) => e.textContent),
      err: q(".tool-err").length, more: q(".tool-more").map((e) => e.textContent).join(),
      context: q(".blk-context").length, tasks: q(".task").map((e) => e.getAttribute("aria-label")).join(),
      table: q('[aria-label="Markdown table"]').length, code: q(".code-block .code-lang").map((e) => e.textContent).join(),
    };
  });
  await s.shot("ui-01-rich-tail");
  assert(r.labels.some((l) => l.startsWith("$@rgb(209, 154, 102)")), `bash label/colour: ${r.labels.join(" ")}`);
  assert(r.labels.some((l) => l.startsWith("Gmail@rgb(77, 219, 183)")), `gmail external style: ${r.labels.join(" ")}`);
  assert(r.labels.some((l) => l.startsWith("Claude Docs@")), "MCP server label");
  assert(r.labels.some((l) => l.startsWith("Exocortex@rgb(29, 155, 240)")), "exo label");
  assert(r.instructions === "System Instructions", r.instructions);
  assert(r.file === "Quarterly report.pdf" && r.truncated === 1, `file chip ${r.file}`);
  assert(r.automation.startsWith("⚙ Chrono"), r.automation);
  assert(r.divider === "Compaction finished", r.divider);
  assert(!r.leakedHost, "model-only client host text was mounted");
  assert(r.hidden === 0 && r.notices === 2, `notices ${r.notices}, hidden ${r.hidden}`);
  // Completed responses show their local finish clock, with a date for older days.
  const footer = /^Opus-5\.5 \| \d+\.\d tok\/s \| (?:yesterday |[A-Z][a-z]{2} \d{1,2} (?:\d{4} )?)?\d{1,2}:\d{2}(am|pm)$/;
  assert(r.metas.length === 2 && r.metas.every((line) => footer.test(line!.trim())), `meta: ${r.metas.join(" / ")}`);
  assert(r.err === 1, "ERR badge");
  assert(/… \+\d+ more lines/.test(r.more), `subagent collapse: ${r.more}`);
  assert(r.context === 1 && r.tasks === "Completed task,Incomplete task" && r.table === 1 && r.code === "ts", JSON.stringify(r));
  await p.evaluate(() => { document.querySelector<HTMLElement>(".transcript")!.scrollTop = 0; });
  await p.waitForTimeout(400);
  await s.shot("ui-02-rich-top");
  return `${r.labels.length} tool labels in TUI colours, ${r.metas.length} footers, notices/divider/instructions/file chip/automation ok`;
});

await check("all three themes and large text look right", async () => {
  const shots: string[] = [];
  for (const theme of ["whale", "cerberus", "tonikawa"]) {
    await p.evaluate((t) => (window as any).__exoApp.settings.update({ theme: t }), theme);
    await p.evaluate(() => { const sc = document.querySelector<HTMLElement>(".transcript")!; sc.scrollTop = 900; sc.dispatchEvent(new Event("scroll")); });
    await p.waitForTimeout(400);
    shots.push(await s.shot(`ui-03-theme-${theme}`));
  }
  await p.evaluate(() => (window as any).__exoApp.settings.update({ theme: "whale", textSize: 4 }));
  await p.waitForTimeout(400);
  const fs = await p.evaluate(() => parseFloat(getComputedStyle(document.querySelector(".transcript")!).fontSize));
  await s.shot("ui-04-text-accessibility1");
  await p.evaluate(() => (window as any).__exoApp.settings.update({ textSize: 0 }));
  await p.waitForTimeout(300);
  assert(Math.abs(fs - 14.5 * 1.6) < 0.5, `transcript font ${fs}px at Accessibility 1`);
  return `3 themes + text size ×1.6 (${fs}px)`;
});

// ── actions ─────────────────────────────────────────────────────────
await check("file chip opens the extracted text in the reader; reader find/copy", async () => {
  await p.locator(".file-chip").first().scrollIntoViewIfNeeded();
  await p.locator(".file-chip").first().tap();
  await p.waitForSelector(".reader", { timeout: 3000 });
  const title = await p.locator(".sheet-title").last().textContent();
  await p.locator('.reader-icon[aria-label="Find in text"]').tap();
  await p.locator(".reader-find-input").fill("costs");
  await p.waitForTimeout(400);
  const status = await p.locator(".reader-find-status").textContent();
  await s.shot("ui-05-reader-find");
  await p.locator('.reader-icon[aria-label="Copy full text"]').tap();
  const copied = await clipboard();
  await p.locator(".reader-done").tap();
  await p.waitForTimeout(400);
  assert(title === "Quarterly report.pdf · extracted text", `title ${title}`);
  assert(status === "1/1", `find status ${status}`);
  assert(copied.startsWith("Revenue grew 12%."), `copied ${copied.slice(0, 40)}`);
  assert(!(await p.locator(".reader").count()), "Done did not close");
  return `"${title}", find ${status}, copy ok`;
});

await check("code block Wrap / Copy (complete source) / Open; display math Copy LaTeX; links", async () => {
  const code = p.locator(".code-block").first();
  await code.scrollIntoViewIfNeeded();
  await code.locator('[data-code-action="wrap"]').tap();
  const wrapped = await code.evaluate((e) => e.classList.contains("wrap") && e.querySelector('[data-code-action="wrap"]')!.textContent);
  await code.locator('[data-code-action="copy"]').tap();
  const src = await clipboard();
  await p.locator('[data-math-action="copy"]').first().tap();
  const tex = await clipboard();
  await p.locator('a[data-href]').first().tap();
  const opened = await p.evaluate(() => (window as any).__exoApp.bridge.calls.filter((c: any) => c.method === "shell.openURL").map((c: any) => c.params.url));
  await p.locator('a[data-file]').first().tap();
  await p.waitForTimeout(500);
  const sheet = await p.locator(".file-sheet").count();
  await s.shot("ui-06-file-link-sheet");
  await closeSheets();
  assert(wrapped === "No wrap", `wrap toggle ${wrapped}`);
  assert(src.includes("export function grow") && src.includes("a long trailing comment"), "code copy");
  assert(tex === "\\int_0^1 x^2\\,dx = \\frac{1}{3}", `latex ${tex}`);
  assert(opened.includes("https://example.com/q3"), `openURL ${opened}`);
  assert(sheet === 1, "file link sheet");
  return "wrap, copy, LaTeX, openURL, file link sheet";
});

await check("message actions: tap the metadata line → Copy message / Share / Read in full", async () => {
  await p.locator(".meta-line").first().scrollIntoViewIfNeeded();
  await p.locator(".meta-line").first().tap();
  await p.waitForSelector(".action-item", { timeout: 2000 });
  const items = await p.locator(".action-item .action-label").allTextContents();
  await s.shot("ui-07-message-actions");
  await p.locator(".action-item", { hasText: "Copy message" }).tap();
  await p.waitForTimeout(300);
  const copied = await clipboard();
  // System notice expands to "System notice" with Copy.
  const sys = p.locator(".row-system").first();
  await sys.scrollIntoViewIfNeeded();
  await sys.locator(".sys-head").tap();
  await p.waitForTimeout(300);
  const label = await sys.locator(".sys-label").textContent();
  assert(items.includes("Copy message") && items.includes("Share") && items.includes("Read in full"), items.join());
  assert(copied.includes("## Summary") && copied.includes("Done."), `copied ${copied.slice(0, 60)}`);
  assert(label === "System notice", `${label}`);
  return `${items.join(", ")}; copy ok; system notice expands`;
});

await check("Find in chat jumps to the match and pauses follow; Export opens the transcript", async () => {
  await p.locator('[aria-label="Conversation menu"]').tap();
  await p.locator(".action-item", { hasText: "Find in chat" }).tap();
  await p.locator(".find-input").fill("seasonal");
  await p.waitForTimeout(500);
  const n = await p.locator(".find-hit").count();
  await s.shot("ui-08-find");
  await p.locator(".find-hit").first().tap();
  await p.waitForTimeout(900);
  const g = await geom();
  const visible = await p.evaluate(() => { const sc = document.querySelector(".transcript")!.getBoundingClientRect(); const el = [...document.querySelectorAll("blockquote")].find((b) => b.textContent!.includes("seasonal")); const r = el?.closest("[data-key]")?.getBoundingClientRect(); return !!r && r.bottom > sc.top && r.top < sc.bottom; });
  await p.locator('[aria-label="Conversation menu"]').tap();
  await p.locator(".action-item", { hasText: "Export loaded transcript" }).tap();
  await p.waitForSelector(".reader", { timeout: 3000 });
  const text = await p.locator(".reader-text").textContent();
  await s.shot("ui-09-export");
  await closeSheets();
  assert(n === 1, `${n} hits`);
  assert(!g.follow && visible, `follow ${g.follow}, visible ${visible}`);
  assert(text!.startsWith("SYSTEM INSTRUCTIONS\n") && text!.includes("\n\nUSER\nCan you summarise") && !text!.includes("client host"), text!.slice(0, 80));
  return `1 hit revealed (follow paused); export ${text!.length} chars`;
});

// ── viewport regressions (old app todo files / TranscriptViewportRegressionTests) ──
const big = syntheticEntries(300);

await check("chat switch never shows the previous chat or an unpositioned list (todo:chat-switch)", async () => {
  await p.evaluate(() => { (window as any).__leak = []; });
  await p.evaluate(() => {
    // Watch every animation frame and DOM mutation for rich rows inside a placed transcript after the switch.
    const w = window as any;
    const obs = new MutationObserver(() => {
      const placed = document.querySelector(".transcript.placed");
      if (w.__switching && placed && placed.querySelector('[data-key="instructions"]')) w.__leak.push("rich rows visible");
      const unplaced = document.querySelector(".transcript:not(.placed)");
      if (unplaced && getComputedStyle(unplaced).visibility !== "hidden") w.__leak.push("unpositioned list visible");
    });
    obs.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["class"] });
    w.__obs = obs;
  });
  await p.evaluate(() => { (window as any).__switching = true; });
  await show("big", big);
  const leak = await p.evaluate(() => { const w = window as any; w.__obs.disconnect(); w.__switching = false; return w.__leak as string[]; });
  const g = await geom();
  assert(!leak.length, leak.join(", "));
  assert(g.dist <= 1 && g.follow, `not at the tail: ${JSON.stringify(g)}`);
  return `no flash; opened at the tail (dist ${g.dist.toFixed(1)})`;
});

await check("tail-follow resumes within 12 pt and pauses beyond it (PAR-167)", async () => {
  await userScroll(-10);
  await p.waitForTimeout(100);
  const near = await geom();
  await userScroll(-60);
  await p.waitForTimeout(100);
  const far = await geom();
  await userScroll(60);
  await p.waitForTimeout(100);
  const back = await geom();
  assert(near.follow === true, `10pt from tail should follow (dist ${near.dist})`);
  assert(far.follow === false, "70pt from tail should pause");
  assert(back.follow === true, `back within 12pt should resume (dist ${back.dist})`);
  return `follow at ${near.dist.toFixed(0)}pt, paused at ${far.dist.toFixed(0)}pt, resumed at ${back.dist.toFixed(0)}pt`;
});

await check("streaming while reading above keeps the visible text still (todo:streaming-stability)", async () => {
  await userScroll(-1600);
  await p.waitForTimeout(400);
  const a = (await anchorY())!;
  const moves = await p.evaluate(async ({ key, y0 }) => {
    const app = (window as any).__exoApp;
    const store = app.transcripts.get("big");
    const sc = document.querySelector<HTMLElement>(".transcript")!;
    const yOf = () => { const el = document.querySelector<HTMLElement>(`.vrows > [data-key="${CSS.escape(key)}"]`); return el ? el.getBoundingClientRect().top - sc.getBoundingClientRect().top : NaN; };
    const startedAt = Date.now();
    store.dispatch({ type: "streaming_started", convId: "big", startedAt, model: "claude-opus-5-5", provider: "anthropic", snapshotKind: "start" });
    let worst = 0;
    for (let i = 0; i < 120; i++) {
      store.dispatch({ type: "text_chunk", convId: "big", text: i % 10 === 9 ? "\n\n" : "growing text " });
      if (i === 60) store.dispatch({ type: "user_message", convId: "big", text: "injected steer", startedAt: startedAt + 5 });
      await new Promise((r) => setTimeout(r, 20));
      worst = Math.max(worst, Math.abs(yOf() - y0));
    }
    store.dispatch({ type: "message_complete", convId: "big", startedAt, endedAt: Date.now(), tokens: 10, blocks: store.current.pending.blocks });
    await new Promise((r) => setTimeout(r, 300));
    worst = Math.max(worst, Math.abs(yOf() - y0));
    return worst;
  }, { key: a.key, y0: a.y });
  assert(moves < 0.5, `reader text moved ${moves.toFixed(1)}px`);
  return `anchor ${a.key} moved ${moves.toFixed(2)}px through streaming, an injected turn and completion`;
});

await check("older history prepends with zero jump (todo:scroll-position, PAR-096)", async () => {
  // Window = the newest 200 of 300; prepend the older 100 while reading mid-transcript.
  const newer = big.slice(100);
  await show("paged", newer, { startIndex: 100, total: 300, hasOlder: true });
  await userScroll(-2500);
  await p.waitForTimeout(500);
  const a = (await anchorY())!;
  await p.evaluate((older) => {
    const store = (window as any).__exoApp.transcripts.get("paged");
    store.dispatch({ type: "conversation_history_loaded", convId: "paged", reqId: "x", entries: older, historyStartIndex: 0, historyStartUserIndex: 0, historyEndIndex: 100, historyTotalEntries: 300, hasOlderHistory: false });
  }, big.slice(0, 100));
  await p.waitForTimeout(800);
  const y = await yOf(a.key);
  const loaded = await p.evaluate(() => (window as any).__exoApp.transcripts.get("paged").current.messages.length);
  assert(loaded === 300, `${loaded} messages after prepend`);
  assert(y !== null && Math.abs(y - a.y) < 0.5, `anchor moved ${y === null ? "away" : (y - a.y).toFixed(1)}px`);
  // The prepended rows are reachable: scrolling up reaches the first message.
  for (let i = 0; i < 200; i++) { await userScroll(-1500); if ((await geom()).top <= 0) break; }
  await p.waitForTimeout(600);
  const first = await p.evaluate(() => !!document.querySelector('.vrows > [data-key^="u:"]') && document.querySelector(".edge-label")?.textContent);
  await s.shot("ui-10-paged-top");
  assert(first === "Beginning of conversation", `top: ${first}`);
  return `anchor drift ${(y! - a.y).toFixed(2)}px; reached the beginning`;
});

await check("keyboard show/hide keeps the tail and the reading anchor (PAR-173, todo:header-composer)", async () => {
  const kb = (visible: boolean) => p.evaluate((v) => (window as any).__exoApp.bridge.emit({ type: "keyboard", visible: v, height: v ? 336 : 0, duration: 0, curve: "linear" }), visible);
  await p.locator(".jump-latest").evaluate((b: HTMLElement) => b.click());
  await p.waitForTimeout(400);
  await kb(true);
  await p.waitForTimeout(500);
  const tail = await geom();
  await kb(false);
  await p.waitForTimeout(500);
  await userScroll(-900);
  await p.waitForTimeout(400);
  const a = (await anchorY())!;
  await kb(true);
  await p.waitForTimeout(500);
  const y1 = await yOf(a.key);
  await kb(false);
  await p.waitForTimeout(500);
  const y2 = await yOf(a.key);
  assert(tail.dist <= 1, `keyboard at the tail left ${tail.dist.toFixed(1)}px`);
  assert(y1 !== null && y2 !== null && Math.abs(y1 - a.y) < 0.5 && Math.abs(y2 - a.y) < 0.5, `anchor moved ${y1! - a.y} / ${y2! - a.y}`);
  return "tail kept; anchor moved 0px on show and hide";
});

await check("jump to latest wins over momentum and is never replayed on the next chat (todo:jump-to-latest)", async () => {
  await userScroll(-200);
  const far = await geom();
  await p.waitForSelector(".jump-latest.shown", { timeout: 3000 }).catch(() => { throw new Error(`jump button hidden at ${JSON.stringify(far)}`); });
  // Simulated user momentum (scroll events moving up) in flight while the button is tapped. Like
  // WebKit's native momentum, it is cancelled when the scroller's overflow is toggled.
  await p.evaluate(() => {
    const sc = document.querySelector<HTMLElement>(".transcript")!;
    let n = 0;
    (window as any).__momentum = setInterval(() => { if (n++ > 6 || sc.style.overflowY === "hidden") return clearInterval((window as any).__momentum); sc.scrollTop -= 30; sc.dispatchEvent(new Event("scroll")); }, 16);
  });
  await p.waitForTimeout(40);
  const shown = await p.locator(".jump-latest.shown").count();
  await p.locator(".jump-latest").evaluate((b: HTMLElement) => b.click());
  await p.waitForTimeout(500);
  const g = await geom();
  const label = await p.locator(".jump-latest").getAttribute("aria-label");
  // A fresh chat opens at its tail by placement, not by a replayed jump.
  await show("rich-fresh", richEntries());
  const r = await geom();
  assert(shown === 1, "jump button not shown while far from the tail");
  assert(g.follow && g.dist <= 1, `after jump: ${JSON.stringify(g)}`);
  assert(label === "Jump to latest message", `${label}`);
  assert(r.follow && r.dist <= 1, `next chat: ${JSON.stringify(r)}`);
  return `landed at the tail (dist ${g.dist.toFixed(1)}), follow restored`;
});

await check("reading position is restored on reopen (PAR-104)", async () => {
  await show("big", big);
  await userScroll(-1300);
  await p.waitForTimeout(700);
  const a = (await anchorY())!;
  await show("rich", richEntries());
  await show("big", big);
  const y = await yOf(a.key);
  assert(y !== null && Math.abs(y - a.y) < 1, `restored at ${y} instead of ${a.y}`);
  return `anchor ${a.key} restored within ${Math.abs(y! - a.y).toFixed(2)}px`;
});

await check("selecting text pauses tail-follow (PAR-141)", async () => {
  await p.locator(".jump-latest").evaluate((b: HTMLElement) => b.click()).catch(() => {});
  await p.evaluate(() => { const sc = document.querySelector<HTMLElement>(".transcript")!; sc.scrollTop = sc.scrollHeight; sc.dispatchEvent(new Event("scroll")); });
  await p.waitForTimeout(300);
  const paused = await p.evaluate(async () => {
    const el = [...document.querySelectorAll<HTMLElement>(".blk-text p")].at(-1)!;
    const r = new Range(); r.selectNodeContents(el);
    getSelection()!.removeAllRanges(); getSelection()!.addRange(r);
    await new Promise((res) => setTimeout(res, 100));
    const f = (window as any).__transcript.follow.current;
    getSelection()!.removeAllRanges();
    return f;
  });
  assert(paused === false, "follow still on after selecting");
  return "follow paused by the selection";
});

await check("an unread chat opens at the start of its latest long response (PAR-105)", async () => {
  const long = [...big.slice(0, 20), { type: "user", text: "Explain everything", metadata: { startedAt: 1_799_000_000_000, endedAt: 1_799_000_000_000, model: "m", tokens: 0 } },
    { type: "ai", blocks: [{ type: "text", text: Array.from({ length: 60 }, (_, i) => `Paragraph ${i} of a long answer.`).join("\n\n") }], metadata: { startedAt: 1_799_000_001_000, endedAt: 1_799_000_090_000, model: "claude-opus-5-5", tokens: 9 } }];
  await p.evaluate(() => {
    const app = (window as any).__exoApp;
    app.sidebar.upsert({ id: "unread", provider: "anthropic", model: "claude-opus-5-5", effort: "high", fastMode: false, createdAt: 1, updatedAt: 2, messageCount: 22, title: "Unread", marked: false, pinned: false, streaming: false, unread: true, sortOrder: 0, folderId: null });
  });
  await show("unread", long);
  const y = await yOf("a:1799000001000");
  await s.shot("ui-11-unread-open");
  assert(y !== null && Math.abs(y - 8) < 2, `latest response at ${y}`);
  return `latest response starts ${y!.toFixed(1)}px below the top`;
});

const errors = s.logs.filter((l) => (l.startsWith("[pageerror]") || l.startsWith("[error]")) && !l.includes("interactive-widget") && !l.includes("ResizeObserver loop") && !/Failed to load resource|daemon|ConnectionLost|timed out/i.test(l));
await check("no page errors", async () => { assert(!errors.length, errors.slice(0, 3).join(" | ")); return "clean console"; });
await s.close();
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
