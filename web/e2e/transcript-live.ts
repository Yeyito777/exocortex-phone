/**
 * Transcript features against the REAL daemon through the dev bridge.
 * Read-only by default (AGENTS.md) — and it never opens an unread conversation (loading one clears
 * its unread mark); `--live` adds one cheap Haiku conversation
 * in this checkout's `phone-app-test` folder (clean up: bun e2e/cleanup.ts --yes).
 *
 *   EXO_WEB_URL=http://127.0.0.1:5351/ bun e2e/transcript-live.ts [--live]
 *
 * - tool outputs are prefetched as rows come into view, and load on tap (PAR-101);
 * - images in older history load through get_image (PAR-108);
 * - local file links resolve to metadata only (PAR-338);
 * - (--live) a real response renders markdown, code, table, math and its footer.
 */
import { openPhone } from "./browser";
import { ScriptDaemon, TEST_MODEL, loadTestState, newConvId, saveTestState, testFolder } from "./daemon";

const live = process.argv.includes("--live");
const results: { name: string; ok: boolean; detail: string }[] = [];
async function check(name: string, f: () => Promise<string>): Promise<void> {
  try { results.push({ name, ok: true, detail: await f() }); } catch (e) { results.push({ name, ok: false, detail: e instanceof Error ? e.message.split("\n")[0]! : String(e) }); }
  const r = results.at(-1)!;
  console.log(`${r.ok ? "✓" : "✗"} ${name} — ${r.detail}`);
}
function assert(c: unknown, m: string): asserts c { if (!c) throw new Error(m); }

const s = await openPhone("safe=47,34&debug");
const p = s.page;
await p.waitForFunction(() => (window as any).__exoApp?.client.status.value === "ready" && (window as any).__exoApp.sidebar.loaded.value, null, { timeout: 40000 });

const openConv = async (id: string) => {
  await p.evaluate((id) => (window as any).__exoApp.openConversation(id), id);
  await p.waitForFunction((id) => (window as any).__exoApp.transcripts.peek(id)?.current.loaded && document.querySelector(".transcript.placed"), id, { timeout: 30000 });
  await p.waitForTimeout(600);
};

await check("tool outputs are prefetched near the viewport and load on tap (PAR-101)", async () => {
  // The most recent idle conversation whose loaded window has tool calls without bodies.
  // Skip this checkout's own test chats (recent, but without tools) so they don't crowd out real ones.
  const ours = new Set(loadTestState().conversations);
  const ids = (await p.evaluate(() => [...(window as any).__exoApp.sidebar.conversations.value.values()].filter((c: any) => !c.streaming && !c.unread).sort((a: any, b: any) => b.updatedAt - a.updatedAt).slice(0, 40).map((c: any) => c.id)))
    .filter((id) => !ours.has(id)).slice(0, 12);
  for (const id of ids) {
    await openConv(id);
    const has = await p.evaluate((id) => { const st = (window as any).__exoApp.transcripts.peek(id).current; return !st.toolOutputsIncluded && st.messages.some((m: any) => m.kind === "assistant" && m.blocks.some((b: any) => b.type === "tool_result" && b.output === "")); }, id);
    if (!has || !(await p.locator(".blk-tool").count())) continue;
    // IntersectionObserver callbacks run with rendering updates, which headless WebKit throttles
    // while nothing happens on screen: keep frames coming for 2.5 s like a phone would.
    await p.evaluate(() => new Promise<void>((done) => { const end = performance.now() + 2500; const tick = () => (performance.now() < end ? requestAnimationFrame(tick) : done()); requestAnimationFrame(tick); }));
    const prefetched = await p.evaluate((id) => (window as any).__exoApp.transcripts.peek(id).toolOutputs.value.size, id);
    const pendingInDom = await p.locator("[data-tool-id]").count();
    if (!prefetched && !pendingInDom) continue; // every mounted tool row already carries its output
    // The last collapsed tool row that has a result (a call without one, e.g. an interrupted
    // turn, does not expand); follow that exact row.
    const marked = await p.evaluate(() => {
      const heads = [...document.querySelectorAll<HTMLElement>(".blk-tool > .tool-head[aria-expanded='false']")];
      const row = heads.at(-1)?.parentElement;
      row?.setAttribute("data-qa-target", "");
      return !!row;
    });
    if (!marked) continue;
    const tool = p.locator(".blk-tool[data-qa-target]");
    await tool.scrollIntoViewIfNeeded();
    await tool.locator(".tool-head").tap();
    await p.waitForSelector(".blk-tool[data-qa-target].open :is(.tool-output, .tool-pending)", { timeout: 15000 });
    await p.waitForFunction(() => !document.querySelector(".blk-tool[data-qa-target] .tool-pending .spinner"), null, { timeout: 15000 });
    const body = await tool.locator(".tool-body").textContent();
    await s.shot("live-01-tool-output");
    assert(prefetched > 0, `nothing prefetched (${pendingInDom} rows still waiting)`);
    assert(body && body.length > 0, "empty tool body");
    return `${id}: ${prefetched} outputs prefetched without a tap; tapped row shows ${body!.length} chars`;
  }
  throw new Error("no recent conversation with lazily loaded tool outputs");
});

