/**
 * Attachments, voice, image viewer, queue, stop, rewind, replay, compaction
 * (PAR-237…272) in Playwright WebKit (iPhone 13) through the dev bridge, whose
 * media/audio stand-ins (dev/media-stubs.ts) supply photos, documents and a
 * fake recorder.
 *
 *   bun run dev  (or serve:dist)  with EXO_BRIDGE_PORT; EXO_WEB_URL=http://127.0.0.1:<port>/
 *   bun e2e/media.ts [--live] [--transcribe]
 *
 * Default: no daemon mutations (everything happens in an unsent new-chat draft).
 * --transcribe: one real `transcribe_audio` call (speech from macOS `say`), into the draft.
 * --live: one cheap Haiku conversation in the phone-app-test folder: image + document
 *   send, viewer, queue edit/move/remove/pull-back, stop, rewind, /replay, /compact, /trim.
 *   Clean up with `bun e2e/cleanup.ts --yes`.
 * Screenshots: web/.artifacts/media/
 */
import type { Page } from "playwright-core";
import { BASE_URL, openPhone } from "./browser";
import { ScriptDaemon, TEST_MODEL, loadTestState, saveTestState, testFolder } from "./daemon";

const args = new Set(process.argv.slice(2));
const results: { name: string; ok: boolean; detail: string }[] = [];
const THEMES = ["whale", "cerberus", "tonikawa"] as const;

const only = process.argv.find((a) => a.startsWith("--only="))?.slice(7);

async function check(name: string, f: () => Promise<string>): Promise<void> {
  if (only && !name.includes(only) && name !== "no page errors") return;
  const t0 = Date.now();
  try {
    const detail = await f();
    results.push({ name, ok: true, detail: `${detail} (${Date.now() - t0} ms)` });
  } catch (err) {
    results.push({ name, ok: false, detail: err instanceof Error ? err.message : String(err) });
    await s.page.screenshot({ path: `.artifacts/media/fail-${results.length}.png` }).catch(() => {});
  }
  const r = results[results.length - 1]!;
  console.log(`${r.ok ? "✓" : "✗"} ${name} — ${r.detail}`);
}

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

const appEval = <T>(p: Page, f: string): Promise<T> => p.evaluate(`(() => { const app = window.__exoApp; ${f} })()`) as Promise<T>;
const dev = (path: string, body?: unknown) => fetch(new URL(path, BASE_URL), { method: "POST", ...(body ? { body: JSON.stringify(body), headers: { "Content-Type": "application/json" } } : {}) }).then((r) => r.json());
const calls = (): Promise<{ method: string; params: string }[]> => fetch(new URL("/__dev/calls", BASE_URL)).then((r) => r.json());

const s = await openPhone("safe=47,34");
const p = s.page;
const shot = (name: string) => p.screenshot({ path: `.artifacts/media/${name}.png` });
await p.waitForFunction(() => (window as any).__exoApp?.client.status.value === "ready", null, { timeout: 30000 });

async function themed(name: string): Promise<void> {
  for (const t of THEMES) {
    await appEval(p, `app.settings.update({ theme: ${JSON.stringify(t)} });`);
    await p.waitForTimeout(250);
    await shot(`${name}-${t}`);
  }
  await appEval(p, `app.settings.update({ theme: "whale" });`);
}

async function menu(label: string): Promise<void> {
  await p.locator(".cbtn.attach").click();
  // Tap only once the sheet has slid in: a tap aimed at a moving item lands on the backdrop
  // (headless WebKit runs frames irregularly, so a fixed delay is not enough).
  await p.waitForFunction(() => {
    const sheet = document.querySelector(".overlay.shown:last-of-type .sheet");
    const t = sheet && getComputedStyle(sheet).transform;
    return !!t && (t === "none" || /, 0\)$/.test(t));
  }, null, { timeout: 5000 });
  await p.locator(".action-item", { hasText: label }).first().click();
  await p.waitForTimeout(400);
}

