/**
 * Sidebar & organisation e2e (Playwright WebKit, iPhone 13, touch) against the
 * REAL daemon through the dev bridge (`bun run serve:dist`).
 *
 *   bun e2e/sidebar.ts            # read-only: rows, search, long-press menu, drag preview, select mode, themes
 *   bun e2e/sidebar.ts --live     # + mutations, ONLY inside this checkout's phone-app-test folder
 *
 * Live mode creates empty conversations (no model call) and a subfolder inside
 * the phone-app-test folder, records every id in .artifacts/test-state.json for
 * `bun e2e/cleanup.ts --yes`, and never touches anything else (AGENTS.md).
 * Screenshots: web/.artifacts/sidebar/*.png
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "playwright-core";
import { openPhone } from "./browser";
import { ARTIFACTS, ScriptDaemon, TEST_MODEL, loadTestState, newConvId, saveTestState, testFolder } from "./daemon";
import { touchDown, touchMove, touchUp } from "./touch";

const args = new Set(process.argv.slice(2));
const OUT = join(ARTIFACTS, "sidebar");
mkdirSync(OUT, { recursive: true });
const results: { name: string; ok: boolean; detail: string }[] = [];

const closeSheets = async (p: Page) => {
  for (let i = 0; i < 4 && (await p.locator(".overlay").count()); i++) {
    await p.locator(".overlay-backdrop").last().click({ position: { x: 20, y: 20 } });
    await p.waitForTimeout(300);
  }
};

async function check(name: string, f: () => Promise<string>): Promise<void> {
  const t0 = Date.now();
  // Every check starts on the sidebar with no menu, drag, sheet or selection left over.
  await p.evaluate(() => {
    const app = (window as any).__exoApp;
    (document.querySelector(".am-dim") as SVGElement | null)?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    app.sidebarActions.endSelection();
    app.setPage("sidebar");
  }).catch(() => {});
  await closeSheets(p).catch(() => {});
  await p.waitForTimeout(250);
  try {
    results.push({ name, ok: true, detail: `${await f()} (${Date.now() - t0} ms)` });
  } catch (err) {
    results.push({ name, ok: false, detail: err instanceof Error ? err.message : String(err) });
    await p.screenshot({ path: join(OUT, `fail-${results.length}.png`) }).catch(() => {});
  }
  const r = results[results.length - 1]!;
  console.log(`${r.ok ? "✓" : "✗"} ${name} — ${r.detail}`);
}
function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
const appEval = <T>(p: Page, f: string): Promise<T> => p.evaluate(`(() => { const app = window.__exoApp; ${f} })()`) as Promise<T>;
const shot = (p: Page, name: string) => p.screenshot({ path: join(OUT, `${name}.png`) });
const settle = (p: Page) => p.waitForFunction(() => (window as any).__exoApp.sidebar.pending.size === 0, null, { timeout: 15000 });
const reveal = async (p: Page, key: string) => {
  await appEval(p, `app.setPage("sidebar"); app.sidebar.search.value = ""; app.sidebarActions.revealItem(${JSON.stringify(key)});`);
  await p.waitForSelector(`[data-sb-key="${key}"]`, { timeout: 5000 });
  // The pager's own (smooth) scroll to the sidebar would also cancel the press: wait until it has landed.
  await p.waitForFunction(() => {
    const pager = document.querySelector<HTMLElement>(".pager");
    return !!pager && !(window as any).__exoApp.ui.paging.value && Math.abs(pager.scrollLeft - pager.clientWidth) < 1;
  }, null, { timeout: 5000 });
  // Any scroll still running would (correctly) cancel the next long press. WebKit's smooth
  // scrolls (the app's reveal) can sit still and then jump at the end, so wait for the list to
  // be quiet — no scroll event for 700 ms — rather than for two equal scrollTop samples.
  const quiet = (ms: number) => p.waitForFunction((ms) => {
    const w = window as any;
    if (!w.__sbScrollWatch) {
      w.__sbScrollWatch = true;
      w.__sbLastScroll = performance.now();
      document.addEventListener("scroll", (e) => { if ((e.target as Element).classList?.contains("sidebar-list")) w.__sbLastScroll = performance.now(); }, { capture: true, passive: true });
    }
    return performance.now() - w.__sbLastScroll > ms;
  }, ms, { polling: 100, timeout: 8000 });
  await quiet(700);
  // Centre it so nothing (bars, pills) covers the finger.
  await p.evaluate((key) => document.querySelector(`[data-sb-key="${key}"]`)?.scrollIntoView({ block: "center" }), key);
  // Scroll events are dispatched with the next rendering update, which headless WebKit may hold
  // back until the next input (the touchstart): render two frames so they fire now.
  await p.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  await quiet(300);
};

const s = await openPhone("safe=47,34");
const p: Page = s.page;
await p.waitForFunction(() => (window as any).__exoApp?.sidebar.loaded.value, null, { timeout: 30000 });
await appEval(p, `app.setPage("sidebar"); app.settings.update({ theme: "whale" });`);
await p.waitForTimeout(800);

await check("sidebar rows: pinned header, folders, relative times", async () => {
  await shot(p, "01-sidebar");
  const meta = await p.locator(".sb-conv .meta").first().textContent();
  assert(meta && /^(now|\d+ (min|hr|days?|wk|mo|yr)\.? ago) · [\d,]+ messages?/.test(meta), `meta "${meta}"`);
  const folders = await p.locator(".sb-folder").count();
  return `${await p.locator(".vrow").count()} rows in DOM, ${folders} folder rows, meta "${meta}"`;
});

await check("search: debounced, flat results with count, highlight, no-results state", async () => {
  const input = p.locator(".search-field input");
  await input.fill("e");
  await p.waitForTimeout(400);
  const header = await p.locator(".sb-header").first().textContent();
  assert(header?.toLowerCase().includes("search results"), `header ${header}`);
  await shot(p, "02-search");
  await input.fill("zzzz-no-such-chat-zzzz");
  await p.waitForTimeout(400);
  assert(await p.locator(".sidebar-no-results").isVisible(), "no-results state missing");
  await shot(p, "03-search-empty");
  await p.locator(".search-clear").click();
  await p.waitForTimeout(300);
  return `${header?.trim()}`;
});

await check("long press: lift at 0.15 s, menu at 0.6 s with cut-out; dim tap dismisses", async () => {
  // Timing measured in the page (Playwright round trips are slow).
  await p.evaluate(() => {
    const w = window as any;
    w.__lp = { lift: 0, menu: 0 };
    const t0 = performance.now();
    const mo = new MutationObserver(() => {
      if (!w.__lp.lift && document.querySelector(".sb-row.pressing")) w.__lp.lift = performance.now() - t0;
      if (!w.__lp.menu && document.querySelector(".am-menu")) { w.__lp.menu = performance.now() - t0; mo.disconnect(); }
    });
    mo.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["class"] });
    w.__lpStart = t0;
  });
  const pt = await touchDown(p, ".sb-conv", undefined, 0);
  await p.waitForSelector(".am-menu", { timeout: 3000 });
  const lp = await p.evaluate(() => (window as any).__lp as { lift: number; menu: number });
  await touchUp(p, pt);
  await p.waitForSelector(".am-menu", { timeout: 2000 });
  await p.waitForTimeout(250);
  await shot(p, "04-menu");
  const items = await p.locator(".am-item .am-label, .am-quick-label").allTextContents();
  const lifted = await p.locator(".sb-row.lifted").count();
  await p.locator(".am-dim").click({ position: { x: 10, y: 640 } });
  await p.waitForTimeout(300);
  assert(!(await p.locator(".am-overlay").count()), "menu did not close");
  assert(lp.lift >= 140 && lp.lift < 400, `lift at ${lp.lift.toFixed(0)} ms`);
  assert(lp.menu >= 590 && lp.menu < 900, `menu at ${lp.menu.toFixed(0)} ms`);
  assert(lifted === 1, "row not lifted under the menu");
  return `lift ${lp.lift.toFixed(0)} ms, menu ${lp.menu.toFixed(0)} ms; ${items.join(" | ")}`;
});

await check("moving 14 px before recognition cancels the long press", async () => {
  const pt = await touchDown(p, ".sb-conv", undefined, 1);
  await touchMove(p, { x: pt.x, y: pt.y + 30 }, 4, pt);
  await p.waitForTimeout(800);
  await touchUp(p, { x: pt.x, y: pt.y + 30 });
  await p.waitForTimeout(200);
  assert(!(await p.locator(".am-overlay").count()), "menu opened after movement");
  return "no menu";
});

await check("hold + drag shows the floating preview and drop targets (released on the source: no move)", async () => {
  const pt = await touchDown(p, ".sb-conv", undefined, 0);
  await p.waitForTimeout(700);
  await touchMove(p, { x: pt.x, y: pt.y + 70 }, 6, pt);
  await p.waitForSelector(".sb-drag-preview", { timeout: 2000 });
  await shot(p, "05-drag");
  await touchMove(p, pt, 6, { x: pt.x, y: pt.y + 70 });
  const moves = await appEval<number>(p, `return app.sidebar.pending.size;`);
  await touchUp(p, pt);
  await p.waitForTimeout(300);
  assert(!(await p.locator(".sb-drag-preview").count()), "preview stuck");
  assert(moves === 0, "a move was started");
  return "preview shown and dismissed";
});

await check("header … menu and select mode", async () => {
  await p.locator('[aria-label="Sidebar actions"]').click();
  await p.waitForSelector(".am-menu");
  await p.waitForTimeout(250);
  await shot(p, "06-header-menu");
  await p.locator('.am-item:has-text("Select chats")').click();
  await p.waitForSelector(".sb-selectbar");
  await p.locator(".sb-conv").first().click();
  await p.locator(".sb-conv").nth(1).click();
  await p.waitForTimeout(250);
  const n = await appEval<number>(p, `return app.sidebarActions.selection.value.size;`);
  await shot(p, "07-select");
  await p.locator('.sb-bar-text:has-text("Done")').click();
  assert(n === 2, `selected ${n}`);
  return "2 selected via taps, Done exits";
});

await check("perf: re-sent list keeps identity; tree/activity rebuild cost on the real sidebar (PAR-089)", async () => {
  const r = await appEval<{ n: number; resend: number; same: boolean; rows: number; toggle: number; upsert: number }>(p, `
    const sb = app.sidebar;
    const convs = [...sb.authConversations.value.values()].map((c) => ({ ...c }));
    const folders = [...sb.authFolders.value.values()].map((f) => ({ ...f }));
    const before = sb.conversations.value;
    let t = performance.now();
    sb.replaceAll(convs, folders);
    void sb.rows.value; void sb.activity.value; void sb.folderActivity.value;
    const resend = performance.now() - t;
    const same = sb.conversations.value === before;
    const f = folders.find((x) => !sb.expanded.value.has(x.id));
    t = performance.now();
    if (f) sb.toggleFolder(f.id, true);
    const rows = sb.rows.value.length;
    const toggle = performance.now() - t;
    if (f) sb.toggleFolder(f.id, false);
    const c = convs[0];
    t = performance.now();
    sb.apply({ type: "conversation_updated", summary: { ...c, messageCount: c.messageCount } });
    sb.apply({ type: "conversation_updated", summary: { ...c, streaming: !c.streaming } });
    void sb.rows.value; void sb.activity.value; void sb.folderActivity.value;
    const upsert = performance.now() - t;
    sb.apply({ type: "conversation_updated", summary: c });
    return { n: convs.length, resend, same, rows, toggle, upsert };`);
  assert(r.same, "identical list replaced the map");
  assert(r.upsert < 50, `live update rebuild ${r.upsert.toFixed(1)} ms`);
  return `${r.n} chats: identical list ${r.resend.toFixed(1)} ms (identity kept), expand ${r.toggle.toFixed(1)} ms, live update + rebuild ${r.upsert.toFixed(1)} ms`;
});

await check("text size: rows grow with the text at every size, nothing clips, the list stays windowed and fast", async () => {
  const out: string[] = [];
  try {
    for (const step of [-2, 0, 3, 6]) {
      // A flat search ("e") gives thousands of rows; the folder tree is mostly collapsed.
      await appEval(p, `app.settings.update({ textSize: ${step} }); app.sidebar.search.value = "e";`);
      await p.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      await p.waitForTimeout(150);
      const r = await p.evaluate(async () => {
        const list = document.querySelector<HTMLElement>(".sidebar-list")!;
        const clipped: string[] = [];
        const inspect = () => {
          for (const row of document.querySelectorAll<HTMLElement>(".vrow")) {
            const box = row.getBoundingClientRect();
            for (const t of row.querySelectorAll<HTMLElement>(".sb-title, .sb-row .meta, .sb-header span")) {
              const b = t.getBoundingClientRect();
              if (b.height && (b.bottom > box.bottom + 0.5 || b.top < box.top - 0.5)) clipped.push(`${t.className}: ${t.textContent?.slice(0, 20)}`);
            }
          }
        };
        inspect();
        const rowH = document.querySelector<HTMLElement>(".vrow:has(.sb-conv)")?.getBoundingClientRect().height ?? 0;
        // Scroll ~30 screens, rendering each step. Headless WebKit throttles frames, so speed is the
        // main thread's longest stall (a 10 ms interval probe, as in run.ts), not frame spacing.
        const frame = () => new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));
        let maxRows = 0;
        // One untimed pass first: the first visit of rows pays for fonts/emoji and JIT, not the size.
        // Headless WebKit may hold scroll events until the next input: dispatch one per step.
        const scrollBy = async (dy: number) => { list.scrollTop += dy; list.dispatchEvent(new Event("scroll")); await frame(); };
        for (let i = 0; i < 8; i++) await scrollBy(2 * list.clientHeight);
        await scrollBy(-list.scrollTop);
        const lag: number[] = [];
        let expect = performance.now() + 10;
        const probe = setInterval(() => { const now = performance.now(); lag.push(now - expect); expect = now + 10; }, 10);
        let unrendered = 0;
        for (let i = 0; i < 15; i++) {
          await scrollBy(2 * list.clientHeight);
          maxRows = Math.max(maxRows, document.querySelectorAll(".vrow").length);
          // The window follows the scroll: some row covers the middle of the list.
          const mid = list.getBoundingClientRect().top + list.clientHeight / 2;
          if (![...document.querySelectorAll(".vrow")].some((v) => { const b = v.getBoundingClientRect(); return b.top <= mid && b.bottom >= mid; })) unrendered++;
          if (i % 5 === 4) inspect();
        }
        clearInterval(probe);
        list.scrollTop = 0;
        const stalls = lag.slice(2).sort((x, y) => x - y);
        return { clipped, rowH, rows: list.scrollHeight, maxRows, unrendered, worst: stalls.at(-1) ?? 0, p99: stalls[Math.floor(stalls.length * 0.99)] ?? 0 };
      });
      assert(!r.clipped.length, `step ${step}: clipped ${r.clipped.slice(0, 3).join("; ")}`);
      assert(r.maxRows < 80, `step ${step}: ${r.maxRows} rows in DOM`);
      assert(r.unrendered === 0, `step ${step}: ${r.unrendered} scroll steps showed no row`);
      assert(r.worst < 50, `step ${step}: main thread blocked ${r.worst.toFixed(0)} ms while scrolling`);
      assert(r.rows > 20 * 664, `step ${step}: list only ${r.rows}px tall`);
      out.push(`${step}: row ${r.rowH}px, list ${Math.round(r.rows / 1000)}k px, ≤${r.maxRows} rows in DOM, lag p99 ${r.p99.toFixed(0)} / worst ${r.worst.toFixed(0)} ms`);
      if (step === 6) await shot(p, "07b-text-xxl");
    }
  } finally {
    await p.evaluate(() => { const a = (window as any).__exoApp; a.settings.update({ textSize: 0 }); a.sidebar.search.value = ""; return a.flush(); });
  }
  return out.join(" · ");
});

await check("themes: sidebar + menu render in all three", async () => {
  for (const t of ["cerberus", "tonikawa", "whale"]) {
    await appEval(p, `app.settings.update({ theme: ${JSON.stringify(t)} });`);
    await p.waitForTimeout(200);
    await shot(p, `08-theme-${t}`);
    const pt = await touchDown(p, ".sb-conv", undefined, 0);
    await p.waitForTimeout(700);
    await touchUp(p, pt);
    await p.waitForSelector(".am-menu");
    await p.waitForTimeout(250);
    await shot(p, `08-theme-${t}-menu`);
    await p.locator(".am-dim").click({ position: { x: 10, y: 640 } });
    await p.waitForTimeout(250);
  }
  return "3 themes";
});

if (args.has("--live")) {
  const d = new ScriptDaemon();
  const { folders } = await d.bootstrap();
  const folderId = await testFolder(d, folders);
  const record = (id: string) => { const st = loadTestState(); if (!st.conversations.includes(id)) saveTestState({ ...st, conversations: [...st.conversations, id] }); };
  const make = async (title: string) => {
    const convId = newConvId();
    record(convId);
    await d.request({ type: "new_conversation", convId, ...TEST_MODEL, title, folderId }, { accept: (e) => e.type === "conversation_created" });
    return convId;
  };
  const A = await make("sb A");
  const B = await make("sb B");
  const C = await make("sb C");
  await p.waitForFunction((ids) => ids.every((id) => (window as any).__exoApp.sidebar.conversations.value.has(id)), [A, B, C], { timeout: 15000 });
  await appEval(p, `app.sidebar.toggleFolder(${JSON.stringify(folderId)}, true);`);
  const sum = (id: string) => appEval<any>(p, `return app.sidebar.authConversations.value.get(${JSON.stringify(id)});`);
  // Hold until the menu is up, then lift: a busy main thread (multi-MB daemon
  // frames) must not turn a slow long press into a tap.
  const menuOn = async (key: string) => {
    await reveal(p, key);
    const pt = await touchDown(p, `[data-sb-key="${key}"]`);
    await p.waitForSelector(".am-menu", { timeout: 4000 });
    await touchUp(p, pt);
    await p.waitForTimeout(220);
  };
  const holdForDrag = async (key: string) => {
    const pt = await touchDown(p, `[data-sb-key="${key}"]`);
    await p.waitForSelector(".am-menu", { timeout: 4000 });
    return pt;
  };
  const pick = async (label: string) => {
    await p.locator(`.am-item:has-text("${label}"), .am-quick-item:has-text("${label}")`).first().click();
    await p.waitForTimeout(250);
  };

  await check("live: pin / mark / mute from the menu, verified by the daemon", async () => {
    await menuOn(`c:${A}`);
    await pick("Pin");
    await settle(p);
    await menuOn(`c:${B}`);
    await pick("Mark");
    await settle(p);
    await menuOn(`c:${C}`);
    await pick("Mute");
    await settle(p);
    await p.waitForTimeout(400);
    await shot(p, "10-live-pin-mark-mute");
    const [a, b, c] = await Promise.all([sum(A), sum(B), sum(C)]);
    assert(a.pinned && b.marked && c.muted, `daemon state pinned=${a.pinned} marked=${b.marked} muted=${c.muted}`);
    // And back.
    await menuOn(`c:${B}`); await pick("Unmark"); await settle(p);
    await menuOn(`c:${C}`); await pick("Unmute"); await settle(p);
    const [b2, c2] = await Promise.all([sum(B), sum(C)]);
    assert(!b2.marked && !c2.muted, "toggle back failed");
    return "applied and reverted on the daemon";
  });

  await check("live: rename with an emoji mark", async () => {
    await menuOn(`c:${B}`);
    await pick("Rename");
    await p.waitForSelector(".sbs-input");
    await p.locator(".sbs-input").fill("sb B renamed");
    await p.locator('.sbs-mark[aria-label^="urgent"]').click();
    await shot(p, "11-rename-sheet");
    await p.locator('.btn.primary').click();
    await p.waitForFunction((id) => (window as any).__exoApp.sidebar.authConversations.value.get(id)?.title === "🔥 sb B renamed", B, { timeout: 10000 });
    await p.waitForTimeout(300);
    await shot(p, "12-renamed");
    return "🔥 sb B renamed";
  });

  let sub = "";
  await check("live: new subfolder via the prompt; move a chat into it with the picker", async () => {
    await menuOn(`f:${folderId}`);
    await pick("New subfolder");
    await p.waitForSelector(".sbs-input");
    await shot(p, "13-new-subfolder");
    await p.locator(".sbs-input").fill("sb sub");
    await p.locator('.btn.primary:has-text("Create")').click();
    sub = await p.waitForFunction((pid) => [...(window as any).__exoApp.sidebar.authFolders.value.values()].find((f: any) => f.name === "sb sub" && f.parentId === pid)?.id, folderId, { timeout: 15000 }).then((h) => h.jsonValue() as Promise<string>);
    await p.waitForTimeout(300);
    await menuOn(`c:${C}`);
    await pick("Move to folder");
    await p.waitForSelector(".sbs-move");
    await shot(p, "14-move-picker");
    await p.locator(`.sbs-pick:has-text("sb sub")`).click();
    await p.waitForFunction(([id, f]) => (window as any).__exoApp.sidebar.authConversations.value.get(id)?.folderId === f, [C, sub] as const, { timeout: 10000 });
    await settle(p);
    return `subfolder ${sub}; chat moved`;
  });

  await check("live: drag a chat onto a folder row moves it there", async () => {
    await appEval(p, `app.sidebar.toggleFolder(${JSON.stringify(sub)}, false);`);
    await reveal(p, `c:${B}`);
    const from = await holdForDrag(`c:${B}`);
    const to = await p.evaluate((key) => { const r = document.querySelector(`[data-sb-key="${key}"]`)!.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; }, `f:${sub}`);
    await touchMove(p, to, 14, from);
    await p.waitForTimeout(150);
    const targeted = await p.locator(`[data-sb-key="f:${sub}"].drop-target`).count();
    await shot(p, "15-drag-onto-folder");
    if (!targeted) {
      // Safety: never drop onto anything but our own subfolder.
      await touchMove(p, from, 10, to);
      await touchUp(p, from);
      throw new Error("drop target was not our subfolder; cancelled");
    }
    await touchUp(p, to);
    await p.waitForFunction(([id, f]) => (window as any).__exoApp.sidebar.authConversations.value.get(id)?.folderId === f, [B, sub] as const, { timeout: 10000 });
    await settle(p);
    assert(targeted === 1, "folder row not highlighted as the drop target");
    return "moved by drag";
  });

  await check("live: drag to reorder within a folder", async () => {
    // Two unpinned chats in `sub`: B (top) and C. Drag C above B.
    await reveal(p, `c:${C}`);
    const order = () => appEval<string[]>(p, `return app.sidebar.rows.value.filter((r) => r.kind === "conv" && app.sidebar.conversations.peek().get(r.id)?.folderId === ${JSON.stringify(sub)}).map((r) => r.id);`);
    const before = await order();
    const top = before[0]!;
    const moving = before[1]!;
    const from = await holdForDrag(`c:${moving}`);
    const to = await p.evaluate((key) => { const r = document.querySelector(`[data-sb-key="${key}"]`)!.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + 8 }; }, `c:${top}`);
    await touchMove(p, to, 12, from);
    await p.waitForTimeout(120);
    const line = await p.locator(`[data-sb-key="c:${top}"] .sb-drop-line.before`).count();
    await shot(p, "16-drag-reorder");
    if (!line) {
      await touchMove(p, from, 10, to);
      await touchUp(p, from);
      throw new Error("insertion line not on our row; cancelled");
    }
    await touchUp(p, to);
    await settle(p);
    const after = await order();
    assert(line === 1, "no insertion line");
    assert(after[0] === moving, `order ${after.join(",")}`);
    return `${before.join(",")} → ${after.join(",")}`;
  });

  let clone = "";
  await check("live: clone appears next to the source and is revealed", async () => {
    await menuOn(`c:${A}`);
    await pick("Clone");
    // Not an earlier run's clone (recorded already): the new one.
    clone = await p.waitForFunction(([pid, ids]) => [...(window as any).__exoApp.sidebar.authConversations.value.values()].find((c: any) => c.folderId === pid && !ids.includes(c.id) && c.title.includes("sb A"))?.id, [folderId, [A, B, C, ...loadTestState().conversations]] as const, { timeout: 10000 }).then((h) => h.jsonValue() as Promise<string>);
    record(clone);
    const t = await sum(clone);
    return `clone "${t.title}"`;
  });

  await check("live: multi-select delete → snackbar → Undo restores", async () => {
    await reveal(p, `c:${clone}`);
    await appEval(p, `app.sidebarActions.startSelection(); app.sidebarActions.toggleSelected(${JSON.stringify(`c:${clone}`)});`);
    await p.waitForTimeout(300);
    await shot(p, "17-select-one");
    await p.locator('.sb-select-btn:has-text("Delete")').click();
    await p.waitForSelector(".action-item.destructive");
    await shot(p, "18-delete-confirm");
    await p.locator(".action-item.destructive").click();
    await p.waitForSelector(".snackbar");
    await p.waitForFunction((id) => !(window as any).__exoApp.sidebar.authConversations.value.has(id), clone, { timeout: 10000 });
    await shot(p, "19-snackbar");
    await p.locator(".snackbar-action").click();
    await p.waitForFunction((id) => (window as any).__exoApp.sidebar.authConversations.value.has(id), clone, { timeout: 10000 });
    await p.waitForSelector('.snackbar-action:has-text("Redo")');
    await shot(p, "20-restored");
    await p.locator('.sb-bar-text:has-text("Done")').click();
    return "deleted and restored";
  });

  await check("live: folder inspector — rename, pin, mute, instructions save/clear (own subfolder)", async () => {
    await menuOn(`f:${sub}`);
    await pick("Instructions");
    await p.waitForSelector(".sbs-inspector");
    await p.waitForSelector(".sbs-edit-btn", { timeout: 40000 });
    await shot(p, "21-inspector");
    await p.locator(".sbs-edit-btn").click();
    await p.locator(".sbs-textarea").fill("Phone e2e test instructions.");
    await p.locator('.sbs-instructions-edit .btn.primary').click();
    await p.waitForSelector(".sbs-instructions-text", { timeout: 40000 });
    await shot(p, "22-instructions-saved");
    // Read back on the script's own channel (the app's may queue behind multi-MB snapshots).
    const back = await d.request({ type: "load_folder_instructions", folderId: sub }, { timeoutMs: 60000, accept: (e) => e.type === "folder_instructions_loaded" });
    assert(back.text === "Phone e2e test instructions.", `loaded "${back.text}"`);
    await p.locator('.sbs-row:has-text("Mute")').click();
    await p.waitForFunction((id) => (window as any).__exoApp.sidebar.authFolders.value.get(id)?.muted === true, sub, { timeout: 10000 });
    await p.locator('.sbs-row:has-text("Pin")').first().click();
    await p.waitForFunction((id) => (window as any).__exoApp.sidebar.authFolders.value.get(id)?.pinned === true, sub, { timeout: 10000 });
    await p.waitForTimeout(300);
    await shot(p, "23-inspector-muted-pinned");
    // Clear the document again.
    await p.locator(".sbs-edit-btn").click();
    await p.locator(".sbs-textarea").fill("");
    await p.locator('.sbs-instructions-edit .btn.primary').click();
    await p.waitForSelector(".sbs-empty-note", { timeout: 40000 });
    await closeSheets(p);
    await menuOn(`f:${sub}`);
    await pick("Rename");
    await p.locator(".sbs-input").fill("sb sub 2");
    await p.locator('.btn.primary').click();
    await p.waitForFunction((id) => (window as any).__exoApp.sidebar.authFolders.value.get(id)?.name === "sb sub 2", sub, { timeout: 10000 });
    return "saved, read back, cleared; muted, pinned, renamed";
  });

  await check("live: delete folder (keep children) moves its chats up", async () => {
    await menuOn(`f:${sub}`);
    await pick("Delete");
    await p.waitForSelector('.action-item:has-text("keep children")');
    await shot(p, "24-delete-folder");
    await p.locator('.action-item:has-text("keep children")').click();
    await p.waitForFunction((id) => !(window as any).__exoApp.sidebar.authFolders.value.has(id), sub, { timeout: 10000 });
    const [b, c] = await Promise.all([sum(B), sum(C)]);
    assert(b.folderId === folderId && c.folderId === folderId, `children went to ${b.folderId}, ${c.folderId}`);
    return "children kept in the parent folder";
  });

  await check("live: generate title is acknowledged", async () => {
    const ok = await appEval<Promise<boolean>>(p, `return app.sidebarActions.generateTitle(${JSON.stringify(A)});`);
    assert(ok, "generate_title failed");
    return "ack";
  });
  d.close();
}

const errors = s.logs.filter((l) => (l.startsWith("[pageerror]") || l.startsWith("[error]")) && !l.includes("interactive-widget") && !l.includes("ResizeObserver loop"));
await check("no page errors", async () => {
  assert(errors.length === 0, errors.slice(0, 3).join(" | "));
  return "clean console";
});
await s.close();
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
