/** Offline viewer retry. Run with EXO_FIELD_DIST pointing to a private Vite build. */
import assert from "node:assert/strict";
import { chromium, devices } from "playwright-core";
import type { FakeBridge } from "../src/bridge/fake";
import type { App } from "../src/state/app";
import { emptyTranscript } from "../src/state/transcript/model";
import { summary } from "../test/fake-daemon";

const dist = process.env.EXO_FIELD_DIST;
assert(dist);
const browser = await chromium.launch({
  executablePath: process.env.EXO_E2E_CHROMIUM,
  args: ["--disable-background-networking", "--host-resolver-rules=MAP * ~NOTFOUND"],
});
try {
  const page = await browser.newPage({ ...devices["iPhone 13"], offline: true, serviceWorkers: "block" });
  page.setDefaultTimeout(4000);
  const errors: Error[] = [];
  page.on("pageerror", err => errors.push(err));
  await page.route("**/*", route => {
    const { origin, pathname } = new URL(route.request().url());
    if (origin !== "https://offline.test" || !/^\/(assets\/[\w.-]+)?$/.test(pathname)) return route.abort();
    return route.fulfill({ path: dist + (pathname === "/" ? "/index.html" : pathname) });
  });
  const state = emptyTranscript("c1");
  state.loaded = true;
  state.messages = [{
    kind: "user", text: "Photo", key: "u", metadata: null,
    images: [{ mediaType: "image/png", base64: "", imageId: "a".repeat(64), sizeBytes: 70 }],
  }];
  state.window.total = 1;
  await page.addInitScript(({ state, sidebar }) => {
    Object.defineProperty(window, "__exoApp", {
      configurable: true,
      set(app: App) {
        Object.defineProperty(window, "__exoApp", { value: app });
        if (app.bridge.kind !== "fake") throw new Error("Expected FakeBridge");
        const bridge = app.bridge as FakeBridge;
        const { storage } = bridge;
        bridge.handlers["channel.write"] = ({ data, channelId }) => {
          const cmd = JSON.parse(data);
          if (cmd.type === "ping") bridge.channels.get(channelId)?.push(JSON.stringify({ type: "pong", reqId: cmd.reqId }));
        };
        storage.set("ui", JSON.stringify({ page: "chat", openConvId: "c1" }));
        storage.set("cache/sidebar", JSON.stringify(sidebar));
        storage.set("cache/conv/c1", JSON.stringify({ v: 1, savedAt: Date.now(), state }));
        const good = document.createElement("canvas").toDataURL().split(",")[1];
        let fullSize = 0;
        const request = app.client.request.bind(app.client);
        Object.defineProperty(app.client, "request", { value: (cmd: Parameters<typeof request>[0], options?: Parameters<typeof request>[1]) => {
          if (cmd.type !== "get_image") return request(cmd, options);
          const broken = cmd.width === 2048 && ++fullSize === 1;
          document.documentElement.dataset.requests = String(fullSize);
          return Promise.resolve({ type: "image_data", imageId: cmd.imageId, width: 300, height: 150,
            format: "png", base64: broken ? good!.slice(0, 16) : good });
        } });
      },
    });
  }, { state, sidebar: { v: 2, conversations: [summary("c1", { ownerChat: true })], folders: [] } });
  await page.goto("https://offline.test/?bridge=fake&safe=47,34");
  await page.locator(".thumb").click();
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await page.waitForFunction(() => document.documentElement.dataset.requests === "2" ||
    document.querySelector(".viewer-status-title")?.textContent === "Image unavailable");
  assert.equal(await page.locator("html").getAttribute("data-requests"), "2", "Retry should fetch fresh image bytes");
  await page.locator(".zoom-img").waitFor();
  assert.deepEqual(errors, []);
  console.log("Offline viewer decoded a fresh image after Retry.");
} finally {
  await browser.close();
}
