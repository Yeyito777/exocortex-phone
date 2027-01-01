/**
 * Offline: a tapped chat always slides into view, and a reader can keep
 * scrolling up while older pages load. Point EXO_FIELD_DIST to a Vite build.
 */
import assert from "node:assert/strict";
import { chromium, devices } from "playwright-core";
import type { App } from "../src/state/app";
import type { FakeBridge } from "../src/bridge/fake";
import { emptyTranscript, type Msg } from "../src/state/transcript/model";
import { summary } from "../test/fake-daemon";

const dist = process.env.EXO_FIELD_DIST;
assert.ok(dist);
const browser = await chromium.launch({
  executablePath: process.env.EXO_E2E_CHROMIUM,
  args: ["--disable-background-networking", "--host-resolver-rules=MAP * ~NOTFOUND"],
});
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const only = process.argv[2];
const failures: string[] = [];
const check = async (name: string, run: () => Promise<void>) => {
  if (only && !name.includes(only)) return;
  try { await run(); console.log(`ok   ${name}`); } catch (err) { failures.push(name); console.log(`FAIL ${name}: ${err instanceof Error ? err.message.split("\n")[0] : err}`); }
};

async function open(opts: { page: "sidebar" | "chat"; view?: "chat" | "messages" }) {
  const context = await browser.newContext({ ...devices["iPhone 13"], offline: true, serviceWorkers: "block" });
  const page = await context.newPage();
  page.setDefaultTimeout(3500);
  await page.route("**/*", (route) => {
    const { origin, pathname } = new URL(route.request().url());
    if (origin !== "https://offline.test" || !/^\/(assets\/[\w.-]+)?$/.test(pathname)) return route.abort();
    return route.fulfill({ path: dist + (pathname === "/" ? "/index.html" : pathname) });
  });
  const states = ["a", "b"].map((id) => {
    const s = emptyTranscript(id);
    s.loaded = true;
    s.messages = Array.from({ length: 30 }, (_, i): Msg => ({ kind: "user", key: `m${300 + i}`, text: `Message ${300 + i} ` + "with a few more words ".repeat(6), metadata: null }));
    s.window = { ...s.window, total: 330, startIndex: 300, hasOlder: id === "a" };
    return s;
  });
  await page.addInitScript(({ states, sidebar, ui }) => {
    Object.defineProperty(window, "__exoApp", {
      configurable: true,
      set(app: App) {
        Object.defineProperty(window, "__exoApp", { value: app });
        if (app.bridge.kind !== "fake") throw Error("Expected FakeBridge");
        const bridge = app.bridge as FakeBridge;
        bridge.ssh.state = "waiting";
        bridge.storage.set("ui", JSON.stringify(ui));
        bridge.storage.set("cache/sidebar", JSON.stringify(sidebar));
        for (const state of states) bridge.storage.set("cache/conv/" + state.convId, JSON.stringify({ v: 1, savedAt: Date.now(), state }));
        // Older pages answer after a round trip.
        (window as any).pages = 0;
        app.loadOlder = (convId) => {
          const store = app.transcripts.get(convId);
          const s = store.current;
          if (!s.window.hasOlder || store.loadingOlder.value) return;
          store.loadingOlder.value = true;
          setTimeout(() => {
            const cur = store.current;
            const from = Math.max(0, cur.window.startIndex - 12);
            const older = Array.from({ length: cur.window.startIndex - from }, (_, i) => ({
              kind: "user" as const, key: `m${from + i}`, text: `Message ${from + i} ` + "with a few more words ".repeat(6), metadata: null,
            }));
            (window as any).pages += 1;
            store.loadingOlder.value = false;
            store.state.value = { ...cur, loaded: true, fromCache: false, messages: [...older, ...cur.messages], window: { ...cur.window, startIndex: from, hasOlder: from > 0 } };
          }, 220);
        };
      },
    });
  }, { states, sidebar: { v: 2, conversations: [summary("a", { ownerChat: opts.view === "chat" }), summary("b")], folders: [] }, ui: { page: opts.page, openConvId: "a" } });
  await page.goto("https://offline.test/?bridge=fake&safe=47,34");
  await page.locator(".transcript").first().waitFor({ state: "attached" });
  await page.evaluate(() => {
    const app = (window as any).__exoApp as App;
    const store = app.transcripts.get("a");
    store.loading.value = false;
    store.state.value = { ...store.current, loaded: true, fromCache: false };
  });
  await wait(400);
  return { page, close: () => context.close() };
}

const at = (page: Awaited<ReturnType<typeof open>>["page"]) => page.evaluate(() => {
  const pager = document.querySelector<HTMLElement>(".pager")!;
  return { left: pager.scrollLeft / pager.clientWidth, page: ((window as any).__exoApp as App).ui.page.peek() };
});

