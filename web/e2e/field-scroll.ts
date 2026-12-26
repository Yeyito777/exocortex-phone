/** Offline mobile transcript checks. Build first, then EXO_E2E_CHROMIUM=… bun e2e/field-scroll.ts */
import assert from "node:assert/strict";
import { chromium, devices } from "playwright-core";
import type { FakeBridge } from "../src/bridge/fake";
import type { App } from "../src/state/app";
import { emptyTranscript, type Msg } from "../src/state/transcript/model";
import { summary } from "../test/fake-daemon";

const browser = await chromium.launch({ executablePath: process.env.EXO_E2E_CHROMIUM, args: ["--disable-background-networking", "--host-resolver-rules=MAP * ~NOTFOUND"] });
const portrait = { width: 390, height: 844 };
const page = await browser.newPage({ ...devices["iPhone 13"], viewport: portrait, offline: true, serviceWorkers: "block" });
page.setDefaultTimeout(5000);
const errors: Error[] = [];
page.on("pageerror", (error) => errors.push(error));
const user = (i: number): Msg => ({ kind: "user", text: "An earlier question ".repeat(5) + i, key: "u" + i, metadata: null });
const messages = Array.from({ length: 40 }, (_, i) => user(i));
const frame = async () => page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
const scroller = page.locator(".transcript.placed");
try {
  await page.route("**/*", async (route) => {
    const { origin, pathname } = new URL(route.request().url());
    if (origin !== "https://offline.test" || !/^\/(assets\/[\w.-]+)?$/.test(pathname)) return route.abort();
    await route.fulfill({ path: (process.env.EXO_FIELD_DIST ?? "dist") + (pathname === "/" ? "/index.html" : pathname) });
  });
  const state = emptyTranscript("c1");
  state.loaded = true;
  state.messages = messages;
  state.window.total = messages.length;
  await page.addInitScript(({ state, sidebar }) => {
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
  }, { state, sidebar: { v: 2, conversations: [summary("c1", { ownerChat: true })], folders: [] } });
  await page.goto("https://offline.test/?bridge=fake&safe=47,34");
  await scroller.waitFor();
  await frame();

  // A reader just above the tail is paused but close enough to hide the jump button.
  await scroller.evaluate((sc) => { sc.scrollTop -= 64; });
  await frame();
  assert.equal(await page.locator(".jump-latest.shown").count(), 0);
  // A long completed reply changes the distance without dispatching another scroll event.
  const reply: Msg = {
    kind: "assistant", key: "answer", blocks: [{ type: "text", text: "A long paragraph about the project. ".repeat(180) }],
    metadata: { startedAt: Date.now() - 12000, endedAt: Date.now(), model: "claude-haiku-5-5", tokens: 650 },
  };
  await page.evaluate((reply) => {
    const store = ((window as any).__exoApp as App).transcripts.get("c1");
    store.state.value = { ...store.current, messages: [...store.current.messages, reply] };
  }, reply);
  await page.locator('[data-key="answer"]').waitFor();
  await frame();
  const gap = await scroller.evaluate((sc) => sc.scrollHeight - sc.clientHeight - sc.scrollTop);
  assert.ok(gap > 120, String(gap));
  assert.equal(await page.locator(".new-messages, .jump-latest.shown").count(), 1, `No jump cue ${gap}px from tail`);
  await page.locator(".new-messages, .jump-latest.shown").tap();
  await frame();
  assert.ok(await scroller.evaluate((sc) => sc.scrollHeight - sc.clientHeight - sc.scrollTop <= 1));
  console.log(`Jump cue at ${gap}px, returned to tail`);

  // Turn the phone while halfway through a single very tall paragraph.
  const lineTop = () => page.evaluate(() => {
    const text = document.querySelector('[data-key="answer"] .md p')!.firstChild!;
    const range = document.createRange();
    range.setStart(text, 2700);
    range.setEnd(text, 2701);
    return range.getBoundingClientRect().top - document.querySelector(".transcript")!.getBoundingClientRect().top;
  });
  await scroller.evaluate((sc, dy) => { sc.scrollTop += dy; }, await lineTop() - 10);
  await page.waitForFunction(() => {
    const a = ((window as any).__exoApp as App).ui.anchors.get("c1");
    return a && !a.bottom && a.key === "answer";
  });
  const y = await lineTop();
  assert.ok(Math.abs(y - 10) <= 1, String(y));
  for (const viewport of [{ width: 844, height: 390 }, portrait]) {
    await page.setViewportSize(viewport);
    await frame();
    const top = await lineTop();
    console.log(`Character 2700 at y=${top} after rotation to ${viewport.width}`);
    assert.ok(Math.abs(top - y) <= 23, `Lost the line while rotating: ${y} → ${top}`);
  }
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
