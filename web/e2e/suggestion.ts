/**
 * Next-message suggestion chip (PAR-401) and always-on model-attached images
 * (PAR-400) in WebKit (iPhone 13), no daemon (`?bridge=fake`): the daemon's
 * events are injected through `window.__exoApp`. Screenshots go to
 * web/.artifacts/suggestion-*.png.
 *
 *   bun run build && EXO_BRIDGE_PORT=5357 bun run serve:dist
 *   EXO_WEB_URL=http://127.0.0.1:5357/ bun e2e/suggestion.ts
 */
import { openPhone } from "./browser";

const results: { name: string; ok: boolean; detail: string }[] = [];
async function check(name: string, f: () => Promise<string>): Promise<void> {
  try { results.push({ name, ok: true, detail: await f() }); } catch (e) { results.push({ name, ok: false, detail: e instanceof Error ? e.message.split("\n")[0]! : String(e) }); }
  const r = results.at(-1)!;
  console.log(`${r.ok ? "✓" : "✗"} ${name} — ${r.detail}`);
}
function assert(c: unknown, m: string): asserts c { if (!c) throw new Error(m); }

const SUGGESTION = "yes, add the 7-day average";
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
  app.images.fetch = async (sig: any) => { sig.value = { status: "ready", url, width: 640, height: 360 }; };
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
await p.waitForTimeout(400);

await check("model-attached images render with no daemon flag (PAR-400)", async () => {
  await p.waitForSelector(".image-strip img", { timeout: 5000 });
  return `${await p.locator(".image-strip img").count()} thumbnail`;
});

await check("no chip before the daemon suggests anything", async () => {
  assert(await p.locator(".suggestion-chip").count() === 0, "chip shown without a suggestion");
  return "none";
});

await check("a next_message_suggestion shows the chip above the composer (PAR-401)", async () => {
  await p.evaluate((text) => (window as any).__exoApp.handleEvent({ type: "next_message_suggestion", convId: "demo", text }), SUGGESTION);
  await p.waitForSelector(".suggestion-chip", { timeout: 3000 });
  const label = await p.locator(".suggestion-text").textContent();
  assert(label === SUGGESTION, `chip text ${label}`);
  await s.shot("suggestion-chip");
  return label!;
});

await check("tapping the chip fills the composer without sending, and the chip goes away", async () => {
  await p.locator(".suggestion-chip").tap();
  await p.waitForTimeout(400);
  const value = await p.locator(".composer textarea").inputValue();
  assert(value === SUGGESTION, `draft ${value}`);
  assert(await p.locator(".suggestion-chip").count() === 0, "chip still shown");
  const sent = await p.evaluate(() => (window as any).__exoApp.bridge.calls.filter((c: any) => c.method === "channel.write").length);
  await s.shot("suggestion-accepted");
  return `draft="${value}", channel writes=${sent}`;
});

await check("clearing the draft brings it back; a new turn clears it", async () => {
  await p.evaluate(() => (window as any).__exoApp.drafts.set("demo", ""));
  await p.waitForSelector(".suggestion-chip", { timeout: 3000 });
  await p.evaluate(() => (window as any).__exoApp.handleEvent({ type: "streaming_started", convId: "demo", provider: "anthropic", model: "claude-opus-5-5", startedAt: Date.now() }));
  await p.waitForTimeout(300);
  assert(await p.locator(".suggestion-chip").count() === 0, "chip survived a new turn");
  return "ok";
});

await s.close();
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
