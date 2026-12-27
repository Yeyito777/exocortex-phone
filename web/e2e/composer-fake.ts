/**
 * Offline, mobile composer input probe. Build with bun run vite build, then
 * bun e2e/composer-fake.ts [dist ...]. Alternates builds in the same browser.
 */
import assert from "node:assert/strict";
import { chromium, devices, webkit } from "playwright-core";
import type { FakeBridge } from "../src/bridge/fake";
import type { App } from "../src/state/app";
import { emptyTranscript } from "../src/state/transcript/model";
import { summary } from "../test/fake-daemon";

const state = emptyTranscript("c1");
state.loaded = true;
state.window.total = 400;
for (let i = 0; i < state.window.total; i++) {
  state.messages.push({ kind: "user", text: "Cached question ".repeat(6) + i, key: `u:${i}`, idx: i, metadata: null });
}
const sidebar = { v: 2, conversations: [summary("c1")], folders: [] };
const dirs = process.argv.length > 2 ? process.argv.slice(2) : ["dist"];
const executablePath = process.env.EXO_E2E_CHROMIUM;
const browser = executablePath ? await chromium.launch({ executablePath }) : await webkit.launch();
try {
  for (const dir of dirs) {
    const page = await browser.newPage({ ...devices["iPhone 13"], reducedMotion: "reduce", serviceWorkers: "block" });
    page.setDefaultTimeout(15000);
    // Renderer thread CPU time is less sensitive to a busy shared host.
    const session = executablePath ? await page.context().newCDPSession(page) : null;
    await session?.send("Performance.enable", { timeDomain: "threadTicks" });
    const layoutMs = async () => {
      const metrics = await session?.send("Performance.getMetrics");
      return (metrics?.metrics.find(m => m.name === "LayoutDuration")?.value ?? 0) * 1000;
    };
    const errors: Error[] = [];
    page.on("pageerror", (error) => errors.push(error));
    await page.route("**/*", async (route) => {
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
          if (window.name) storage.set("drafts/c1", window.name);
        },
      });
    }, { sidebar, state });
    await page.goto("https://offline.test/?bridge=fake&safe=47,34");
    await page.waitForFunction(() => !!document.querySelector(".transcript.placed")?.textContent?.includes("Cached question"));
    const editor = page.locator(".composer-grow textarea");
    await editor.focus();
    for (const [scenario, text] of [
      ["short", "hello "],
      ["tail", "import { example } from './a/synthetic/path'; // 📝 café\n".repeat(900)],
      ["middle", "example line with spaces and a long wrapped sentence ending here.\n".repeat(750)],
    ] as const) {
      await page.keyboard.insertText(text);
      const before = await layoutMs();
      const stats = await editor.evaluate(async (el: HTMLTextAreaElement, scenario) => {
        const app = (window as any).__exoApp as App;
        const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        const mirror = document.querySelector(".composer-mirror")!;
        const mid = scenario === "middle";
        const at = mid ? el.value.indexOf("\n", el.value.length / 2) : el.value.length;
        el.setSelectionRange(at, at);
        await frame();
        await frame();
        const durations: number[] = [];
        const frames: number[] = [];
        let mutations = 0, chars = 0, inputs = 0;
        const observer = new MutationObserver((records) => {
          mutations += records.length;
          for (const r of records) for (const n of r.addedNodes) chars += n.textContent?.length ?? 0;
        });
        observer.observe(mirror, { childList: true });
        const input = () => { inputs++; };
        el.addEventListener("input", input);
        for (let i = 0; i < 24; i++) {
          const start = performance.now();
          if (!document.execCommand("insertText", false, "x")) throw Error("insert failed");
          durations.push(performance.now() - start);
          await frame();
          frames.push(performance.now() - start);
        }
        observer.disconnect();
        el.removeEventListener("input", input);
        await app.flush();
        const raw = (app.bridge as FakeBridge).storage.get("drafts/c1")!;
        if (JSON.parse(raw).text !== el.value || app.drafts.get("c1") !== el.value) throw Error("draft mismatch");
        window.name = raw;
        const report = (arr: number[]) => {
          const sorted = arr.sort((a, b) => a - b);
          return [0.5, 0.95].map(p => +sorted[Math.floor(p * sorted.length)]!.toFixed(1));
        };
        return {
          inputs, mutations, chars, insertMs: report(durations), frameMs: report(frames),
          height: el.clientHeight, bottom: el.scrollHeight - el.scrollTop - el.clientHeight,
          caret: el.selectionEnd,
        };
      }, scenario);
      const at = scenario === "middle" ? text.indexOf("\n", text.length / 2) : text.length;
      const expected = text.slice(0, at) + "x".repeat(24) + text.slice(at);
      assert.equal(stats.inputs, 24);
      assert.equal(stats.caret, at + 24);
      assert.ok(await editor.inputValue() === expected);
      if (scenario === "tail") assert.ok(Math.abs(stats.bottom) <= 1);
      const layoutCpuMs = session ? Math.round(await layoutMs() - before) : undefined;
      console.log(dir, scenario, JSON.stringify({ ...stats, layoutCpuMs }));
      if (scenario === "middle") {
        assert.ok(stats.chars < text.length * 2, "editing one line must not recopy the whole draft on each frame");
      }
      await editor.selectText();
    }
    const expected = await editor.inputValue();
    await page.reload();
    await page.waitForFunction(expected => document.querySelector<HTMLTextAreaElement>(".composer-grow textarea")?.value === expected, expected);
    // Independently measure the full text at a caret deep inside a
    // capped draft. Exercise wrapping, moving lines and width changes.
    const checkCaret = async (at: number) => {
      const result = await editor.evaluate(async (el: HTMLTextAreaElement, at) => {
        el.focus();
        el.setSelectionRange(at, at);
        el.dispatchEvent(new Event("selectionchange", { bubbles: true }));
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const mirror = document.querySelector<HTMLElement>(".composer-mirror")!;
        const full = mirror.cloneNode(false) as HTMLElement;
        const marker = document.createElement("span");
        marker.textContent = "\u200b";
        full.append(el.value.slice(0, at), marker, el.value.slice(at) + " ");
        mirror.after(full);
        const rect = marker.getBoundingClientRect();
        const top = rect.top - full.getBoundingClientRect().top - el.scrollTop;
        full.remove();
        return { top, bottom: top + rect.height, height: el.clientHeight };
      }, at);
      assert.ok(result.top >= -1 && result.bottom <= result.height + 1, `hidden caret at ${at}: ${JSON.stringify(result)}`);
    };
    const prefix = "An example with a long wrapped sentence, a café and a tab.\t\n".repeat(180);
    const para = "長い文 several words 📝 and another longword".repeat(12);
    await editor.fill(prefix + para + "\ntrailing\n".repeat(180));
    await checkCaret(prefix.length + 3);
    await checkCaret(prefix.length + para.length - 3);
    await page.setViewportSize({ width: 844, height: 390 });
    await checkCaret(prefix.length + 20);
    await checkCaret(prefix.length + para.length);
    await page.setViewportSize({ width: 390, height: 844 });
    await checkCaret(prefix.length - 1);
    await checkCaret(prefix.length);
    // Crossing the cap must grow/shrink normally. Highlighted text is visible
    // through the editor, so it always needs the full mirror.
    const heights: number[] = [];
    for (const value of ["a", "a\nb\nc\nd\ne", "a\nb\nc\nd\ne\n", "/help\na\nb\nc\nd\ne\nf", "a\nb\nc\nd\ne\nf", "a"]) {
      await editor.fill(value);
      heights.push(await editor.evaluate((el: HTMLTextAreaElement) => el.clientHeight));
      const mirror = page.locator(".composer-mirror");
      if (value.startsWith("/")) {
        assert.equal(await mirror.textContent(), value + " ");
        assert.equal(await mirror.locator(".cmd").textContent(), "/help");
      } else {
        assert.equal(await mirror.locator(".cmd").count(), 0);
      }
    }
    assert.deepEqual(heights, [44, 136, 159, 159, 159, 44]);
    // A command typed just after a drag should highlight the scrolled lines.
    await editor.fill("example\n".repeat(40) + "here ");
    await editor.evaluate(async (el: HTMLTextAreaElement) => {
      const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
      await frame();
      await frame();
      el.dispatchEvent(new TouchEvent("touchstart"));
      el.scrollTop -= 40;
      await frame();
      await frame();
      el.scrollTop = el.scrollHeight;
      await frame();
      await frame();
      el.dispatchEvent(new TouchEvent("touchend"));
      document.execCommand("insertText", false, "/go");
    });
    const scroll = await editor.evaluate((el: HTMLTextAreaElement) => ({
      editor: el.scrollTop, mirror: document.querySelector(".composer-mirror")!.scrollTop,
    }));
    assert.equal(await page.locator(".composer-mirror .cmd").textContent(), "/go");
    assert.ok(scroll.editor > 0 && Math.abs(scroll.editor - scroll.mirror) <= 1);
    assert.equal(errors.length, 0);
    await page.close();
  }
} finally {
  await browser.close();
}
