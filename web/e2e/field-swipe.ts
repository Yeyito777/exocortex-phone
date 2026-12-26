/**
 * Offline Chat gestures and keyboard. Build the bundle, then run
 * EXO_E2E_CHROMIUM=... bun e2e/field-swipe.ts [dist].
 * Chromium exercises the handlers, not iOS gesture recognition.
 */
import assert from "node:assert/strict";
import { chromium, devices } from "playwright-core";
import type { FakeBridge } from "../src/bridge/fake";
import type { App } from "../src/state/app";
import { emptyTranscript } from "../src/state/transcript/model";
import type { MessageMetadata } from "../src/daemon/types";
import { summary } from "../test/fake-daemon";

const dir = process.argv[2] ?? "dist";
const state = emptyTranscript("c1");
state.loaded = true;
state.window.total = 1;
state.messages.push({
  kind: "user", text: "Why this one?", key: "u:1", idx: 0,
  metadata: { startedAt: Date.now(), messageId: "m1" } as MessageMetadata,
});
const sidebar = { v: 2, conversations: ["c1", "c2"].map(id => ({ ...summary(id), ownerChat: true })), folders: [] };
const browser = await chromium.launch({ executablePath: process.env.EXO_E2E_CHROMIUM });
try {
  const page = await browser.newPage({ ...devices["iPhone 13"], reducedMotion: "reduce", serviceWorkers: "block", offline: true });
  page.setDefaultTimeout(5000);
  const errors: Error[] = [];
  page.on("pageerror", e => errors.push(e));
  await page.route("**/*", async route => {
    const { origin, pathname } = new URL(route.request().url());
    if (origin !== "https://offline.test" || !/^\/(assets\/[\w.-]+)?$/.test(pathname)) return route.abort();
    await route.fulfill({ path: dir + (pathname === "/" ? "/index.html" : pathname) });
  });
  await page.addInitScript(({ sidebar, state }) => {
    Object.defineProperty(window, "__exoApp", {
      configurable: true,
      set(app: App) {
        Object.defineProperty(window, "__exoApp", { value: app });
        if (app.bridge.kind !== "fake") throw Error("Expected FakeBridge");
        const { storage } = app.bridge as FakeBridge;
        storage.set("ui", JSON.stringify({ page: "chat", openConvId: "c1" }));
        storage.set("cache/sidebar", JSON.stringify(sidebar));
        storage.set("cache/conv/c1", JSON.stringify({ v: 1, savedAt: Date.now(), state }));
      },
    });
  }, { sidebar, state });
  await page.goto("https://offline.test/?bridge=fake&safe=47,34");
  await page.locator(".transcript.placed.swipe-reply .row-user").waitFor();
  const editor = page.locator(".composer-grow textarea");
  const held = () => page.evaluate(() => ((window as any).__exoApp as App).heldSends.peek().map(h => [h.convId, h.text, h.replyTo?.id ?? null]));
  const session = await page.context().newCDPSession(page);
  await editor.focus();
  await session.send("Input.imeSetComposition", { text: "に", selectionStart: 1, selectionEnd: 1 });
  await page.locator(".composer .send").waitFor();
  assert.equal(await page.locator(".composer .send").isDisabled(), true, "tap must wait for the IME commit");
  await page.keyboard.press("Control+Enter");
  assert.deepEqual(await held(), [], "the shortcut must not submit unfinished marked text");
  await page.keyboard.insertText("日");
  assert.equal(await editor.inputValue(), "日");
  await page.keyboard.press("Control+Enter");
  assert.deepEqual(await held(), [["c1", "日", null]]);
  assert.equal(await editor.inputValue(), "");
  assert.deepEqual(errors, []);
  console.log("PASS composition, commit and submit");
  // Control the pager offset directly so the threshold and cancellation are
  // deterministic. Native scroll snap and touch arbitration need an iPhone.
  const pull = (key: string, finish: "touchend" | "touchcancel") =>
    page.locator(`[data-key="${key}"]`).evaluate((row, finish) => {
      const pager = row.closest<HTMLElement>(".pager")!;
      const finger = new Touch({ identifier: 1, target: row, clientX: 240, clientY: 300 });
      const rest = 2 * pager.clientWidth;
      pager.style.scrollSnapType = "none";
      row.dispatchEvent(new TouchEvent("touchstart", { bubbles: true, touches: [finger] }));
      pager.scrollLeft = rest + 70;
      pager.dispatchEvent(new Event("scroll"));
      if (!row.classList.contains("swipe-armed")) throw Error("pull failed to arm");
      row.dispatchEvent(new TouchEvent(finish, { bubbles: true, changedTouches: [finger] }));
      pager.scrollLeft = rest;
      pager.dispatchEvent(new Event("scroll"));
      pager.style.removeProperty("scroll-snap-type");
      return ((window as any).__exoApp as App).chatReplies.peek().get("c1")?.id ?? null;
    }, finish);
  assert.equal(await pull("u:1", "touchcancel"), null, "an interrupted swipe must not start a reply");
  assert.equal(await pull("u:1", "touchend"), "m1");
  await page.locator(".reply-bar-close").tap();
  console.log("PASS cancelled and completed reply gestures");
} finally {
  await browser.close();
}
