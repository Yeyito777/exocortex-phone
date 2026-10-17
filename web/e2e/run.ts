/**
 * End-to-end checks in Playwright WebKit (iPhone 13 profile) against the REAL
 * daemon through the dev bridge. Start the bridge first:
 *
 *   bun run build && bun run serve:dist      # terminal 1 (or `bun run dev` + EXO_WEB_URL=http://127.0.0.1:5173/)
 *   bun run e2e [--live] [--reconnect]      # terminal 2
 *
 * Read-only by default. `--live` sends one short prompt (cheapest model) in a
 * conversation inside the `phone-app-test` folder this checkout created
 * (AGENTS.md safety rules); `--reconnect` additionally drops SSH mid-stream.
 * Clean up with `bun e2e/cleanup.ts`. Screenshots: web/.artifacts/e2e-*.png
 */
import type { Page } from "playwright-core";
import { BASE_URL, openPhone } from "./browser";
import { ScriptDaemon, TEST_MODEL, loadTestState, newConvId, saveTestState, testFolder } from "./daemon";

const args = new Set(process.argv.slice(2));
const results: { name: string; ok: boolean; detail: string }[] = [];

async function check(name: string, f: () => Promise<string>): Promise<void> {
  const t0 = Date.now();
  try {
    const detail = await f();
    results.push({ name, ok: true, detail: `${detail} (${Date.now() - t0} ms)` });
  } catch (err) {
    results.push({ name, ok: false, detail: err instanceof Error ? err.message : String(err) });
  }
  const r = results[results.length - 1]!;
  console.log(`${r.ok ? "✓" : "✗"} ${name} — ${r.detail}`);
}

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

const appEval = <T>(p: Page, f: string): Promise<T> => p.evaluate(`(() => { const app = window.__exoApp; ${f} })()`) as Promise<T>;

/** Ensure a test conversation exists (create one with a 1-line exchange if --live). */
async function ensureTestConversation(): Promise<string | null> {
  const st = loadTestState();
  if (st.conversations.length) return st.conversations[0]!;
  if (!args.has("--live")) return null;
  const d = new ScriptDaemon();
  const { folders } = await d.bootstrap();
  const folderId = await testFolder(d, folders);
  const convId = newConvId();
  const latest = loadTestState();
  saveTestState({ ...latest, conversations: [...latest.conversations, convId] });
  const startedAt = Date.now();
  await d.request({ type: "new_conversation", convId, ...TEST_MODEL, title: "pending", folderId, initialMessage: { text: "Reply with one word: ok", startedAt } }, { accept: (e) => e.type === "conversation_created" });
  await d.waitFor((e) => e.convId === convId && e.type === "streaming_stopped", 60000).catch(() => {});
  d.close();
  return convId;
}

const s = await openPhone("safe=47,34");
const p = s.page;
const testConv = await ensureTestConversation();

await check("sidebar loads from the real daemon", async () => {
  await p.waitForSelector(".sb-row", { timeout: 20000 });
  await p.waitForFunction(() => (window as any).__exoApp?.sidebar.loaded.value, null, { timeout: 20000 });
  const n = await appEval<number>(p, "return app.sidebar.conversations.value.size;");
  await appEval(p, `app.setPage("sidebar");`);
  await p.waitForTimeout(700);
  await s.shot("e2e-01-sidebar");
  assert(n > 0, "no conversations");
  return `${n} conversations, ${await p.locator(".vrow").count()} rows in DOM (virtualised)`;
});

if (testConv) {
  await check("open a conversation", async () => {
    await appEval(p, `app.openConversation(${JSON.stringify(testConv)});`);
    await p.waitForSelector(".row-user", { timeout: 20000 });
    await p.waitForFunction((id) => (window as any).__exoApp.transcripts.peek(id)?.current.loaded, testConv, { timeout: 20000 });
    await p.waitForTimeout(600);
    await s.shot("e2e-02-chat");
    const n = await p.locator(".row-user, .row-assistant").count();
    assert(n >= 2, `only ${n} rows`);
    return `${n} message rows`;
  });
}

