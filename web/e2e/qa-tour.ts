/**
 * QA screenshot walkthrough (Playwright WebKit, iPhone 13, touch) of every
 * screen, sheet and menu in all three themes, against the real daemon through
 * the dev bridge. Read-only: the only conversations it opens are the ones this
 * checkout created in phone-app-test (`.artifacts/test-state.json`), so no
 * unread mark is cleared. Screenshots: web/.artifacts/<out>/<theme>-NN-*.png
 * (default out: qa). Every screen is also audited for touch targets under
 * 44pt (e2e/touch-targets.ts); the list is written to <out>/touch-targets.txt.
 *
 *   EXO_WEB_URL=http://127.0.0.1:<bridge>/ bun e2e/qa-tour.ts [--theme=whale] [--text=6] [--out=polish/xxl]
 *
 * --text is the text-size step relative to Default (-2 … 6; 6 = Accessibility 3).
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "playwright-core";
import { BASE_URL, openPhone } from "./browser";
import { ARTIFACTS, loadTestState } from "./daemon";
import { touchDown, touchUp } from "./touch";
import { smallTargets } from "./touch-targets";

const arg = (name: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const OUT = join(ARTIFACTS, arg("out") ?? "qa");
mkdirSync(OUT, { recursive: true });
const textStep = Number(arg("text") ?? 0);
const only = arg("theme");
const themes = only ? [only] : ["whale", "cerberus", "tonikawa"];
const st = loadTestState();
if (!st.conversations.length) throw new Error("no test conversations: run the --live suites first");

const s = await openPhone();
const p = s.page;
const app = (js: string) => p.evaluate(`(() => { const app = window.__exoApp; ${js} })()`);
await p.waitForFunction(() => (window as any).__exoApp?.client.status.value === "ready", null, { timeout: 30000 });
const issues: string[] = [];
s.page.on("pageerror", (e) => issues.push(`pageerror: ${e.message}`));
const targets: string[] = [];
await app(`app.settings.update({ textSize: ${textStep} });`);

async function closeSheets(page: Page) {
  for (let i = 0; i < 5 && (await page.locator(".overlay").count()); i++) {
    await page.locator(".overlay-backdrop").last().click({ position: { x: 20, y: 20 } }).catch(() => {});
    await page.waitForTimeout(300);
  }
  if (await page.locator(".am-overlay").count()) { await page.locator(".am-dim").click({ position: { x: 10, y: 640 } }).catch(() => {}); await page.waitForTimeout(300); }
}

/** The richest of our own conversations (most loaded messages). */
async function richest(): Promise<string> {
  let best = st.conversations[0]!, n = -1;
  for (const id of st.conversations) {
    const c = await p.evaluate((id) => (window as any).__exoApp.sidebar.conversations.value.get(id)?.messageCount ?? -1, id);
    if (c > n) { n = c; best = id; }
  }
  return best;
}

