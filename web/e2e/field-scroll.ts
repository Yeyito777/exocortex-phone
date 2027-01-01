/** Offline mobile transcript checks. Build first, then EXO_E2E_CHROMIUM=… bun e2e/field-scroll.ts [--webkit] */
import assert from "node:assert/strict";
import { chromium, devices, webkit } from "playwright-core";
import type { FakeBridge } from "../src/bridge/fake";
import type { App } from "../src/state/app";
import { emptyTranscript, type Msg } from "../src/state/transcript/model";
import { summary } from "../test/fake-daemon";

const useWebKit = process.argv.includes("--webkit");
const browser = useWebKit ? await webkit.launch() : await chromium.launch({ executablePath: process.env.EXO_E2E_CHROMIUM, args: ["--disable-background-networking", "--host-resolver-rules=MAP * ~NOTFOUND"] });
const portrait = { width: 390, height: 844 };
// WebKit aborts offline navigations before Playwright can fulfill them.
// The route below serves only bundled files and aborts everything else.
const page = await browser.newPage({ ...devices["iPhone 13"], viewport: portrait, offline: !useWebKit, serviceWorkers: "block" });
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
  }, { state, sidebar: { v: 2, conversations: [summary("c1", { ownerChat: true }), summary("c2"), summary("c3"), summary("sparse", { ownerChat: true })], folders: [] } });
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
    store.loading.value = false;
    store.state.value = { ...store.current, loaded: true, fromCache: false, messages: [...store.current.messages, reply] };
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

  // Near the end of a tall paragraph, becoming wider can clamp scrollTop
  // and emit a scroll before the resize observer has handled the rotation.
  for (const index of [2700, 4300]) {
    const lineTop = () => page.evaluate(index => {
      const text = document.querySelector('[data-key="answer"] .md p')!.firstChild!;
      const range = document.createRange();
      range.setStart(text, index);
      range.setEnd(text, index + 1);
      return range.getBoundingClientRect().top - document.querySelector(".transcript")!.getBoundingClientRect().top;
    }, index);
    const previous = await page.evaluate(() => {
      const saved = ((window as any).__exoApp as App).ui.anchors.get("c1");
      return saved && !saved.bottom ? saved.offset : null;
    });
    await scroller.evaluate((sc, dy) => { sc.scrollTop += dy; }, await lineTop() - 10);
    await page.waitForFunction(previous => {
      const a = ((window as any).__exoApp as App).ui.anchors.get("c1");
      return a && !a.bottom && a.key === "answer" && a.offset !== previous;
    }, previous);
    const y = await lineTop();
    assert.ok(Math.abs(y - 10) <= 1, String(y));
    for (const viewport of [{ width: 844, height: 390 }, portrait]) {
      await page.setViewportSize(viewport);
      await frame();
      const top = await lineTop();
      console.log(`Character ${index} at y=${top} after rotation to ${viewport.width}`);
      assert.ok(Math.abs(top - y) <= 23, `Lost the line while rotating: ${y} → ${top}`);
    }
  }

  // Work view shows streaming markdown. Keep reading the same columns through token updates.
  await page.locator(".jump-latest.shown").tap();
  await frame();
  const stream = (text: string) => page.evaluate((text) => {
    const app = (window as any).__exoApp as App;
    app.setView("work");
    const store = app.transcripts.get("c1");
    const startedAt = Date.now();
    const pending = store.current.pending ?? {
      key: `live:${startedAt}`, metadata: { startedAt, endedAt: null, model: "claude-haiku-5-5", tokens: 0 },
      blockOffset: 0, committed: [], hydrated: false,
    };
    store.state.value = { ...store.current, pending: { ...pending, blocks: [{ type: "text", text }] } };
  }, text);
  const select = (selector: string, length: number) => page.locator(selector).first().evaluate((el, n) => {
    const node = el.firstChild!;
    getSelection()!.setBaseAndExtent(node, 0, node, n);
  }, length);
  const selection = () => page.evaluate(() => {
    const sel = getSelection()!;
    const value = sel.toString();
    sel.removeAllRanges();
    return value;
  });
  const code = "```\n" + ("long row " + "x".repeat(170) + "\n").repeat(42);
  const pre = page.locator(".code-block pre");
  await stream(code);
  await pre.waitFor();
  await select(".code-block pre code", 8);
  await pre.evaluate((el) => { el.scrollLeft = 240; });
  assert.equal(await pre.evaluate((el) => el.scrollLeft), 240);
  await stream(code + "next line");
  await page.waitForFunction(() => document.querySelector(".code-block pre")?.textContent?.includes("next line"));
  const left = await pre.evaluate((el) => el.scrollLeft);
  const inCode = await selection();
  await page.locator('[data-code-action="wrap"]').tap();
  await stream(code + "next line\nwrapped line");
  await page.waitForFunction(() => document.querySelector(".code-block pre")?.textContent?.includes("wrapped line"));
  const wrap = await page.locator('[data-code-action="wrap"]').getAttribute("aria-pressed");
  const full = code + "next line\nwrapped line\n" + "x".repeat(1200) + "end of source";
  await stream(full);
  await page.locator(".code-note").waitFor();
  await page.locator('[data-code-action="copy"]').tap();
  const copied = await page.evaluate(() => {
    const bridge = ((window as any).__exoApp as App).bridge as FakeBridge;
    return bridge.calls.find((c) => c.method === "clipboard.writeText")?.params;
  });
  assert.deepEqual(copied, { text: full.slice(4) });
  const table = full + "\n```\n\n| One | Two | Three | Four | Five |\n|---|---|---|---|---|\n" + "| a | b | c | d | e |\n".repeat(180);
  await stream(table);
  const grid = page.locator(".table-scroll");
  await grid.waitFor();
  await select(".table-scroll tbody tr:nth-child(55) td:nth-child(3)", 1);
  await grid.evaluate((el) => el.scrollTo(140, 1700));
  const position = () => grid.evaluate((el) => [el.scrollLeft, el.scrollTop]);
  assert.deepEqual(await position(), [140, 1700]);
  await stream(table + "| new row | b | c | d | e |\n");
  await page.waitForFunction(() => document.querySelector(".table-scroll")?.textContent?.includes("new row"));
  const result = { left, wrap, table: await position() };
  const inTable = await selection();
  console.log("Streaming markdown", result);
  assert.deepEqual(result, { left: 240, wrap: "true", table: [140, 1700] });

  // The same reply becomes a history row on completion. Its horizontal
  // and vertical readers, Wrap setting and reading anchor should survive.
  await scroller.evaluate(sc => { sc.scrollTop = sc.querySelector<HTMLElement>(".row-assistant.live")!.offsetTop + 64; });
  await frame();
  await page.evaluate(() => {
    const store = ((window as any).__exoApp as App).transcripts.get("c1");
    store.dispatch({ type: "message_complete", convId: "c1", endedAt: Date.now(), tokens: 800,
      blocks: store.current.pending!.blocks });
  });
  await page.locator(".row-assistant.live").waitFor({ state: "detached" });
  await frame();
  assert.deepEqual(await position(), [140, 1700], "Completion reset the table");
  assert.equal(await page.locator('[data-code-action="wrap"]').getAttribute("aria-pressed"), "true");
  await stream("A new turn");
  await page.getByText("A new turn").waitFor();
  await select(".row-assistant.live .mdb p", 5);
  await stream("A new turn with more words");
  await page.getByText("A new turn with more words").waitFor();
  const inText = await selection();
  assert.deepEqual({ inCode, inTable, inText }, { inCode: "long row", inTable: "c", inText: "A new" },
    "Streaming replaced text still selected for copying");

  // Switch away mid-stream to a history of long tables followed by shorter messages.
  // Each 180-row table takes only 360px in its own scroller, far below its estimate.
  const history: Msg[] = Array.from({ length: 36 }, (_, i) => i < 16
    ? { kind: "assistant", key: "t" + i, blocks: [{ type: "text", text: table.slice(table.indexOf("| One")) }], metadata: null }
    : user(100 + i));
  await page.evaluate((history) => {
    const app = (window as any).__exoApp as App;
    const store = app.transcripts.get("c2");
    store.state.value = { ...store.current, messages: history, loaded: true };
    app.openConversation("c2");
  }, history);
  await page.locator('[data-key="u135"]').waitFor();
  await frame();
  const anchor = await page.evaluate(() => {
    const app = (window as any).__exoApp as App;
    const saved = app.ui.anchors.get("c1");
    const done = app.transcripts.get("c1").current.messages.at(-1)!;
    return { saved, key: done.key };
  });
  assert.ok(anchor.saved && !anchor.saved.bottom && anchor.saved.key === anchor.key && Math.abs(anchor.saved.offset + 64) <= 1,
    "Switch saved an obsolete live anchor");
  const firstQuestion = () => scroller.evaluate((sc) => {
    const item = sc.querySelector('[data-key="u116"]');
    return item && item.getBoundingClientRect().top - sc.getBoundingClientRect().top;
  });
  await scroller.evaluate((sc) => { sc.scrollTop -= 1200; });
  await page.waitForFunction(() => ((window as any).__exoApp as App).ui.anchors.has("c2"));
  const before = await firstQuestion();
  assert.ok(before !== null);
  await scroller.evaluate((sc) => { sc.scrollTop -= 1200; });
  await page.waitForFunction(() => {
    const a = ((window as any).__exoApp as App).ui.anchors.get("c2");
    return a && !a.bottom && a.key.startsWith("t");
  });
  const after = await firstQuestion();
  console.log("First question after a 1200px scroll", { before, after });
  assert.ok(after !== null && Math.abs(after - before - 1200) <= 1, "Lost the question when table estimates settled");

  // An older page can prepend blocks *inside* the row being read.
  const meta = { startedAt: 2000, endedAt: 3000, model: "claude-haiku-5-5", tokens: 100 };
  await page.evaluate((metadata) => {
    const app = (window as any).__exoApp as App;
    app.transcripts.get("c3").dispatch({
      type: "conversation_loaded", convId: "c3", provider: "anthropic", model: metadata.model, effort: "low", fastMode: false,
      entries: [{ type: "ai", metadata, blocks: [{ type: "text", text: "**Reading here** " + "more words ".repeat(320) }] }],
      contextTokens: 100, toolOutputsIncluded: true, historyStartIndex: 1, historyStartBlockIndex: 1, historyTotalEntries: 2, hasOlderHistory: true,
    });
    app.openConversation("c3");
  }, meta);
  const marker = page.getByText("Reading here", { exact: true });
  await marker.waitFor();
  const markerY = () => marker.evaluate((m) => m.getBoundingClientRect().top - m.closest(".transcript")!.getBoundingClientRect().top);
  // 11 px into the reply; empty space lies above it while older pages remain.
  await scroller.evaluate((sc) => { sc.scrollTop = sc.querySelector<HTMLElement>(".vrows > *")!.offsetTop + 11; });
  await frame();
  const initial = await markerY();
  await page.evaluate((metadata) => {
    const store = ((window as any).__exoApp as App).transcripts.get("c3");
    store.dispatch({
      type: "conversation_history_loaded", convId: "c3",
      entries: [{ type: "user", text: "Older question" }, { type: "ai", metadata, blocks: [{ type: "text", text: "Earlier lines ".repeat(140) }] }],
      historyStartIndex: 0, historyStartUserIndex: 0, historyEndIndex: 1, historyEndBlockIndex: 1, historyTotalEntries: 2, hasOlderHistory: false,
    });
  }, meta);
  await page.getByText(/^Earlier lines/).waitFor();
  await page.waitForFunction(() => ((window as any).__exoApp as App).ui.anchors.has("c3"));
  await frame();
  const joined = await markerY();
  console.log("Joined split reply", { initial, joined });
  assert.ok(Math.abs(joined - initial) <= 1, "Reading position moved when earlier blocks joined the reply");
  const keyboard = async (visible: boolean) => {
    await page.evaluate((visible) => {
      const bridge = ((window as any).__exoApp as App).bridge as FakeBridge;
      bridge.emit({ type: "keyboard", visible, height: visible ? 336 : 0, duration: 0, curve: "linear" });
    }, visible);
    await frame();
  };
  const fullHeight = await scroller.evaluate((sc) => sc.clientHeight);
  for (const visible of [true, false]) {
    await keyboard(visible);
    const height = await scroller.evaluate((sc) => sc.clientHeight);
    assert.ok(visible ? height < fullHeight - 250 : height === fullHeight);
    assert.ok(Math.abs(await markerY() - initial) <= 1, "Keyboard moved the reading position");
  }
  await page.locator(".jump-latest.shown").tap();
  await frame();
  for (const visible of [true, false]) {
    await keyboard(visible);
    assert.ok(await scroller.evaluate((sc) => sc.scrollHeight - sc.clientHeight - sc.scrollTop <= 1));
  }
  // On a sparse Chat page every layout can ask for more history. A failed
  // fetch must leave the retry button available until the reader taps it.
  await page.evaluate(() => {
    const app = (window as any).__exoApp as App;
    app.openConversation("sparse");
    app.setView("chat");
    const store = app.transcripts.get("sparse");
    store.loading.value = false;
    let attempts = 0;
    app.client.request = ((cmd: { type: string }) => {
      if (cmd.type === "load_conversation_history") {
        (window as any).attempts = ++attempts;
        // Hold a second request open so a regression cannot spin endlessly.
        if (attempts === 1) return Promise.reject(new Error("connection lost"));
      }
      return new Promise(() => {});
    }) as typeof app.client.request;
    store.dispatch({
      type: "conversation_loaded", convId: "sparse", provider: "anthropic", model: "claude-haiku-5-5", effort: "low", fastMode: false,
      entries: [{ type: "user", text: "Short page" }], contextTokens: 100, toolOutputsIncluded: true,
      historyStartIndex: 5, historyTotalEntries: 6, hasOlderHistory: true,
    });
  });
  await page.waitForFunction(() => (window as any).attempts);
  await frame();
  const attempts = () => page.evaluate(() => (window as any).attempts);
  assert.equal(await attempts(), 1, "Automatically retried failed history");
  await page.getByText("Earlier history timed out. Retry loading.").tap();
  assert.equal(await attempts(), 2);
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
