/**
 * Always-on model-attached images (PAR-400) in WebKit (iPhone 13), no daemon
 * (`?bridge=fake`): the daemon's events are injected through
 * `window.__exoApp`. Screenshots go to web/.artifacts/images-*.png.
 *
 *   bun run build && EXO_BRIDGE_PORT=5357 bun run serve:dist
 *   EXO_WEB_URL=http://127.0.0.1:5357/ bun e2e/images.ts
 */
import { openPhone } from "./browser";

const results: { name: string; ok: boolean; detail: string }[] = [];
async function check(name: string, f: () => Promise<string>): Promise<void> {
  try { results.push({ name, ok: true, detail: await f() }); } catch (e) { results.push({ name, ok: false, detail: e instanceof Error ? e.message.split("\n")[0]! : String(e) }); }
  const r = results.at(-1)!;
  console.log(`${r.ok ? "✓" : "✗"} ${name} — ${r.detail}`);
}
function assert(c: unknown, m: string): asserts c { if (!c) throw new Error(m); }

const s = await openPhone("bridge=fake&safe=47,34");
const p = s.page;
await p.waitForFunction(() => !!(window as any).__exoApp, null, { timeout: 15000 });

await p.evaluate(() => {
  const app = (window as any).__exoApp;
  // Serve every get_image preview from a canvas drawing (no daemon here).
  const c = document.createElement("canvas");
  c.width = 640; c.height = 360;
  const g = c.getContext("2d")!;
  const grad = g.createLinearGradient(0, 0, 640, 360);
  grad.addColorStop(0, "#1d9bf0"); grad.addColorStop(1, "#0b1530");
  g.fillStyle = grad; g.fillRect(0, 0, 640, 360);
  g.fillStyle = "#e6edf3";
  [6.1, 7.4, 5.8, 8.0, 7.2, 6.6, 7.9].forEach((h, i) => g.fillRect(60 + i * 78, 330 - h * 34, 46, h * 34));
  const url = c.toDataURL("image/png");
  const request = app.client.request.bind(app.client);
  (window as any).viewerRequests = 0;
  app.client.request = async (cmd: any, options: any) => {
    if (cmd.type !== "get_image") return request(cmd, options);
    if (cmd.width === 2048 && ++(window as any).viewerRequests === 1) throw new Error("Image unavailable");
    return { type: "image_data", reqId: cmd.reqId, imageId: cmd.imageId, format: "png",
      base64: url.split(",")[1], width: 640, height: 360 };
  };
  const id = "a".repeat(64);
  const entries = [
    { type: "user", text: "Plot last week's sleep hours and attach the chart.", metadata: { startedAt: 1, endedAt: 1, model: "claude-opus-5-5", tokens: 0 } },
    { type: "ai", blocks: [
      { type: "tool_call", toolCallId: "c1", toolName: "attach", input: { paths: ["sleep.png"] }, summary: "sleep.png" },
      { type: "tool_result", toolCallId: "c1", toolName: "attach", output: "Attached 1 image", isError: false, images: [{ id, mediaType: "image/png", width: 640, height: 360, sizeBytes: 20000, name: "sleep.png" }] },
      { type: "text", text: "Here's last week's sleep. Want me to add a 7-day average line?" },
    ], metadata: { startedAt: 2, endedAt: 9000, model: "claude-opus-5-5", tokens: 120 } },
  ];
  const store = app.transcripts.get("demo");
  store.dispatch({ type: "conversation_loaded", convId: "demo", provider: "anthropic", model: "claude-opus-5-5", effort: "high", fastMode: false, entries,
    historyStartIndex: 0, historyTotalEntries: 2, hasOlderHistory: false, contextTokens: 1000, toolOutputsIncluded: true });
  app.ui.openConvId.value = "demo";
  app.setPage("chat");
});
await p.waitForFunction(() => document.querySelector(".transcript.placed"), null, { timeout: 10000 });


await check("model-attached images render with no daemon flag (PAR-400)", async () => {
  await p.waitForSelector(".image-strip img", { timeout: 5000 });
  await s.shot("images-attached");
  return `${await p.locator(".image-strip img").count()} thumbnail`;
});

await check("Viewer Retry requests a failed full image again exactly once", async () => {
  await p.locator(".image-strip .thumb").first().click({ timeout: 5000 });
  const retry = p.getByRole("button", { name: "Retry", exact: true });
  await retry.waitFor({ state: "visible", timeout: 5000 });
  const count = () => p.evaluate(() => (window as any).viewerRequests);
  assert(await count() === 1, "failed image retried during rendering");
  await retry.click();
  await p.waitForFunction(() => (window as any).viewerRequests === 2, null, { timeout: 2000 });
  await p.waitForSelector(".zoom-img", { timeout: 5000 });
  assert(await count() === 2, "unexpected extra image requests");
  return "decoded after two requests";
});

await s.close();
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