await check("history paging keeps the reading position (largest chat)", async () => {
  const id = await appEval<string>(p, `
    let best = null; for (const c of app.sidebar.conversations.value.values()) if (!c.unread && !c.streaming && (!best || c.messageCount > best.messageCount)) best = c;
    app.openConversation(best.id); return best.id;`);
  await p.waitForFunction((cid) => (window as any).__exoApp.transcripts.peek(cid)?.current.loaded, id, { timeout: 30000 });
  await p.waitForTimeout(1200);
  let pages = 0;
  let worstJump = 0;
  for (let i = 0; i < 6; i++) {
    const before = await p.evaluate(() => {
      const sc = document.querySelector<HTMLElement>(".transcript")!;
      sc.scrollTop = Math.min(sc.scrollTop, 200); // near the top: triggers a page
      sc.dispatchEvent(new Event("scroll"));
      return null;
    });
    void before;
    await p.waitForTimeout(250);
    const probe = await p.evaluate(() => {
      const sc = document.querySelector<HTMLElement>(".transcript")!;
      const top = sc.getBoundingClientRect().top;
      const el = [...document.querySelectorAll<HTMLElement>(".transcript-content > [data-key]")]
        .find((e) => e.getBoundingClientRect().bottom > top + 1 && !e.dataset.key!.startsWith("__") && e.dataset.key !== "instructions")!;
      return { key: el.dataset.key!, y: el.getBoundingClientRect().top - top, start: (window as any).__exoApp.transcripts.peek((window as any).__exoApp.ui.openConvId.value).current.window.startIndex };
    });
    await p.waitForFunction((start) => {
      const app = (window as any).__exoApp;
      const st = app.transcripts.peek(app.ui.openConvId.value).current;
      return st.window.startIndex !== start || !st.window.hasOlder;
    }, probe.start, { timeout: 20000 }).catch(() => {});
    await p.waitForTimeout(600);
    const after = await p.evaluate((key) => {
      const sc = document.querySelector<HTMLElement>(".transcript")!;
      const el = document.querySelector<HTMLElement>(`[data-key="${CSS.escape(key)}"]`);
      const app = (window as any).__exoApp;
      return { y: el ? el.getBoundingClientRect().top - sc.getBoundingClientRect().top : null, start: app.transcripts.peek(app.ui.openConvId.value).current.window.startIndex };
    }, probe.key);
    if (after.start !== probe.start) pages += 1;
    assert(after.y !== null, "anchor row disappeared");
    worstJump = Math.max(worstJump, Math.abs(after.y - probe.y));
  }
  await s.shot("e2e-03-paged");
  assert(pages > 0, "no older page loaded");
  assert(worstJump < 2, `reading position jumped ${worstJump.toFixed(1)} px`);
  return `${pages} pages prepended, worst anchor drift ${worstJump.toFixed(2)} px`;
});

if (args.has("--live") && testConv) {
  await check("send + stream in the test conversation (no long tasks)", async () => {
    await appEval(p, `app.openConversation(${JSON.stringify(testConv)});`);
    await p.waitForFunction((id) => (window as any).__exoApp.transcripts.peek(id)?.current.loaded, testConv, { timeout: 20000 });
    await p.evaluate(() => {
      const w = window as any; w.__lag = []; let expect = performance.now() + 10;
      w.__probe = setInterval(() => { const now = performance.now(); w.__lag.push(now - expect); expect = now + 10; }, 10);
    });
    const n0 = await p.locator(".row-assistant").count();
    await p.locator(".composer textarea").fill(args.has("--reconnect") ? "Count from 1 to 1200, one number per line, nothing else." : "In 3 short sentences, what do whales eat? Use **bold** once.");
    await p.locator(".cbtn.send").click();
    await p.waitForSelector(".row-assistant.live", { timeout: 30000 });
    // Short replies can finish within a frame or two: either catch it live or completed.
    await p.waitForFunction((n0) => !!document.querySelector(".row-assistant.live .blk-text") || document.querySelectorAll(".row-assistant:not(.live)").length > n0, n0, { timeout: 60000 });
    await s.shot("e2e-04-streaming");
    if (args.has("--reconnect")) {
      await fetch(new URL("/__dev/drop", BASE_URL), { method: "POST" });
      await p.waitForFunction(() => (window as any).__exoApp.client.status.value !== "ready", null, { timeout: 5000 });
      await p.waitForFunction(() => (window as any).__exoApp.client.status.value === "ready", null, { timeout: 20000 });
    }
    await p.waitForFunction(() => !document.querySelector(".row-assistant.live"), null, { timeout: 120000 });
    await p.waitForTimeout(800);
    await s.shot("e2e-05-complete");
    const lag = await p.evaluate(() => { const w = window as any; clearInterval(w.__probe); const g = (w.__lag as number[]).slice(2).sort((a, b) => b - a); return { worst: Math.round(g[0] ?? 0), p99: Math.round(g[Math.floor(g.length * 0.01)] ?? 0), over50: g.filter((x) => x > 50).length }; });
    const n1 = await p.locator(".row-assistant").count();
    assert(n1 > n0, "no new assistant message");
    assert(lag.over50 <= 1, `main thread blocked >50 ms ${lag.over50} times (worst ${lag.worst} ms)`);
    return `streamed + completed${args.has("--reconnect") ? " across an SSH drop" : ""}; main-thread lag worst ${lag.worst} ms, p99 ${lag.p99} ms`;
  });
}