/** Open a fresh, empty new-chat draft (no daemon mutation). */
async function freshDraft(): Promise<string> {
  await appEval(p, `app.openConversation(null, { folderId: null }); const d = app.currentDraftId(); app.drafts.clear(d); app.attachments.clear(d); app.voice.discard(d); app.voice.errorFor(d).value = null; return d;`);
  // Let the pager settle on the chat page (a page change suspends recordings).
  for (let i = 0; i < 3; i++) {
    await p.waitForTimeout(700);
    if (await appEval<boolean>(p, `return app.ui.page.value === "chat";`)) break;
    await appEval(p, `app.setPage("chat");`);
  }
  return appEval<string>(p, `return app.currentDraftId();`);
}

await check("attachments: + menu photos/files/paste, tray chips, remove, 6-item cap", async () => {
  const draft = await freshDraft();
  await p.locator(".cbtn.attach").click();
  await p.waitForTimeout(400);
  await themed("01-attach-menu");
  await p.locator(".action-item.cancel").click();
  await p.waitForTimeout(300);
  await menu("Photo library");
  await menu("Browse files");
  await p.waitForSelector(".att-chip:not(.preparing) >> nth=2");
  const names = await p.locator(".att-name").allTextContents();
  assert(names.join(",") === "Photo 1,Photo 2,dev-notes.md", `chips: ${names.join(",")}`);
  assert(await p.locator(".cbtn.send:not(:disabled)").count() === 1, "send not enabled by attachments alone");
  await themed("02-tray");
  await menu("Paste image");
  await menu("Photo library");
  await p.waitForTimeout(300);
  let n = await p.locator(".att-chip:not(.preparing)").count();
  assert(n === 6, `expected 6 chips, got ${n}`);
  // Full: the menu explains the cap and disables imports; a racing import reports it.
  await p.locator(".cbtn.attach").click();
  await p.waitForTimeout(350);
  assert((await p.locator(".action-message").textContent()) === "You can attach up to 6 items to one message.", "menu cap message");
  assert(await p.locator(".action-item:disabled").count() === 4, "imports not disabled at the cap");
  await shot("03a-cap-menu");
  await p.locator(".action-item.cancel").click();
  await p.waitForTimeout(350);
  await appEval(p, `void app.attachments.import(app.currentDraftId(), "camera");`);
  await p.waitForSelector(".composer-error-text");
  const err = await p.locator(".composer-error-text").textContent();
  assert(err === "You can attach up to 6 items to one message.", `cap error: ${err}`);
  await shot("03-cap-error");
  await p.locator('[aria-label="Remove Photo 2"]').click();
  await p.waitForTimeout(250);
  n = await p.locator(".att-chip:not(.preparing)").count();
  assert(n === 5, `remove left ${n}`);
  // Persisted per draft: survives a reload.
  await p.waitForTimeout(700);
  await p.reload();
  await p.waitForFunction(() => (window as any).__exoApp?.attachments.get((window as any).__exoApp.currentDraftId()).length === 5, null, { timeout: 15000 });
  await appEval(p, `app.attachments.clear(${JSON.stringify(draft)});`);
  return "photos named Photo N, document chip, paste, cap message, remove, persisted across reload";
});

await check("document errors: PDF without text, unsupported type", async () => {
  await freshDraft();
  await dev("/__dev/media", { method: "media.pickDocuments", result: { files: [{ name: "scan.pdf", mimeType: "application/pdf", sizeBytes: 9000, base64: "", pageCount: 2 }] } });
  await menu("Browse files");
  const e1 = await p.locator(".composer-error-text").textContent();
  await shot("04-pdf-error");
  await dev("/__dev/media", { method: "media.pickDocuments", result: { files: [{ name: "a.zip", mimeType: "application/zip", sizeBytes: 9000, base64: "UEsDBA==" }] } });
  await menu("Browse files");
  const e2 = await p.locator(".composer-error-text").textContent();
  assert(e1 === "This PDF has no extractable text. Attach page screenshots instead.", `pdf: ${e1}`);
  assert(e2?.startsWith("This file type cannot be attached yet."), `zip: ${e2}`);
  await p.locator(".composer-error-close").click();
  return "old app messages";
});