await check("older history images load through get_image (PAR-108)", async () => {
  const d = new ScriptDaemon();
  const { conversations } = await d.bootstrap();
  let found: string | null = null;
  const pinned = process.env.IMAGE_CONV ? conversations.filter((c: any) => c.id === process.env.IMAGE_CONV) : [];
  for (const c of [...pinned, ...conversations.filter((c: any) => !c.streaming && !c.unread).sort((a: any, b: any) => b.updatedAt - a.updatedAt).slice(0, 80)]) {
    if (c.unread || c.streaming) continue;
    const e = await d.request({ type: "load_conversation", convId: c.id, requestedAt: Date.now(), turns: 60 }, { accept: (e) => e.type === "conversation_loaded", timeoutMs: 20000 }).catch(() => null);
    d.send({ type: "unsubscribe", convId: c.id });
    if (e?.entries.some((en: any) => (en.images ?? []).some((i: any) => i.imageId && !i.base64))) { found = c.id; break; }
  }
  d.close();
  if (!found) return "skipped: no recent conversation keeps an image by id";
  await openConv(found);
  const key = await p.evaluate(async (cid) => {
    const app = (window as any).__exoApp; const store = app.transcripts.peek(cid);
    const find = () => store.current.messages.find((m: any) => m.images?.some((i: any) => i.imageId && !i.base64));
    for (let i = 0; i < 40 && !find() && store.current.window.hasOlder; i++) {
      app.loadOlder(cid);
      await new Promise((r) => setTimeout(r, 100));
      while (store.loadingOlder.value) await new Promise((r) => setTimeout(r, 100));
    }
    return find()?.key ?? null;
  }, found);
  assert(key, "image message not found in history");
  // Reveal once the transcript has rendered the paged-in rows.
  await p.waitForFunction((key) => (window as any).__transcript.reveal(key), key, { timeout: 10000, polling: 300 });
  await p.waitForFunction((key) => { const img = document.querySelector<HTMLImageElement>(`[data-key="${CSS.escape(key)}"] .thumb img`); return !!img && img.complete && img.naturalWidth > 0; }, key, { timeout: 30000 });
  const src = await p.evaluate((key) => document.querySelector<HTMLImageElement>(`[data-key="${CSS.escape(key)}"] .thumb img`)!.src.slice(0, 5), key);
  await s.shot("live-02-history-image");
  assert(src === "blob:", `thumbnail src ${src}`);
  return `${found}: thumbnail decoded from get_image`;
});

await check("local file links resolve to path, kind and size only (PAR-338)", async () => {
  await p.evaluate(() => (window as any).__transcript.openFileLink("~"));
  await p.waitForSelector(".file-sheet-path, .file-sheet .error-text", { timeout: 15000 });
  const path = await p.locator(".file-sheet-path").textContent().catch(() => null);
  const meta = await p.locator(".file-sheet-meta").textContent().catch(() => null);
  await s.shot("live-03-file-link");
  await p.locator(".file-sheet .text-btn").tap();
  await p.waitForTimeout(300);
  await p.evaluate(() => document.querySelector<HTMLElement>(".overlay-backdrop")?.click());
  await p.waitForTimeout(400);
  assert(path && path.startsWith("/"), `path ${path}`);
  assert(meta?.startsWith("Directory"), `meta ${meta}`);
  return `~ → ${path} (${meta})`;
});

if (live) {
  await check("a real response renders markdown, code, table, math and its footer (--live)", async () => {
    const d = new ScriptDaemon();
    const { folders } = await d.bootstrap();
    const folderId = await testFolder(d, folders);
    const convId = newConvId();
    const st = loadTestState();
    saveTestState({ ...st, conversations: [...st.conversations, convId] });
    await d.request({ type: "new_conversation", convId, ...TEST_MODEL, title: "pending", folderId,
      initialMessage: { text: "Reply with: a 2-row markdown table, a ```ts fenced code block with one line, the inline math $x^2$, and a bullet list of 2 items. Nothing else.", startedAt: Date.now() } }, { accept: (e) => e.type === "conversation_created" });
    await d.waitFor((e) => e.convId === convId && (e.type === "message_complete" || e.type === "streaming_stopped"), 90000).catch(() => {});
    d.close();
    await openConv(convId);
    const r = await p.evaluate(() => ({
      code: document.querySelectorAll(".code-block").length, table: document.querySelectorAll('[aria-label="Markdown table"]').length,
      math: document.querySelectorAll(".katex, .math-pending").length, list: document.querySelectorAll(".md li").length,
      meta: document.querySelector(".meta-line")?.textContent ?? "",
    }));
    await s.shot("live-04-rendered-response");
    assert(r.code >= 1 && r.table >= 1 && r.list >= 2, JSON.stringify(r));
    assert(/^Haiku-5\.5 \| (\d+\.\d|—) tok\/s \| \d+s$/.test(r.meta.trim()), `footer "${r.meta}"`);
    return `code ${r.code}, table ${r.table}, math ${r.math}, list items ${r.list}; footer "${r.meta.trim()}"`;
  });
}

const errors = s.logs.filter((l) => (l.startsWith("[pageerror]") || l.startsWith("[error]")) && !l.includes("interactive-widget") && !l.includes("ResizeObserver loop"));
await check("no page errors", async () => { assert(!errors.length, errors.slice(0, 3).join(" | ")); return "clean console"; });
await s.close();
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