let n = 0;
for (const theme of themes) {
  n = 0;
  const shot = async (name: string) => {
    // Sheets slide in after a frame (slow in headless WebKit): wait until every one is shown and settled.
    await p.waitForFunction(() => [...document.querySelectorAll(".overlay")].every((o) => o.classList.contains("shown")), null, { timeout: 5000 }).catch(() => {});
    await p.waitForTimeout(600);
    const file = `${theme}-${String(++n).padStart(2, "0")}-${name}`;
    await p.screenshot({ path: join(OUT, `${file}.png`) });
    for (const t of await smallTargets(p)) targets.push(`${file}: ${t.label} ${t.w}×${t.h}`);
  };
  await app(`app.settings.update({ theme: ${JSON.stringify(theme)} }); app.setPage("sidebar"); app.sidebar.search.value = "";`);
  await p.waitForTimeout(900);
  await shot("sidebar");

  await p.locator(".search-field input").fill("phone-app-test");
  await p.waitForTimeout(500);
  await shot("sidebar-search");
  await p.locator(".search-field input").fill("zzzz-no-such-chat-qa");
  await p.waitForTimeout(400);
  await shot("sidebar-search-empty");
  await p.locator(".search-clear").click();

  await p.locator('[aria-label="Sidebar actions"]').click();
  await p.waitForSelector(".am-menu");
  await shot("sidebar-header-menu");
  await closeSheets(p);

  // Long-press menu on one of our own rows.
  const own = st.conversations[0]!;
  const title = await p.evaluate((id) => (window as any).__exoApp.sidebar.conversations.value.get(id)?.title ?? "", own);
  await p.locator(".search-field input").fill(title || "phone-app-test");
  await p.waitForTimeout(600);
  const sel = `[data-sb-key="c:${own}"]`;
  if (await p.locator(sel).count()) {
    const pt = await touchDown(p, sel);
    await p.waitForTimeout(800);
    await touchUp(p, pt);
    await p.waitForSelector(".am-menu", { timeout: 3000 }).catch(() => issues.push("long-press menu did not open"));
    await shot("sidebar-row-menu");
    // The menu's sheets (opening them changes nothing; each is cancelled).
    for (const [label, name] of [["Rename…", "sheet-rename"], ["Move to folder…", "sheet-move"]] as const) {
      const item = p.locator(".am-item", { hasText: label });
      if (await item.count()) { await item.click(); await p.waitForTimeout(500); await shot(name); }
      await closeSheets(p);
      if (name === "sheet-rename") {
        const pt2 = await touchDown(p, sel);
        await p.waitForTimeout(800);
        await touchUp(p, pt2);
        await p.waitForSelector(".am-menu", { timeout: 3000 }).catch(() => issues.push("long-press menu did not reopen"));
      }
    }
  } else issues.push("own row not visible for long-press");
  // Our folder's inspector.
  if (st.folderId) {
    await p.locator(".search-field input").fill("phone-app-test");
    await p.waitForTimeout(600);
    const fsel = `[data-sb-key="f:${st.folderId}"]`;
    if (await p.locator(fsel).count()) {
      const pt = await touchDown(p, fsel);
      await p.waitForTimeout(800);
      await touchUp(p, pt);
      await p.waitForSelector(".am-menu", { timeout: 3000 }).catch(() => {});
      const item = p.locator(".am-item", { hasText: "Instructions & info" });
      if (await item.count()) { await item.click(); await p.waitForTimeout(700); await shot("sheet-folder-inspector"); }
      await closeSheets(p);
    }
  }
  await p.locator(".search-clear").click().catch(() => {});

  // A chat with content.
  const conv = await richest();
  await app(`app.openConversation(${JSON.stringify(conv)});`);
  await p.waitForFunction((id) => (window as any).__exoApp.transcripts.peek(id)?.current.loaded, conv, { timeout: 20000 });
  await p.waitForTimeout(900);
  await shot("chat-bottom");
  await p.evaluate(() => document.querySelector(".transcript")?.scrollTo(0, 0));
  await p.waitForTimeout(600);
  await shot("chat-top");
  await p.evaluate(() => { const t = document.querySelector<HTMLElement>(".transcript"); t?.scrollTo(0, t.scrollHeight); });
  await p.waitForTimeout(400);

  await p.locator('[aria-label="Conversation menu"]').click();
  await p.waitForSelector(".action-list");
  await shot("chat-menu");
  await closeSheets(p);

  await p.locator(".chat-title").click();
  await p.waitForSelector(".overlay.shown", { timeout: 5000 });
  await shot("model-inspector");
  await closeSheets(p);

  const meta = p.locator(".meta-line").last();
  if (await meta.count()) {
    await meta.click();
    await p.waitForSelector(".action-list", { timeout: 3000 }).catch(() => {});
    await shot("message-actions");
    const read = p.locator(".action-item", { hasText: "Read in full" });
    if (await read.count()) {
      await read.click();
      await p.waitForSelector(".reader-text", { timeout: 5000 }).catch(() => issues.push("reader did not open"));
      await shot("reader");
      await p.locator('[aria-label="Find in text"]').click();
      await p.locator(".reader-find-input").fill("the");
      await p.waitForTimeout(400);
      await shot("reader-find");
    }
    await closeSheets(p);
  }

  await p.locator('[aria-label="Conversation menu"]').click();
  await p.locator(".action-item", { hasText: "Find in chat" }).click();
  await p.waitForSelector(".find-input", { timeout: 5000 }).catch(() => issues.push("find in chat did not open"));
  await p.locator(".find-input").fill("a");
  await p.waitForTimeout(500);
  await shot("find-in-chat");
  await closeSheets(p);

  // Ops sheets from the chat menu.
  for (const [label, name] of [["Activity", "activity"], ["Goal", "goal"], ["Chrono", "chrono"], ["Ask aside", "btw"], ["System prompt", "system-prompt"], ["usage", "usage"]] as const) {
    await p.locator('[aria-label="Conversation menu"]').click();
    await p.waitForSelector(".action-list");
    const item = p.locator(".action-item", { hasText: new RegExp(label, "i") }).first();
    if (!(await item.count())) { issues.push(`menu item ${label} missing`); await closeSheets(p); continue; }
    await item.click();
    await p.waitForTimeout(900);
    await shot(`sheet-${name}`);
    await closeSheets(p);
  }

  // Composer: keyboard, slash picker, "+" menu.
  await fetch(new URL("/__dev/keyboard?height=336", BASE_URL), { method: "POST" });
  await p.locator(".composer textarea").tap();
  await p.locator(".composer textarea").fill("Three lines\nof text\nhere");
  await p.waitForTimeout(500);
  await shot("composer-keyboard");
  await p.locator(".composer textarea").fill("/");
  await p.waitForTimeout(400);
  await shot("composer-slash");
  await p.locator(".composer textarea").fill("/model ");
  await p.waitForTimeout(400);
  await shot("composer-slash-args");
  await p.locator(".composer textarea").fill("/model anthropic ");
  await p.waitForTimeout(400);
  await shot("composer-slash-args-2");
  await p.locator(".composer textarea").fill("/rename x");
  await p.waitForTimeout(400);
  await shot("composer-slash-hint");
  await p.locator(".composer textarea").fill("");
  await p.locator(".composer textarea").blur();
  await fetch(new URL("/__dev/keyboard?height=0", BASE_URL), { method: "POST" });
  await p.waitForTimeout(400);
  const plus = p.locator('[aria-label="Add attachment"], .cbtn.attach').first();
  if (await plus.count()) { await plus.click(); await p.waitForTimeout(500); await shot("composer-attach-menu"); await closeSheets(p); }

  // Images (media e2e conversation): open the viewer if any thumbnail is loaded.
  const thumb = p.locator(".row-user img, .blk-image img").first();
  if (await thumb.count()) { await thumb.click(); await p.waitForTimeout(1200); await shot("image-viewer"); await p.locator('[aria-label="Close"]').first().click().catch(() => {}); await p.waitForTimeout(400); }

  // New chat (empty state) in our folder.
  await app(`app.openConversation(null, { folderId: ${JSON.stringify(st.folderId ?? null)} });`);
  await p.waitForTimeout(900);
  await shot("new-chat");

  // Settings, top to bottom.
  await app(`app.setPage("settings");`);
  await p.waitForSelector('[data-section="appearance"]', { timeout: 5000 });
  await p.waitForTimeout(600);
  await shot("settings-top");
  const h = await p.evaluate(() => document.querySelector(".settings-scroll")!.scrollHeight);
  for (let y = 600, i = 1; y < h; y += 600, i++) {
    await p.evaluate((y) => document.querySelector(".settings-scroll")!.scrollTo(0, y), y);
    await shot(`settings-${i}`);
  }
  for (const [label, name] of [["Connection diagnostics", "diagnostics"], ["Update history", "update-history"], ["Token statistics", "tokens"], ["Accounts", "accounts"]] as const) {
    const row = p.locator(".ops-nav-row", { hasText: label }).first();
    if (await row.count()) { await row.scrollIntoViewIfNeeded(); await row.click(); await p.waitForTimeout(900); await shot(`sheet-${name}`); await closeSheets(p); }
  }
  await app(`app.setPage("sidebar");`);
  await p.waitForTimeout(500);
}