await check("voice: mic → recording strip with live waveform, pause/resume, cancel discards", async () => {
  await freshDraft();
  await dev("/__dev/audio?say=");
  await p.locator(".cbtn.mic").click();
  await p.waitForSelector(".voice-strip.phase-recording", { timeout: 5000 });
  await p.waitForTimeout(1600);
  const bars = await p.locator(".wf-bar.on").count();
  assert(bars > 3, `waveform flat (${bars} active bars)`);
  const clock = await p.locator(".voice-clock").textContent();
  assert(/0:0[1-2]/.test(clock ?? ""), `clock ${clock}`);
  const h = await p.locator(".composer").evaluate((el) => el.getBoundingClientRect().height);
  assert(h >= 50 && h <= 54, `island height while recording ${h}`);
  await themed("05-recording");
  await p.locator('[aria-label="Pause recording"]').click();
  await p.waitForSelector(".voice-strip.phase-paused");
  await shot("06-paused");
  await p.locator('[aria-label="Resume recording"]').click();
  await p.waitForSelector(".voice-strip.phase-recording");
  await p.waitForTimeout(600);
  await p.locator('[aria-label="Cancel recording"]').click();
  await p.waitForSelector(".voice-strip", { state: "detached" });
  const left = await appEval<number>(p, `return app.voice.saved.value.size;`);
  const list = (await (await fetch(new URL("/__dev/calls", BASE_URL))).json()) as { method: string }[];
  assert(list.filter((c) => c.method === "audio.delete").length >= 1, "segments not deleted on cancel");
  assert(await p.locator(".composer textarea").isVisible(), "editor not back");
  return `waveform ${bars} bars, island ${h.toFixed(0)}px, cancel deleted (${left} saved elsewhere)`;
});

await check("voice: too short is kept with Retry/Discard; swipe away suspends safely", async () => {
  const draft = await freshDraft();
  await dev("/__dev/audio?say=&durationMs=60"); // next recordings are 60 ms of silence: never uploaded
  await p.locator(".cbtn.mic").click();
  await p.waitForSelector(".voice-strip.phase-recording");
  await p.locator('[aria-label="Finish recording and transcribe"]').click();
  await p.waitForSelector(".saved-voice", { timeout: 8000 });
  const err = await p.locator(".composer-error-text").textContent();
  assert(err === "The recording was too short to transcribe.", `error ${err}`);
  await themed("07-saved-recording");
  // Mic is blocked until resolved.
  await p.locator(".cbtn.mic").click();
  const blocked = await p.locator(".composer-error-text").textContent();
  assert(blocked === "Retry or discard the saved recording before recording another.", `blocked: ${blocked}`);
  await p.locator(".saved-voice .btn", { hasText: "Discard recording" }).click();
  await p.waitForSelector(".saved-voice", { state: "detached" });
  // Recording, then leave the chat page: kept as a saved recording.
  await p.locator(".cbtn.mic").click();
  await p.waitForSelector(".voice-strip.phase-recording");
  await p.waitForTimeout(800);
  await appEval(p, `app.setPage("sidebar");`);
  await p.waitForFunction((d) => (window as any).__exoApp.voice.savedFor(d), draft, { timeout: 5000 });
  await appEval(p, `app.setPage("chat");`);
  await p.waitForSelector(".saved-voice");
  await dev("/__dev/audio?durationMs=");
  return "too short kept, new recording blocked, discard, page exit keeps recording";
});

if (args.has("--transcribe")) {
  await check("voice: interruption keeps it across relaunch; Retry transcribes into the draft (1 API call)", async () => {
    const draft = await freshDraft();
    await dev("/__dev/audio?say=" + encodeURIComponent("Hello from the phone test."));
    await appEval(p, `app.drafts.set(${JSON.stringify(draft)}, "Note:");`);
    await p.waitForTimeout(500);
    await appEval(p, `void app.voice.start(${JSON.stringify(draft)});`);
    await p.waitForSelector(".voice-strip.phase-recording");
    await p.waitForTimeout(700);
    const r = await dev("/__dev/audio-interrupt?reason=interruption");
    assert(r.ok, "interrupt hook failed");
    await p.waitForSelector(".saved-voice");
    const msg = await p.locator(".composer-error-text").textContent();
    assert(msg === "Recording saved after interruption. Retry transcription or discard it.", `interrupt message: ${msg}`);
    await p.reload();
    await p.waitForFunction(() => (window as any).__exoApp?.client.status.value === "ready", null, { timeout: 30000 });
    await p.waitForSelector(".saved-voice", { timeout: 10000 });
    await p.locator(".saved-voice .btn", { hasText: "Retry voice" }).click();
    await p.waitForSelector(".voice-strip.phase-transcribing", { timeout: 5000 });
    await shot("08-transcribing");
    await p.waitForSelector(".voice-strip", { state: "detached", timeout: 95000 });
    const text = await appEval<string>(p, `return app.drafts.get(${JSON.stringify(draft)});`);
    await dev("/__dev/audio?say=");
    assert(/^Note: .*hello.*phone/i.test(text), `draft after transcript: ${JSON.stringify(text)}`);
    assert(!(await p.locator(".saved-voice").count()), "saved recording not cleared");
    await shot("09-transcribed");
    await appEval(p, `app.drafts.clear(${JSON.stringify(draft)});`);
    return `inserted ${JSON.stringify(text)}`;
  });
}