if (args.has("--live")) {
  await check("new chat from the phone-app-test folder row", async () => {
    const folderId = loadTestState().folderId;
    assert(folderId, "no phone-app-test folder recorded");
    // Cheapest/fastest model for live tests (AGENTS.md), via the new-chat model selection.
    await appEval(p, `app.ui.newChatModel.value = ${JSON.stringify(TEST_MODEL)}; app.setPage("sidebar"); app.sidebar.search.value = "";`);
    await p.waitForTimeout(700);
    await p.locator(`.sb-folder:has-text("phone-app-test") .sb-folder-new`).click();
    await p.waitForTimeout(700);
    await p.locator(".composer textarea").fill("Reply with exactly: pong");
    await p.locator(".cbtn.send").click();
    const id = await p.waitForFunction(() => (window as any).__exoApp.ui.openConvId.value, null, { timeout: 5000 }).then((h) => h.jsonValue() as Promise<string>);
    const st = loadTestState();
    saveTestState({ ...st, conversations: [...st.conversations, id] }); // for cleanup
    await p.waitForSelector(".row-assistant:not(.live)", { timeout: 60000 });
    const sum = await appEval<{ folderId: string; title: string }>(p, `return app.sidebar.conversations.value.get(${JSON.stringify(id)});`);
    await appEval(p, `app.setPage("sidebar");`);
    await p.waitForTimeout(800);
    await s.shot("e2e-05b-new-chat-sidebar");
    assert(sum.folderId === folderId, `created in ${sum.folderId}`);
    assert((sum as { model?: string }).model === TEST_MODEL.model, `created with ${(sum as { model?: string }).model}`);
    return `created ${id} in the folder, title "${sum.title}"`;
  });
}

