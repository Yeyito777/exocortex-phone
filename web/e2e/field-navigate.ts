/** Offline only. Point EXO_FIELD_DIST to a private Vite build. */
import assert from "node:assert/strict";
import { chromium, devices } from "playwright-core";
import type { App } from "../src/state/app";
import type { FakeBridge } from "../src/bridge/fake";
import { emptyTranscript } from "../src/state/transcript/model";
import { summary } from "../test/fake-daemon";

const dist = process.env.EXO_FIELD_DIST;
assert.ok(dist);
const browser = await chromium.launch({
  executablePath: process.env.EXO_E2E_CHROMIUM,
  args: ["--disable-background-networking", "--host-resolver-rules=MAP * ~NOTFOUND"],
});
try {
  const page = await browser.newPage({ ...devices["iPhone 13"], offline: true, serviceWorkers: "block" });
  page.setDefaultTimeout(3500);
  const errors: string[] = [];
  page.on("pageerror", (err) => errors.push(err.message));
  await page.route("**/*", (route) => {
    const { origin, pathname } = new URL(route.request().url());
    if (origin !== "https://offline.test" || !/^\/(assets\/[\w.-]+)?$/.test(pathname)) return route.abort();
    return route.fulfill({ path: dist + (pathname === "/" ? "/index.html" : pathname) });
  });
  const sidebar = { v: 2, conversations: [summary("a"), summary("b")], folders: [] };
  const states = ["a", "b"].map((id) => {
    const s = emptyTranscript(id);
    s.loaded = true;
    s.messages = [{ kind: "user", key: id, text: "Question " + id, metadata: null }];
    s.window.total = 1;
    return s;
  });
  await page.addInitScript(({ sidebar, states }) => {
    Object.defineProperty(window, "__exoApp", {
      configurable: true,
      set(app: App) {
        Object.defineProperty(window, "__exoApp", { value: app });
        if (app.bridge.kind !== "fake") throw Error("Expected FakeBridge");
        const bridge = app.bridge as FakeBridge;
        bridge.ssh.state = "waiting";
        bridge.storage.set("ui", JSON.stringify({ page: "chat", openConvId: "a" }));
        bridge.storage.set("cache/sidebar", JSON.stringify(sidebar));
        for (const state of states) bridge.storage.set("cache/conv/" + state.convId, JSON.stringify({ v: 1, savedAt: Date.now(), state }));
      },
    });
  }, { sidebar, states });
  await page.goto("https://offline.test/?bridge=fake&safe=47,34");
  await page.locator(".transcript.placed").waitFor();
  await page.getByLabel("Conversation menu").tap();
  await page.locator(".action-item", { hasText: "Find in chat" }).tap();
  await page.locator(".find-input").fill("question");
  await page.locator(".find-hit").waitFor();
  await page.evaluate(() => {
    const app = (window as any).__exoApp as App;
    const store = app.transcripts.get("a");
    store.state.value = {
      ...store.current,
      messages: [{ kind: "user", key: "old", text: "Earlier question", metadata: null }, ...store.current.messages],
      tail: [{ kind: "system", key: "new", text: "Live question" }],
    };
  });
  await page.locator(".find-hit").nth(2).waitFor();
  assert.deepEqual(await page.locator(".find-preview").allTextContents(), ["Earlier question", "Question a", "Live question"]);
  await page.evaluate(() => {
    const app = (window as any).__exoApp as App;
    (app.bridge as FakeBridge).emit({ type: "notifications.tapped", tap: { id: "b1", data: { convId: "b" } } });
  });
  await page.locator('[data-key="b"]').waitFor();
  await page.locator(".find-input").waitFor({ state: "detached" });
  assert.deepEqual(errors, []);
  console.log("Offline notification opened B and dismissed A's mixed older/live results.");
} finally {
  await browser.close();
}
