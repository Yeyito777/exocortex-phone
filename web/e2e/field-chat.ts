/** Run against a local Vite build. Only the FakeBridge receives events. */
import assert from "node:assert/strict";
import { chromium, devices } from "playwright-core";
import { summary } from "../test/fake-daemon";
import { emptyTranscript } from "../src/state/transcript/model";
import type { App } from "../src/state/app";
import type { FakeBridge } from "../src/bridge/fake";

const dist = process.argv[2] ?? "dist";
const browser = await chromium.launch({ executablePath: process.env.EXO_E2E_CHROMIUM });
try {
  const page = await browser.newPage({ ...devices["iPhone 13"], offline: true, serviceWorkers: "block", reducedMotion: "reduce" });
  page.setDefaultTimeout(3500);
  await page.route("**/*", route => {
    const { origin, pathname } = new URL(route.request().url());
    if (origin !== "https://offline.test" || !/^\/(assets\/[\w.-]+)?$/.test(pathname)) return route.abort();
    return route.fulfill({ path: dist + (pathname === "/" ? "/index.html" : pathname) });
  });
  const state = emptyTranscript("c1");
  state.loaded = true;
  const sidebar = { v: 2, conversations: [summary("c1", { ownerChat: true })], folders: [] };
  await page.addInitScript(({ sidebar, state }) => {
    Object.defineProperty(window, "__exoApp", {
      configurable: true,
      set(app: App) {
        Object.defineProperty(window, "__exoApp", { value: app });
        if (app.bridge.kind !== "fake") throw Error("Offline fixture only");
        const { storage } = app.bridge as FakeBridge;
        storage.set("ui", JSON.stringify({ page: "chat", openConvId: "c1" }));
        storage.set("cache/sidebar", JSON.stringify(sidebar));
        storage.set("cache/conv/c1", JSON.stringify({ v: 1, savedAt: Date.now(), state }));
      },
    });
  }, { sidebar, state });
  await page.goto("https://offline.test/?bridge=fake&safe=47,34");
  await page.locator(".transcript.placed").waitFor();
  await page.evaluate(() => {
    const app = (window as any).__exoApp as App;
    app.sidebar.queue.value = [{ id: "q", convId: "c1", text: "Add milk", createdAt: Date.now(), timing: "next-turn", source: "daemon" }];
  });
  const row = page.locator("[data-key='q:q'] .bubble");
  const edit = page.locator(".action-item", { hasText: "Edit…" }).first();
  const sheet = page.locator(".overlay.shown").last();
  await row.tap();
  await edit.waitFor();
  const actions = await sheet.innerText();
  await edit.tap();
  await page.locator(".sheet-textarea").waitFor();
  const editor = await sheet.innerText();
  const accessibleName = await page.locator(".sheet-textarea").getAttribute("aria-label");
  await page.getByRole("button", { name: "Cancel", exact: true }).last().tap();
  await page.getByLabel("Conversation menu").tap();
  await edit.waitFor();
  const menu = await sheet.innerText();
  await edit.tap();
  await page.locator(".action-item", { hasText: "Add milk" }).waitFor();
  const picker = await sheet.innerText();
  const exposed = [actions, editor, accessibleName, menu, picker].join("\n");
  assert.doesNotMatch(exposed, /queue|deliver|steer|next tool|after reply/i);
  assert.match(actions, /Edit in composer/);
  assert.match(actions, /Copy text/);
  await page.locator(".action-item.cancel").last().tap();
  await page.evaluate(() => ((window as any).__exoApp as App).setView("messages"));
  await page.locator(".row-user.queued").waitFor();
  await row.tap();
  await edit.tap();
  await page.getByRole("radiogroup", { name: "Delivery" }).waitFor();
  console.log("PASS Chat hides delivery internals, Messages still offers timing");
} finally {
  await browser.close();
}