try {
  await check("tap: a chat tapped before the swipe back has settled", async () => {
    const { page, close } = await open({ page: "chat" });
    await page.evaluate(() => {
      const pager = document.querySelector<HTMLElement>(".pager")!;
      pager.scrollLeft = pager.clientWidth;
      // The pager reports the new page only once scrolling has paused.
      requestAnimationFrame(() => requestAnimationFrame(() => ((window as any).__exoApp as App).openConversation("b")));
    });
    await wait(1500);
    assert.deepEqual(await at(page), { left: 2, page: "chat" });
    await close();
  });

  await check("tap: iOS drops the slide", async () => {
    const { page, close } = await open({ page: "sidebar" });
    await page.evaluate(() => {
      const pager = document.querySelector<HTMLElement>(".pager")!;
      const real = pager.scrollTo.bind(pager);
      pager.scrollTo = ((o: ScrollToOptions) => { if (o.behavior !== "smooth") real(o); }) as typeof pager.scrollTo;
      ((window as any).__exoApp as App).openConversation("b");
    });
    await wait(700);
    assert.deepEqual(await at(page), { left: 2, page: "chat" });
    await close();
  });

  for (const view of ["chat", "messages"] as const) {
    await check(`scroll: swiping up keeps going while pages load (${view})`, async () => {
      const { page, close } = await open({ page: "chat", view });
      const cdp = await page.context().newCDPSession(page);
      const top = () => page.evaluate(() => {
        const sc = document.querySelector<HTMLElement>(".transcript")!;
        const edge = sc.getBoundingClientRect().top;
        const row = [...sc.querySelectorAll<HTMLElement>(".vrows > [data-key^=m]")].find((r) => r.getBoundingClientRect().bottom > edge + 1)!;
        const box = row.getBoundingClientRect();
        // Position in rows: a row's share above the edge counts.
        return Number(row.dataset.key!.slice(1)) + (edge - box.top) / box.height;
      });
      const positions: number[] = [await top()];
      for (let swipe = 0; swipe < 14; swipe++) {
        await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: 200, y: 180 }] });
        for (let y = 180; y <= 660; y += 48) { await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: 200, y }] }); await wait(8); }
        await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        positions.push(await top());
      }
      const moved = positions.slice(1).map((p, i) => positions[i]! - p);
      console.log(`     rows per swipe ${moved.map((m) => m.toFixed(1)).join(" ")} | pages ${await page.evaluate(() => (window as any).pages)}`);
      // Every swipe moves the text about as far as the finger.
      assert.ok(Math.min(...moved) > 0.8 * moved[0]!, "a swipe was swallowed");
      // Once the pages are in, letting go leaves the text where the finger left it.
      await wait(1500);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: 200, y: 200 }] });
      for (let y = 200; y <= 500; y += 20) { await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: 200, y }] }); await wait(8); }
      await wait(300);
      const before = await top();
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await wait(900);
      assert.ok(Math.abs(await top() - before) < 0.1, `moved by itself at rest: ${before} -> ${await top()}`);
      await close();
    });
  }

  await check("scroll: a jump to the top rests on the loaded messages", async () => {
    const { page, close } = await open({ page: "chat", view: "chat" });
    await page.evaluate(() => { ((window as any).__exoApp as App).loadOlder = () => {}; document.querySelector<HTMLElement>(".transcript")!.scrollTop = 0; });
    await wait(500);
    const seen = await page.evaluate(() => {
      const sc = document.querySelector<HTMLElement>(".transcript")!;
      const first = sc.querySelector<HTMLElement>('.vrows > [data-key="m300"]')!;
      return { share: (first.getBoundingClientRect().top - sc.getBoundingClientRect().top) / sc.clientHeight, spinner: !!document.querySelector(".older-status .spinner") };
    });
    assert.ok(Math.abs(seen.share - 0.5) < 0.05, `first message at ${seen.share.toFixed(2)} of the view`);
    assert.ok(seen.spinner);
    await close();
  });

  await check("scroll: reaching the beginning", async () => {
    const { page, close } = await open({ page: "chat", view: "chat" });
    for (let i = 0; i < 60; i++) {
      await page.evaluate(() => { const sc = document.querySelector<HTMLElement>(".transcript")!; sc.scrollTop = 0; });
      await wait(260);
      if (await page.evaluate(() => !((window as any).__exoApp as App).transcripts.get("a").current.window.hasOlder)) break;
    }
    // The rows above mount with their real heights; each rest settles the difference.
    for (let i = 0; i < 2; i++) { await wait(500); await page.evaluate(() => { document.querySelector<HTMLElement>(".transcript")!.scrollTop = 0; }); }
    await wait(400);
    const seen = await page.evaluate(() => {
      const sc = document.querySelector<HTMLElement>(".transcript")!;
      const first = sc.querySelector<HTMLElement>('.vrows > [data-key="m0"]')!;
      return { gap: Math.round(first.getBoundingClientRect().top - sc.getBoundingClientRect().top), text: sc.querySelector(".history-edge")!.textContent };
    });
    assert.ok(seen.gap >= 0 && seen.gap < 120, `first message ${seen.gap}px from the top`);
    assert.equal(seen.text, "Beginning of conversation");
    await close();
  });
} finally {
  await browser.close();
}
if (failures.length) process.exit(1);