// ── live: one cheap conversation in phone-app-test ───────────────────

if (args.has("--live")) {
  const d = new ScriptDaemon();
  const { folders } = await d.bootstrap();
  const folderId = await testFolder(d, folders);
  d.close();
  let convId = "";

  const waitIdle = (timeout = 90000) => p.waitForFunction((id) => !(window as any).__exoApp.isStreaming(id), convId, { timeout });
  const type = async (text: string) => {
    await p.locator(".composer textarea").fill(text);
    await p.locator(".composer textarea").dispatchEvent("input");
  };

  await check("live: send two photos + a document; bubble shows thumbs and file; viewer swipes, saves", async () => {
    await appEval(p, `app.ui.newChatModel.value = ${JSON.stringify(TEST_MODEL)}; app.openConversation(null, { folderId: ${JSON.stringify(folderId)} });`);
    await p.waitForTimeout(500);
    await appEval(p, `app.attachments.clear(app.currentDraftId());`);
    await menu("Photo library");
    await menu("Browse files");
    await p.waitForSelector(".att-chip:not(.preparing) >> nth=2").catch(async () => {
      throw new Error(`attachments did not arrive: ${JSON.stringify(await appEval(p, `const d = app.currentDraftId(); return { d, open: app.ui.openConvId.value, page: app.ui.page.value, atts: app.attachments.get(d).map((x) => x.kind), importing: app.attachments.importingFor(d).peek(), error: app.attachments.errorFor(d).peek(), chips: document.querySelectorAll(".att-chip").length, overlays: document.querySelectorAll(".overlay").length };`))} calls ${JSON.stringify((await calls()).slice(-8).map((c) => c.method))}`);
    });
    await type("Reply with exactly one word: ok");
    await p.locator(".cbtn.send").click();
    convId = await p.waitForFunction(() => (window as any).__exoApp.ui.openConvId.value, null, { timeout: 5000 }).then((h) => h.jsonValue() as Promise<string>);
    const st = loadTestState();
    saveTestState({ ...st, conversations: [...st.conversations, convId] });
    await p.waitForSelector(".row-assistant:not(.live)", { timeout: 90000 });
    await waitIdle();
    await p.waitForTimeout(800);
    const thumbs = await p.locator(".row-user .thumb").count();
    const file = await p.locator(".row-user .file-chip .file-name").first().textContent();
    assert(thumbs === 2, `${thumbs} thumbs`);
    assert(file?.includes("dev-notes.md"), `file chip: ${file}`);
    await shot("10-sent-with-attachments");
    await p.locator(".row-user .thumb").first().click();
    await p.waitForSelector(".viewer-layer.shown .zoom-img", { timeout: 15000 });
    assert((await p.locator(".viewer-count").textContent()) === "1/2", "counter");
    await p.waitForTimeout(400);
    await themed("11-viewer");
    await p.locator(".viewer-pager").evaluate((el) => el.scrollTo({ left: el.clientWidth }));
    await p.waitForTimeout(500);
    assert((await p.locator(".viewer-count").textContent()) === "2/2", "swipe to 2/2");
    await p.locator('[aria-label="Save image"]').click();
    await p.waitForTimeout(500);
    const saved = (await calls()).some((c) => c.method === "media.save");
    await p.locator('[aria-label="Close"]').click();
    await p.waitForSelector(".viewer-layer", { state: "detached" });
    assert(saved, "media.save not called");
    return `conversation ${convId}; 2 thumbs, file chip, viewer 1/2→2/2, saved`;
  });

  await check("live: queue while streaming; edit, move, remove (held until ack), pull back; stop", async () => {
    // A long answer keeps the turn running through every queue step (it is stopped at the end).
    // The queued rows follow the streaming tail, so they never hold still for Playwright's
    // stability check: deliver the tap to the row directly.
    const queuedTap = (text: string) => p.locator(".row-user.queued .queued-hit", { hasText: text }).dispatchEvent("click");
    await type("Without using any tools, write a 6000-word short story about a lighthouse keeper, in plain prose.");
    await p.locator(".cbtn.send").click();
    await p.waitForFunction((id) => (window as any).__exoApp.isStreaming(id), convId, { timeout: 30000 });
    for (const text of ["queued alpha", "queued beta"]) {
      await type(text);
      await p.locator(".cbtn.send.queue").click();
      await p.waitForSelector(".overlay.shown .action-item");
      await p.waitForTimeout(400);
      await p.locator(".action-item", { hasText: "Message end" }).click();
      await p.waitForFunction((t) => [...document.querySelectorAll(".row-user.queued .bubble-text")].some((e) => e.textContent === t), text, { timeout: 10000 });
    }
    await p.waitForFunction(() => document.querySelectorAll(".row-user.queued .queued-spin").length === 0, null, { timeout: 10000 });
    await themed("12-queued");
    // Edit alpha.
    await queuedTap("queued alpha");
    await p.locator(".action-item", { hasText: "Edit…" }).click();
    await p.waitForSelector(".sheet-textarea");
    await p.locator(".sheet-textarea").fill("queued alpha (edited)");
    await p.locator(".seg", { hasText: "Message end" }).click();
    await themed("13-queue-editor");
    await p.locator(".overlay.shown .btn.primary").click();
    await p.waitForFunction(() => [...document.querySelectorAll(".row-user.queued .bubble-text")].some((e) => e.textContent === "queued alpha (edited)"), null, { timeout: 25000 });
    await p.waitForTimeout(400);
    // Move beta earlier.
    await queuedTap("queued beta");
    await p.locator(".action-item", { hasText: "Move earlier" }).click();
    await p.waitForFunction(() => document.querySelector(".row-user.queued .bubble-text")?.textContent === "queued beta", null, { timeout: 10000 });
    // Remove alpha: Removing… until acknowledged.
    await queuedTap("queued alpha");
    await p.locator(".action-item", { hasText: "Remove from queue" }).click();
    await p.waitForFunction(() => ![...document.querySelectorAll(".row-user.queued .bubble-text")].some((e) => e.textContent?.startsWith("queued alpha")), null, { timeout: 10000 });
    // Pull beta back into the composer.
    await queuedTap("queued beta");
    await p.locator(".action-item", { hasText: "Edit in composer" }).click();
    await p.waitForFunction(() => document.querySelectorAll(".row-user.queued").length === 0, null, { timeout: 10000 });
    const draft = await appEval<string>(p, `return app.drafts.get(${JSON.stringify(convId)});`);
    assert(draft === "queued beta", `draft after pull-back: ${draft}`);
    await p.locator(".composer textarea").fill("");
    await p.locator(".composer textarea").dispatchEvent("input");
    // Stop: spinner while stopping; the turn ends.
    await p.locator(".cbtn.stop").click();
    await waitIdle(20000);
    return "queued 2, edited, reordered, removed after ack, pulled back, stopped";
  });

  await check("live: rewind the first message (2 photos + document) back into the draft, edit, re-send", async () => {
    await waitIdle();
    // Reload with the full history so the first message has its rewind fingerprint.
    await appEval(p, `app.requestLoad(${JSON.stringify(convId)});`);
    await p.waitForFunction((id) => !(window as any).__exoApp.transcripts.peek(id).loading.value, convId, { timeout: 20000 });
    for (let i = 0; i < 6; i++) {
      const has = await appEval<boolean>(p, `return app.transcripts.peek(${JSON.stringify(convId)}).current.messages.some((m) => m.kind === "user" && m.unwindFingerprint && m.images?.length === 2);`);
      if (has) break;
      await appEval(p, `app.loadOlder(${JSON.stringify(convId)});`);
      await p.waitForTimeout(1500);
    }
    await p.waitForTimeout(600);
    // The photo message is the first one: bring it into the virtualised window, then tap its bubble
    // (message actions; with the composer focused the first tap would only dismiss the keyboard).
    await p.evaluate(() => { (document.activeElement as HTMLElement | null)?.blur(); document.querySelector(".transcript")?.scrollTo(0, 0); });
    await p.waitForTimeout(600);
    // On its text: the bubble's centre can be its file chip, which opens the extracted text instead.
    await p.locator(".row-user:not(.queued):has(.thumb) .bubble-text").first().click();
    await p.locator(".action-item", { hasText: "Edit sent message" }).click();
    await p.waitForSelector(".sheet-textarea");
    const restoreNote = await p.locator(".sheet-note.accent-text").allTextContents();
    await p.locator(".sheet-textarea").fill("Reply with exactly one word: rewound");
    await themed("14-rewind-sheet");
    await p.locator(".overlay.shown .btn.destructive").click();
    await p.waitForSelector(".sheet-textarea", { state: "detached", timeout: 30000 });
    await p.waitForTimeout(1200);
    const users = await p.locator(".row-user:not(.queued)").count();
    const draft = await appEval<string>(p, `return app.drafts.get(${JSON.stringify(convId)});`);
    const kinds = await appEval<string>(p, `return app.attachments.get(${JSON.stringify(convId)}).map((a) => a.kind).join(",");`);
    assert(restoreNote.join(" ") === "2 images will be restored. 1 file will be restored.", `notes: ${restoreNote.join(" ")}`);
    assert(users === 0, `${users} user rows left after rewinding the first message`);
    assert(draft === "Reply with exactly one word: rewound", `draft ${draft}`);
    assert(kinds === "file,image,image", `restored attachments ${kinds}`);
    await themed("15-after-rewind");
    await p.locator(".cbtn.send").click();
    await p.waitForSelector(".row-assistant", { timeout: 60000 });
    await waitIdle();
    const sentImages = await appEval<number>(p, `const m = app.transcripts.peek(${JSON.stringify(convId)}).current.messages.find((m) => m.kind === "user"); return m?.images?.length ?? -1;`);
    assert(sentImages === 2, `re-sent with ${sentImages} images`);
    return "notes, empty transcript, text + 2 images + document back in the draft, re-sent with images";
  });

  await check("live: /replay, /compact (status), /trim help", async () => {
    await waitIdle();
    const n0 = await p.locator(".row-assistant").count();
    await type("/replay");
    await p.locator(".cbtn.send.run").click();
    await p.waitForFunction((id) => (window as any).__exoApp.isStreaming(id), convId, { timeout: 30000 });
    await waitIdle();
    const n1 = await p.locator(".row-assistant").count();
    await type("/compact");
    await p.locator(".cbtn.send.run").click();
    await p.waitForSelector(".live-status", { timeout: 30000 }).catch(() => {});
    await shot("16-compacting");
    await waitIdle(120000);
    await p.waitForSelector(".row-divider", { timeout: 30000 });
    await type("/trim");
    await p.locator(".cbtn.send.run").click();
    // /trim with no arguments answers with a notice row in the chat (like the TUI).
    const row = p.locator(".row-system", { hasText: "Current context:" }).last();
    await row.waitFor({ timeout: 10000 });
    const help = await row.textContent();
    await themed("17-trim-help");
    assert(/Current context: ([\d,]+|unknown) \/ [\d,]+ tokens/.test(help ?? ""), `trim help: ${help?.slice(0, 80)}`);
    return `replay rows ${n0}→${n1}, compaction divider shown, trim help`;
  });
}

const errors = s.logs.filter((l) => (l.startsWith("[pageerror]") || l.startsWith("[error]")) && !l.includes("interactive-widget") && !l.includes("ResizeObserver loop"));
await check("no page errors", async () => {
  assert(errors.length === 0, errors.slice(0, 3).join(" | "));
  return "clean console";
});

await s.close();
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