// States: offline (SSH drop) and a toast, whale only.
await app(`app.settings.update({ theme: "whale" }); app.setPage("sidebar");`);
await fetch(new URL("/__dev/drop", BASE_URL), { method: "POST" });
await p.waitForTimeout(250);
await p.screenshot({ path: join(OUT, "state-01-reconnecting-sidebar.png") });
await app(`app.ui.toast("Saved to Photos");`);
await p.waitForTimeout(300);
await p.screenshot({ path: join(OUT, "state-02-toast.png") });
await p.waitForFunction(() => (window as any).__exoApp.client.status.value === "ready", null, { timeout: 30000 });

// Persist the reset before closing: the next suite reuses this bridge's storage.
await p.evaluate(() => { const a = (window as any).__exoApp; a.settings.update({ textSize: 0 }); return a.flush(); });
writeFileSync(join(OUT, "touch-targets.txt"), targets.join("\n") + "\n");
const errors = s.logs.filter((l) => l.startsWith("[pageerror]") || l.startsWith("[error]"));
console.log(`screenshots in ${OUT}`);
console.log(`${targets.length} touch targets under 44pt (${join(OUT, "touch-targets.txt")})`);
console.log(issues.length || errors.length ? `issues:\n${[...issues, ...errors].join("\n")}` : "no issues");
await s.close();