await check("composer geometry, keyboard clearance and caret (PAR-176/179/181)", async () => {
  await appEval(p, `app.openConversation(null, { folderId: null });`);
  await p.waitForTimeout(800);
  const vh = await p.evaluate(() => innerHeight), sab = 34;
  const rest = await p.evaluate(() => { const r = document.querySelector(".composer")!.getBoundingClientRect(); return { bottom: r.bottom, height: r.height, left: r.left, radius: getComputedStyle(document.querySelector(".composer")!).borderTopLeftRadius }; });
  assert(Math.abs(rest.bottom - (vh - sab - 8)) < 1, `resting bottom ${rest.bottom}, want ${vh - sab - 8}`);
  assert(rest.height >= 52 && Math.abs(rest.left - 12) < 1 && rest.radius === "26px", `island ${JSON.stringify(rest)}`);
  const ta = p.locator(".composer textarea");
  await ta.focus();
  const focusedH = await p.evaluate(() => document.querySelector(".composer")!.getBoundingClientRect().height);
  assert(Math.abs(focusedH - rest.height) < 0.5, "focus changed the island geometry");
  await fetch(new URL("/__dev/keyboard?height=336", BASE_URL), { method: "POST" });
  // Measure after the keyboard transition has finished, not at a fixed delay: headless WebKit
  // renders at ~5 fps, so a sample 500 ms in can still show the curve's last ~1 px (321 vs 320).
  await p.waitForFunction(() => getComputedStyle(document.documentElement).getPropertyValue("--kb").trim() === "336px", null, { timeout: 3000 });
  const kbBottom = await p.evaluate(async () => {
    await Promise.all(document.getAnimations().filter((a) => a instanceof CSSTransition).map((a) => a.finished.catch(() => {})));
    return document.querySelector(".composer")!.getBoundingClientRect().bottom;
  });
  assert(Math.abs(kbBottom - (vh - 336 - 8)) < 1, `keyboard bottom ${kbBottom}, want ${vh - 336 - 8}`);
  for (let i = 1; i <= 16; i++) await ta.pressSequentially(`${i}. item${i < 16 ? "\n" : ""}`, { delay: 0 });
  await p.waitForTimeout(200);
  const caret = await p.evaluate(() => { const t = document.querySelector<HTMLTextAreaElement>(".composer textarea")!; return { lines: t.value.split("\n").length, atEnd: t.scrollTop + t.clientHeight >= t.scrollHeight - 2, h: document.querySelector(".composer")!.getBoundingClientRect().height }; });
  await s.shot("e2e-08-composer-16-lines");
  await ta.fill("");
  await ta.blur();
  await fetch(new URL("/__dev/keyboard?height=0", BASE_URL), { method: "POST" });
  await appEval(p, `app.drafts.clear(app.currentDraftId());`);
  assert(caret.lines === 16 && caret.atEnd, `caret hidden after 16 lines ${JSON.stringify(caret)}`);
  assert(caret.h < 200, `editor grew past 6 lines (${caret.h}px)`);
  return `rest bottom ${rest.bottom}, keyboard bottom ${kbBottom}, 16 lines → island ${Math.round(caret.h)}px with caret visible`;
});

await check("hot update applies when idle and lands in place", async () => {
  await appEval(p, `app.setPage("chat");`);
  await p.waitForTimeout(500);
  const before = await appEval<{ page: string; open: string }>(p, `return { page: app.ui.page.value, open: app.ui.openConvId.value };`);
  const version = `29990101.000000-e2e${Date.now() % 1000}`;
  let navigated = false;
  p.once("framenavigated", () => { navigated = true; });
  // Focused composer = not idle: a normal release waits behind the chip…
  await p.locator(".composer textarea").focus();
  await appEval(p, `app.lastTypedAt = 0;`);
  await fetch(new URL(`/__dev/stage?version=${version}&notes=e2e`, BASE_URL), { method: "POST" });
  await p.waitForSelector(".update-chip", { timeout: 5000 });
  await p.waitForTimeout(2000);
  assert(!navigated, "applied while the composer was focused");
  await s.shot("e2e-06-update-chip");
  // …and applies as soon as the app is idle.
  await p.locator(".composer textarea").blur();
  await p.waitForFunction((v) => (window as any).__exoApp?.updates.status.value?.current.version === v, version, { timeout: 15000 });
  const after = await appEval<{ page: string; open: string }>(p, `return { page: app.ui.page.value, open: app.ui.openConvId.value };`);
  assert(navigated, "page did not reload");
  assert(after.page === before.page && after.open === before.open, `landed on ${JSON.stringify(after)} instead of ${JSON.stringify(before)}`);
  return `reloaded into ${version} on the same page/chat`;
});

await check("settings + themes render", async () => {
  await appEval(p, `app.setPage("settings");`);
  await p.waitForTimeout(800);
  await s.shot("e2e-07-settings");
  for (const t of ["cerberus", "tonikawa", "whale"]) {
    await appEval(p, `app.settings.update({ theme: ${JSON.stringify(t)} });`);
    await p.waitForTimeout(150);
    const bg = await p.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--app-background").trim());
    assert(bg, "no theme variables");
  }
  return "3 themes applied";
});

const errors = s.logs.filter((l) => (l.startsWith("[pageerror]") || l.startsWith("[error]")) && !l.includes("interactive-widget") && !l.includes("ResizeObserver loop"));
await check("no page errors", async () => {
  assert(errors.length === 0, errors.slice(0, 3).join(" | "));
  return "clean console";
});

await s.close();
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
