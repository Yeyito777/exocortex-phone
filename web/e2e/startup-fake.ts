/**
 * First render and paging after restoring a cache, entirely offline.
 *   bun run vite build && bun e2e/startup-fake.ts
 * Set EXO_E2E_CHROMIUM to use Chromium instead of Playwright WebKit.
 */
import assert from "node:assert/strict";
import { chromium, devices, webkit } from "playwright-core";
import type { FakeBridge } from "../src/bridge/fake";
import { emptyTranscript } from "../src/state/transcript/model";
import type { App } from "../src/state/app";
import { summary } from "../test/fake-daemon";

const state = emptyTranscript("c1");
state.loaded = true;
// Enough wrapped rows that placement must resize the virtual window.
state.window.total = 60;
for (let i = 0; i < state.window.total; i++) {
  state.messages.push({ kind: "user", text: "Cached question ".repeat(6) + i, key: `u:${i}`, idx: i, metadata: null });
}
const anchor = { key: "u:25", offset: -22 };

const executablePath = process.env.EXO_E2E_CHROMIUM;
const browser = executablePath ? await chromium.launch({ executablePath }) : await webkit.launch();
try {
  for (const initial of ["sidebar", "chat"] as const) {
    const page = await browser.newPage({ ...devices["iPhone 13"], reducedMotion: "reduce" });
    page.setDefaultTimeout(5000);
    const errors: Error[] = [];
    page.on("pageerror", (err) => errors.push(err));
    await page.route("**/*", async (route) => {
      const { origin, pathname } = new URL(route.request().url());
      if (origin !== "https://offline.test" || !/^\/(assets\/[\w.-]+)?$/.test(pathname)) return route.abort();
      await route.fulfill({ path: `dist${pathname === "/" ? "/index.html" : pathname}` });
    });
    await page.addInitScript(({ initial, sidebar, state, anchor }) => {
      // main.tsx exposes the app just before hydrate(). Seed only the in-memory bridge.
      Object.defineProperty(window, "__exoApp", {
        configurable: true,
        set(app: App) {
          Object.defineProperty(window, "__exoApp", { value: app });
          if (app.bridge.kind !== "fake") throw Error("Expected FakeBridge");
          const { storage } = app.bridge as FakeBridge;
          storage.set("ui", JSON.stringify({ page: initial, openConvId: "c1", anchors: { c1: anchor } }));
          storage.set("cache/sidebar", JSON.stringify(sidebar));
          storage.set("cache/conv/c1", JSON.stringify({ v: 1, savedAt: Date.now(), state }));
        },
      });
      const mark = performance.mark.bind(performance);
      performance.mark = (name, options) => {
        const entry = mark(name, options);
        if (name === "exo:first-render") {
          const pager = document.querySelector<HTMLElement>(".pager")!;
          const visible = document.querySelector(`.page-${initial} > div`)!;
          visible.setAttribute("data-initial", "");
          (window as any).first = {
            position: pager.scrollLeft / pager.clientWidth,
            rows: document.querySelectorAll(".vrow").length,
            chat: !!document.querySelector(".transcript")?.textContent?.includes("Cached question"),
          };
        }
        return entry;
      };
    }, { initial, state, anchor, sidebar: { v: 2, conversations: [summary("c1")], folders: [] } });
    await page.goto("https://offline.test/?bridge=fake&safe=47,34");
    await page.waitForFunction(() => !!(window as any).first);
    const first = await page.evaluate(() => (window as any).first);
    assert.deepEqual(first, initial === "sidebar" ? { position: 1, rows: 1, chat: false } : { position: 2, rows: 0, chat: true });
    await page.waitForFunction(() => !!document.querySelector(".vrow") && document.querySelector(".transcript.placed")?.textContent?.includes("Cached question"));
    for (const target of ["sidebar", "chat", "sidebar"] as const) {
      await page.evaluate((target) => ((window as any).__exoApp as App).setPage(target), target);
      await page.waitForFunction((target) => {
        const pager = document.querySelector<HTMLElement>(".pager")!;
        return pager.scrollLeft === (target === "chat" ? 2 : 1) * pager.clientWidth;
      }, target);
    }
    const restored = await page.evaluate(async (key) => {
      const app = (window as any).__exoApp as App;
      await app.flush();
      const ui = JSON.parse((app.bridge as FakeBridge).storage.get("ui")!);
      const top = document.querySelector(".transcript")!.getBoundingClientRect().top;
      const row = document.querySelector(`.vrows > [data-key="${key}"]`);
      return { offset: row && row.getBoundingClientRect().top - top, saved: ui.anchors.c1 };
    }, anchor.key);
    assert.ok(restored.offset !== null && Math.abs(restored.offset - anchor.offset) <= 1, JSON.stringify(restored));
    assert.equal(restored.saved.key, anchor.key);
    assert.ok(Math.abs(restored.saved.offset - anchor.offset) <= 1);
    assert.equal(await page.locator("[data-initial]").count(), 1);
    const ready = await page.evaluate(() => {
      const bridge = ((window as any).__exoApp as App).bridge as FakeBridge;
      return bridge.calls.filter((c) => c.method === "shell.ready").length;
    });
    assert.equal(ready, 1);
    assert.deepEqual(errors, []);
    await page.close();
    console.log(`Restored ${initial} first, both pages ready for paging`);
  }
} finally {
  await browser.close();
}
