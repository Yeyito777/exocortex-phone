/** Offline draft discard and viewer retry. Run with EXO_FIELD_DIST pointing to a private Vite build. */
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
          if (cmd.type === "transcribe_audio") bridge.channels.get(channelId)?.push(
            JSON.stringify({ type: "transcription_result", reqId: cmd.reqId, text: "A voice draft" }));
          if (cmd.type === "queue_message") (window as any).saveQueue = () => {
            const { convId, queueId: id, source, text, timing, replyTo, waitTarget } = cmd;
            const row = { id, convId, text, source, timing, replyTo, waitTarget, createdAt: Date.now() };
            bridge.channels.get(channelId)?.push(JSON.stringify({ type: "queue_updated", messages: [row] }));
          };
          if (cmd.type === "abort" || cmd.type === "background_tool" || cmd.type === "move_queued_message") bridge.channels.get(channelId)?.push(JSON.stringify({ type: "ack", reqId: cmd.reqId }));
        };
        storage.set("ui", JSON.stringify({ page: "chat", openConvId: "c1" }));
        storage.set("cache/sidebar", JSON.stringify(sidebar));
        storage.set("cache/conv/c1", JSON.stringify({ v: 1, savedAt: Date.now(), state }));
        const good = document.createElement("canvas").toDataURL().split(",")[1];
        const failed = { convId: "c1", id: "unsent", at: Date.now(), text: "", photoId: "camera", reason: "declined", restored: false };
        storage.set("chat/failedSends", JSON.stringify([failed]));
        storage.set("drafts/c1", JSON.stringify({ text: "new caption", updatedAt: Date.now() }));
        const photo = { mediaType: "image/png", base64: good, sizeBytes: good!.length };
        if (location.search.includes("recovery=1")) {
          const scope = JSON.stringify([bridge.ssh.host, bridge.ssh.hostKeyFingerprint]);
          const row = { v: 1, scope, convId: "c1", at: Date.now() + 1, order: 1 };
          const envelope = '\n\n<exocortex_file name_base64="bm90ZS50eHQ=" size_bytes="3" truncated="false">\n[Attached file: note.txt]\nabc\n</exocortex_file>';
          storage.set("chat/failedSends", JSON.stringify([{ ...failed, text: "ordinary" + envelope }]));
          storage.set("chat/heldSends/first", JSON.stringify({ ...row, id: "first", text: "dictated" + envelope, original: "dictated",
            attachments: [{ ...photo, kind: "image", id: "img", name: "plot.png" },
              { kind: "file", id: "note", name: "note.txt", text: "abc", sizeBytes: 3, truncated: false }],
            replyTo: { id: "original", author: "agent", excerpt: "Which one?", at: 1 } }));
          storage.set("chat/heldSends/second", JSON.stringify({ ...row, id: "second", text: "in flight", order: 2,
            attachments: [], attempt: { id: "wire", startedAt: 10 } }));
          // An unrelated c1 exists. Only New chat can show these until
          // live history proves the creation was ours.
          const creation = { draftId: "draft:root", firstId: "creating" };
          storage.set("chat/heldSends/creating", JSON.stringify({ ...row, creation, id: "creating", text: "new chat idea",
            attachments: [], attempt: { startedAt: 20 } }));
          storage.set("chat/heldSends/follow", JSON.stringify({ ...row, creation, id: "follow", text: "next idea",
            attachments: [{ ...photo, kind: "image", id: "pic", name: "test.png" }] }));
        }
        const key = "chat/failedImages/camera";
        storage.set(key, JSON.stringify({ ...failed, images: [photo] }));
        const photosReady = new Promise<void>(resolve => { (window as any).releasePhotos = resolve; });
        bridge.handlers["storage.get"] = async p => { if (p.key === key) await photosReady; };
        let fullSize = 0;
        const request = app.client.request.bind(app.client);
        Object.defineProperty(app.client, "request", { value: (cmd: Parameters<typeof request>[0], options?: Parameters<typeof request>[1]) => {
          if (cmd.type === "list_path_directory") {
            const prefixes: string[] = (window as any).pathRequests ??= [];
            prefixes.push(cmd.prefix);
            if (prefixes.length === 1) return Promise.reject(new Error("Timed out"));
            return Promise.resolve({ type: "path_directory_entries", reqId: cmd.reqId, listings: [
              { directory: cmd.directory, prefix: cmd.prefix, entries: [{ type: "file", name: "plans.txt" }] },
            ] });
          }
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
  const editor = page.locator(".composer-grow textarea");
  const menu = page.getByRole("button", { name: "Conversation menu", exact: true });
  const discard = page.getByRole("button", { name: "Discard unsent draft", exact: true });
  const confirm = page.getByRole("button", { name: "Discard draft", exact: true });
  const closed = () => page.locator(".action-list").first().waitFor({ state: "detached" });
  // First paint precedes the camera shot. Opening the failed bubble
  // should use its local bytes and leave the newer draft untouched.
  await page.locator(".failed-send").waitFor();
  await page.evaluate(() => (window as any).releasePhotos());
  await page.locator(".failed-send .thumb").tap();
  await page.locator(".zoom-img").waitFor();
  const touch = await page.context().newCDPSession(page);
  // A system interruption after crossing the dismissal threshold must
  // restore the photo, just like cancellation of a sheet drag.
  await page.locator(".viewer-layer.shown").waitFor();
  await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: 185, y: 240 }] });
  await touch.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: 185, y: 400 }] });
  await page.waitForFunction(() => document.querySelector<HTMLElement>(".viewer-pager")?.style.transform);
  await touch.send("Input.dispatchTouchEvent", { type: "touchCancel", touchPoints: [] });
  await page.waitForFunction(() => document.querySelector<HTMLElement>(".viewer-layer.shown .viewer-pager")?.style.transform === "");
  await page.locator(".viewer-close").tap();
  await page.locator(".zoom-img").waitFor({ state: "detached" });
  assert.equal(await editor.inputValue(), "new caption");
  assert.equal(await page.locator(".att-remove").count(), 0);
  console.log("The failed photo reopened after launch without changing the newer draft.");

  // Opening a chat must not query a saved path until he edits it.
  // A dropped listing should wait for new input instead of retrying itself.
  const requests = () => page.evaluate(async () => {
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return (window as any).pathRequests ?? [];
  });
  await page.evaluate(() => ((window as any).__exoApp as App).drafts.set("c1", "look at ~/pla"));
  const beforeFocus = await requests();
  await editor.focus();
  const afterTimeout = await requests();
  assert.deepEqual({ beforeFocus, afterTimeout }, { beforeFocus: [], afterTimeout: ["pla"] });
  await page.keyboard.insertText("n");
  await page.locator(".picker-row", { hasText: "plans.txt" }).tap();
  assert.equal(await editor.inputValue(), "look at ~/plans.txt ");
  assert.deepEqual(await requests(), ["pla", "plan"]);

  await editor.fill("caption");
  await page.evaluate(() => {
    const app = (window as any).__exoApp as App;
    const bridge = app.bridge as FakeBridge;
    bridge.handlers["media.pickPhotos"] = () => new Promise(resolve => {
      (window as any).finishPick = () => resolve({ files: [] });
    });
    void app.attachments.import("c1", "photos");
  });
  await menu.tap();
  const disabledDuringImport = await discard.isDisabled();
  await page.locator(".action-item.cancel").tap();
  await closed();
  await page.evaluate(() => (window as any).finishPick());

  await menu.tap();
  await discard.tap();
  await confirm.waitFor();
  // A pull-back or storage restore can complete under the confirmation.
  await page.evaluate(() => {
    const app = (window as any).__exoApp as App;
    app.restoreDraft("c1", "earlier", [{ kind: "file", id: "new", name: "note.txt", text: "note", sizeBytes: 4, truncated: false }]);
  });
  await confirm.tap();
  await closed();
  assert.deepEqual({ disabledDuringImport, text: await editor.inputValue(), files: await page.locator(".att-remove").count() },
    { disabledDuringImport: true, text: "earlier\ncaption", files: 1 });
  // A live mic also owns the composer. Discarding a caption cannot
  // silently cancel recording through the header menu.
  await page.evaluate(() => ((window as any).__exoApp as App).voice.start("c1"));
  await page.locator(".voice-strip.phase-recording").waitFor();
  await menu.tap();
  assert.ok(await discard.isDisabled());
  await page.locator(".action-item.cancel").tap();
  await closed();
  await page.evaluate(() => ((window as any).__exoApp as App).voice.cancel("c1"));

  // A fresh confirmation for the current draft still works.
  await menu.tap();
  await discard.tap();
  await confirm.tap();
  await closed();
  assert.equal(await editor.inputValue(), "");
  assert.equal(await page.locator(".att-remove").count(), 0);
  console.log("Draft discard respects active imports and changes during confirmation.");

  // At the largest text size the pause label and the saved recording
  // buttons used to push their last action off the right side of the phone.
  await page.setViewportSize({ width: 375, height: 667 });
  await page.evaluate(() => ((window as any).__exoApp as App).settings.update({ textSize: 6 }));
  await page.waitForFunction(() => document.documentElement.classList.contains("text-large"));
  const fits = async (selector: string) => {
    const target = page.locator(selector);
    await target.waitFor();
    return target.evaluate(el => {
      const r = el.getBoundingClientRect();
      return r.left >= 0 && r.right <= innerWidth && el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
    });
  };
  await page.locator(".composer .mic").tap();
  await page.getByRole("button", { name: "Pause recording" }).tap();
  const finishFits = await fits(".phase-paused .finish");
  await page.evaluate(() => ((window as any).__exoApp as App).voice.suspend());
  const discardFits = await fits(".saved-voice [aria-label='Discard recording']");
  assert.deepEqual({ finishFits, discardFits }, { finishFits: true, discardFits: true });
  await page.locator(".saved-voice [aria-label='Discard recording']").tap();
  await page.evaluate(() => ((window as any).__exoApp as App).settings.update({ textSize: 0 }));
  await page.setViewportSize({ width: 390, height: 844 });

  // The recording strip hides the textarea until transcription completes.
  // Focus must land on the visible editor so he can immediately keep typing.
  await page.locator(".composer .mic").tap();
  await page.getByRole("button", { name: "Pause recording" }).tap();
  await page.getByRole("button", { name: "Resume recording" }).tap();
  await page.getByRole("button", { name: "Send voice message" }).tap();
  await editor.waitFor();
  assert.equal(await editor.inputValue(), "A voice draft");
  await page.keyboard.insertText(" plus typing");
  assert.equal(await editor.inputValue(), "A voice draft plus typing");

  // A delayed message carries its quote on the optimistic bubble and
  // after the queue snapshot, even outside Chat. Never clear it early.
  await page.evaluate(() => ((window as any).__exoApp as App).restoreReply("c1", { id: "k3f9a", author: "agent", at: 1, excerpt: "Which bus?" }));
  await editor.fill("the next one /queue 5m");
  await page.getByLabel("Send message", { exact: true }).tap();
  await page.waitForFunction(() => !!(window as any).saveQueue);
  const queued = page.locator(".row-user", { hasText: "the next one" });
  const reply = page.locator(".reply-bar");
  await queued.waitFor();
  assert.ok(await reply.isVisible());
  const visibleQuote = async () => {
    const excerpt = queued.locator(".sent-quote-excerpt");
    assert.ok(await excerpt.isVisible());
    assert.equal(await excerpt.innerText(), "Which bus?");
  };
  await visibleQuote();
  await page.evaluate(() => (window as any).saveQueue());
  await reply.waitFor({ state: "detached" });
  await visibleQuote();
  await page.evaluate(() => ((window as any).__exoApp as App).setView("messages"));
  await page.locator(".row-user.queued").waitFor();
  await visibleQuote();
  await page.evaluate(() => {
    const app = (window as any).__exoApp as App;
    app.handleEvent({ type: "queue_updated", messages: [] });
    app.setView("chat");
  });
  console.log("A scheduled reply shows the picked quote, releasing it only after save.");

  // A move offered by an open sheet names the message it would
  // swap with. If a peer delivered that one, don't move past another.
  await page.evaluate(() => {
    const app = (window as any).__exoApp as App;
    app.handleEvent({ type: "queue_updated", messages: ["A", "B", "C"].map(id => ({
      id, convId: "c1", text: "Waiting " + id, createdAt: 1, timing: "message-end", source: "daemon",
    })) });
  });
  // The chat lists his messages by when he sent them, so only the other views offer a move.
  await page.evaluate(() => ((window as any).__exoApp as App).setView("messages"));
  const bubble = page.locator('[data-key="q:A"] .bubble');
  const later = page.locator(".action-item", { hasText: "Move later" });
  const moves = () => page.evaluate(() => {
    const bridge = (window as any).__exoApp.bridge as FakeBridge;
    return bridge.calls.filter(c => c.method === "channel.write").map(c => JSON.parse((c.params as { data: string }).data))
      .filter(c => c.type === "move_queued_message").map(c => [c.queueId, c.direction]);
  });
  await bubble.tap();
  await later.waitFor();
  await page.evaluate(() => {
    const app = (window as any).__exoApp as App;
    app.handleEvent({ type: "queue_updated", messages: app.sidebar.queue.peek().filter(q => q.id !== "B") });
  });
  await later.tap();
  await closed();
  assert.deepEqual(await moves(), []);
  await bubble.tap();
  await later.tap();
  await closed();
  await page.waitForFunction(() => {
    const bridge = (window as any).__exoApp.bridge as FakeBridge;
    return bridge.calls.some(c => c.method === "channel.write" && JSON.parse((c.params as { data: string }).data).type === "move_queued_message");
  });
  assert.deepEqual(await moves(), [["A", "down"]]);
  await page.evaluate(() => { const app = (window as any).__exoApp as App; app.handleEvent({ type: "queue_updated", messages: [] }); app.setView("chat"); });
  console.log("Move later keeps the neighbour reviewed in the action sheet.");

  // An aside can be replaced or receive another question while the
  // confirmation is open. Do not target the new work with the old tap.
  const beginAside = (sessionId: string) => page.evaluate(sessionId => {
    const app = (window as any).__exoApp as App;
    const convId = "c1";
    const old = app.ops.btw.peek(convId);
    if (old) app.handleEvent({ type: "btw_closed", convId, sessionId: old.sessionId });
    app.handleEvent({ type: "btw_started", sessionId, convId, query: "Question " + sessionId, provider: "anthropic", model: "m", startedAt: 1 });
    app.handleEvent({ type: "btw_finished", convId, sessionId, endedAt: 2 });
  }, sessionId);
  await beginAside("original");
  await page.getByLabel("Aside: answered. Open.").tap();
  const endAside = page.locator(".btw-bar button");
  const endConfirm = page.locator(".action-item.destructive", { hasText: "End aside" });
  const asideCloses = () => page.evaluate(() => {
    const bridge = (window as any).__exoApp.bridge as FakeBridge;
    return bridge.calls.filter(c => c.method === "channel.write").map(c => JSON.parse((c.params as { data: string }).data))
      .filter(c => c.type === "btw_close").map(c => c.sessionId);
  });
  for (const change of ["replacement", "followup"]) {
    await endAside.tap();
    await endConfirm.waitFor();
    if (change === "replacement") await beginAside("peer");
    else await page.evaluate(() => {
      const app = (window as any).__exoApp as App;
      app.handleEvent({ type: "btw_followup_started", convId: "c1", sessionId: "peer", turnId: "turn", query: "Follow up", startedAt: 3 });
    });
    await endConfirm.tap();
    await closed();
    assert.deepEqual(await asideCloses(), [], change);
    assert.equal(await page.evaluate(() => ((window as any).__exoApp as App).ops.btw.peek("c1")?.sessionId), "peer");
  }
  await endAside.tap();
  await endConfirm.waitFor();
  await page.evaluate(() => {
    const app = (window as any).__exoApp as App;
    app.handleEvent({ type: "btw_finished", convId: "c1", sessionId: "peer", turnId: "turn", endedAt: 4 });
  });
  await endConfirm.tap();
  await closed();
  assert.deepEqual(await asideCloses(), ["peer"]);
  await endAside.waitFor({ state: "detached" });
  console.log("End aside requires the reviewed session and latest question.");

  // Recover an unaccepted follow-up even after typing the next question
  // and dismissing the sheet. Never send either on its own.
  await beginAside("review");
  const chip = page.getByLabel("Aside: answered. Open.");
  await chip.tap();
  const ask = page.getByRole("textbox", { name: "Ask aside", exact: true });
  await ask.fill("first");
  await ask.press("Enter");
  await page.locator(".btw-query", { hasText: "first" }).waitFor();
  await ask.fill("newer");
  await page.locator(".overlay-backdrop").tap({ position: { x: 20, y: 20 } });
  await ask.waitFor({ state: "detached" });
  const refuseAside = () => page.evaluate(() => {
    const app = (window as any).__exoApp as App;
    const cmd = app.ops.btw.replay.values().find(c => c.type === "btw_followup");
    if (!cmd) throw new Error("Expected a pending follow-up");
    const { sessionId, turnId, convId, reqId } = cmd;
    app.handleEvent({ type: "btw_mutation_settled", mutation: "followup", sessionId, turnId, convId, reqId, refusal: "Changed." });
    app.handleEvent({ type: "btw_snapshot", convId, btw: { sessionId, query: "Existing", provider: "anthropic", model: "m", startedAt: 1, endedAt: 2, phase: "complete", status: "Complete", text: "answer" } });
    app.handleEvent({ type: "error", convId, reqId, message: "Changed." });
  });
  await refuseAside();
  await chip.tap();
  assert.equal(await ask.inputValue(), "first\nnewer");
  await ask.press("End");
  await ask.press("!");
  assert.equal(await ask.inputValue(), "first\nnewer!");
  // While composing a second question, its marked range still belongs to
  // the keyboard. An earlier refusal must wait to prepend the first one.
  await ask.fill("again");
  await ask.press("Enter");
  await page.locator(".btw-query", { hasText: "again" }).waitFor();
  await ask.fill("Next ");
  await ask.evaluate((el: HTMLTextAreaElement) => {
    el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    el.setRangeText("あ", el.value.length, el.value.length, "end");
    el.dispatchEvent(new InputEvent("input", { bubbles: true, isComposing: true }));
  });
  await refuseAside();
  const sendAside = page.getByRole("button", { name: "Ask", exact: true });
  assert.equal(await ask.inputValue(), "Next あ");
  assert.ok(await sendAside.isDisabled());
  await ask.evaluate((el: HTMLTextAreaElement) => {
    el.setRangeText("雨", el.value.length - 1, el.value.length, "end");
    el.dispatchEvent(new InputEvent("input", { bubbles: true, isComposing: true }));
    el.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "雨" }));
  });
  assert.equal(await ask.inputValue(), "again\nNext 雨");
  assert.ok(await sendAside.isEnabled());
  await ask.evaluate(el => el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, repeat: true })));
  assert.equal(await ask.inputValue(), "again\nNext 雨");
  await ask.fill("");
  await endAside.tap();
  await endConfirm.tap();
  await endAside.waitFor({ state: "detached" });
  assert.equal(await page.evaluate(() => {
    const bridge = (window as any).__exoApp.bridge as FakeBridge;
    return bridge.calls.filter(c => c.method === "channel.write").map(c => JSON.parse((c.params as { data: string }).data))
      .filter(c => c.type === "btw_followup" || c.type === "btw_query").length;
  }), 2);
  console.log("A refused aside returns next to newer typing without resending it.");

  // A static action sheet can outlive both the foreground tool and the
  // entire turn. It must not operate on their replacements.
  const replace = (turn: string, tool: string) => page.evaluate(({ turn, tool }) => {
    const app = (window as any).__exoApp as App;
    app.handleEvent({ type: "streaming_started", convId: "c1", provider: "anthropic", model: "m", startedAt: 123,
      streamTurnId: turn, snapshotKind: "heartbeat",
      blocks: [{ type: "tool_call", toolCallId: tool, toolName: "bash", input: {}, summary: tool }] });
  }, { turn, tool });
  const tapMenu = async (name: string, change?: () => Promise<void>) => {
    await menu.tap();
    const action = page.locator(".action-list").getByRole("button", { name, exact: true });
    await action.waitFor();
    await change?.();
    await action.tap();
    await closed();
  };
  const mutations = () => page.evaluate(() => {
    const bridge = (window as any).__exoApp.bridge as FakeBridge;
    return bridge.calls.filter(c => c.method === "channel.write").map(c => JSON.parse((c.params as { data: string }).data))
      .filter(c => c.type === "abort" || c.type === "background_tool").map(c => [c.type, c.expectedTurnId, c.expectedToolCallIds ?? null]);
  });
  await replace("first", "one");
  await tapMenu("Move tool to background", () => replace("first", "two"));
  await tapMenu("Stop", () => replace("next", "two"));
  assert.deepEqual(await mutations(), []);
  await tapMenu("Move tool to background");
  await tapMenu("Stop");
  assert.deepEqual(await mutations(), [["background_tool", "next", ["two"]], ["abort", "next", null]]);
  console.log("Menu actions target the original turn and running tools.");
  await page.locator(".row-user:not(.failed-send) .thumb").click();
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await page.waitForFunction(() => document.documentElement.dataset.requests === "2" ||
    document.querySelector(".viewer-status-title")?.textContent === "Image unavailable");
  assert.equal(await page.locator("html").getAttribute("data-requests"), "2", "Retry should fetch fresh image bytes");
  await page.locator(".zoom-img").waitFor();
  assert.deepEqual(errors, []);
  console.log("Offline viewer decoded a fresh image after Retry.");
  const notify = (convId: string) => page.evaluate(convId => {
    const app = (window as any).__exoApp as App;
    (app.bridge as FakeBridge).emit({ type: "notifications.tapped", tap: { id: convId, data: { convId } } });
  }, convId);
  await page.evaluate(() => {
    const app = (window as any).__exoApp as App;
    const first = app.sidebar.conversations.peek().get("c1")!;
    app.sidebar.replaceAll([first, { ...first, id: "other", title: "Other" }], []);
  });
  // The end of a held touch goes to the old viewer, now detached.
  await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: 185, y: 360 }] });
  const touching = () => page.evaluate(() => ((window as any).__exoApp as App).ui.touching.peek());
  assert.equal(await touching(), true);
  await notify("other");
  await page.waitForFunction(() => document.querySelector(".chat-title-text")?.textContent === "Other");
  await page.locator(".viewer-layer").waitFor({ state: "detached" });
  await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  assert.equal(await touching(), false, "releasing a detached photo must not block updates");
  await menu.tap();
  await page.locator(".action-list").waitFor();
  await notify("c1");
  await closed();
  assert.deepEqual(errors, []);
  console.log("A notification switch leaves the previous photo and its conversation menu behind.");

  await page.goto("https://offline.test/?bridge=fake&safe=47,34&recovery=1");
  await page.waitForFunction(() => !!(window as any).releasePhotos);
  await page.evaluate(() => (window as any).releasePhotos());
  const held = page.locator(".failed-send", { hasText: "dictated" });
  const uncertain = page.locator(".failed-send", { hasText: "in flight" });
  const back = held.getByRole("button", { name: "Return to draft", exact: true });
  await back.waitFor();
  assert.match(await uncertain.innerText(), /delivery unconfirmed/);
  assert.match(await held.innerText(), /kept on this phone/);
  for (const bubble of [held, page.locator(".failed-send", { hasText: "ordinary" })]) {
    assert.doesNotMatch(await bubble.innerText(), /exocortex_file/);
    await bubble.getByRole("button", { name: /Attached file note.txt/ }).tap();
    assert.match(await page.locator(".reader-scroll").innerText(), /abc/);
    await page.locator(".reader-done").tap();
    await page.locator(".reader-scroll").waitFor({ state: "detached" });
  }
  assert.equal(await page.getByRole("button", { name: "Return to draft", exact: true }).count(), 2);
  await back.tap();
  await page.getByText("Finish or clear the current draft first.", { exact: true }).waitFor();
  assert.equal(await editor.inputValue(), "new caption");
  await uncertain.getByText("Return to draft", { exact: true }).tap();
  await page.getByText("This message may have arrived.", { exact: true }).waitFor();
  await page.locator(".action-item.cancel").tap();
  await closed();
  await uncertain.getByText("Discard", { exact: true }).tap();
  await page.locator(".action-item.cancel").tap();
  await closed();
  assert.ok(await uncertain.isVisible());
  await uncertain.getByText("Discard", { exact: true }).tap();
  await page.locator(".action-item.destructive", { hasText: "Discard" }).tap();
  await closed();
  await uncertain.waitFor({ state: "detached" });
  await editor.fill("");
  await back.tap();
  await held.waitFor({ state: "detached" });
  assert.equal(await editor.inputValue(), "dictated");
  assert.equal(await page.locator(".att-remove").count(), 2);
  assert.match(await reply.innerText(), /Which one/);
  assert.equal(await page.locator(".failed-send").count(), 1);
  assert.equal(await page.evaluate(() => {
    const bridge = ((window as any).__exoApp as App).bridge as FakeBridge;
    return bridge.calls.filter(c => c.method === "channel.write" && ["send_message", "queue_message"].includes(JSON.parse((c.params as any).data).type)).length;
  }), 0);
  assert.deepEqual(errors, []);
  console.log("Held copies returned or discarded independently without sending or replacing a draft.");

  await page.evaluate(() => ((window as any).__exoApp as App).openConversation(null));
  const initial = page.locator(".failed-send", { hasText: "new chat idea" });
  const follow = page.locator(".failed-send", { hasText: "next idea" });
  await initial.waitFor();
  assert.equal(await page.locator(".failed-send").count(), 2);
  assert.ok(await page.locator(".new-chat-model").isVisible());
  await initial.getByText("Return to draft", { exact: true }).tap();
  await page.getByText("This message may have arrived.", { exact: true }).waitFor();
  await page.locator(".action-item.cancel").tap();
  await closed();
  await follow.getByText("Return to draft", { exact: true }).tap();
  await follow.waitFor({ state: "detached" });
  assert.equal(await editor.inputValue(), "next idea");
  assert.equal(await page.locator(".att-remove").count(), 1);
  await initial.getByText("Discard", { exact: true }).tap();
  await page.locator(".action-item.destructive", { hasText: "Discard" }).tap();
  await closed();
  await initial.waitFor({ state: "detached" });
  assert.ok(await page.locator(".new-chat-model").isVisible());
  assert.equal(await editor.inputValue(), "next idea");
  assert.equal(await page.evaluate(() => (((window as any).__exoApp as App).bridge as FakeBridge).calls.filter(c =>
    c.method === "channel.write" && JSON.parse((c.params as any).data).type === "new_conversation").length), 0);
  assert.deepEqual(errors, []);
  console.log("Interrupted creations only appeared on New chat and never resent on recovery.");

  await page.goto("https://offline.test/?bridge=fake&safe=47,34");
  await editor.waitFor();
  await page.evaluate(() => {
    const app = (window as any).__exoApp as App;
    const bridge = app.bridge as FakeBridge;
    bridge.hello.methods.push("actionVoice.list", "actionVoice.retry", "actionVoice.discard");
    let refused = false;
    let cleaned = false;
    bridge.handlers["actionVoice.list"] = () => ({
      recordings: [
        { recordingId: "unconfirmed", state: refused ? "failed" : "pending", ...(refused && { localFailure: "discard" }) },
        { recordingId: "metadata", state: "failed", localFailure: "metadata" },
        ...(!cleaned ? [{ recordingId: "delivered", state: "failed", localFailure: "cleanup" }] : []),
      ].map(r => ({ ...r, createdAt: Date.now(), durationMs: 1000 })),
    });
    bridge.handlers["actionVoice.discard"] = ({ recordingId }) => {
      if (recordingId === "delivered") cleaned = true;
      else refused = true;
      bridge.emit({ type: "actionVoice.changed" });
      if (!cleaned) throw new Error("refused");
      return null;
    };
    bridge.handlers["actionVoice.retry"] = () => { throw new Error("refused"); };
    app.setPage("settings");
  });
  const voice = page.locator(".action-voice-row");
  await voice.nth(2).waitFor();
  await voice.first().getByText("Discard", { exact: true }).tap();
  await page.getByRole("dialog", { name: "Delete this recording?" }).waitFor();
  assert.equal(await page.locator(".action-message").innerText(), "It may already have been sent.");
  await page.locator(".action-item.destructive").tap();
  await closed();
  await voice.first().getByText("Could not confirm discard.", { exact: true }).waitFor();
  assert.equal(await voice.first().getByText("Retry").count(), 0);
  assert.match(await voice.nth(1).innerText(), /Recording status unavailable/);
  await voice.nth(1).getByText("Retry").tap();
  await page.getByText("Could not retry recording.", { exact: true }).waitFor();
  const cleanup = voice.nth(2);
  assert.match(await cleanup.innerText(), /Message delivered\. Could not remove the recording\./);
  assert.equal(await cleanup.getByText("Retry").count(), 0);
  await cleanup.getByText("Discard").tap();
  await page.getByRole("dialog", { name: "Delete this recording?" }).waitFor();
  assert.equal(await page.locator(".action-message").count(), 0);
  await page.locator(".action-item.destructive").tap();
  await closed();
  await cleanup.waitFor({ state: "detached" });
  assert.deepEqual(errors, []);
  console.log("Action Button cleanup never offered a resend or promised withdrawal.");

  await page.evaluate(() => {
    const bridge = ((window as any).__exoApp as App).bridge as FakeBridge;
    bridge.handlers["storage.removePrefix"] = () => { throw new Error("refused"); };
    bridge.storage.set("cache/conv/closed", "still present");
  });
  const clear = page.getByRole("button", { name: "Clear cached chats", exact: true });
  await clear.tap();
  await page.locator(".action-item.destructive").tap();
  await closed();
  await page.getByText("Could not clear cached chats.", { exact: true }).waitFor();
  await page.evaluate(() => {
    const bridge = ((window as any).__exoApp as App).bridge as FakeBridge;
    if (!bridge.storage.has("cache/conv/closed")) throw new Error("Cache removal unexpectedly succeeded");
    delete bridge.handlers["storage.removePrefix"];
  });
  await clear.tap();
  await page.locator(".action-item.destructive").tap();
  await closed();
  await page.getByText("Cached chats cleared", { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => (((window as any).__exoApp as App).bridge as FakeBridge).storage.has("cache/conv/closed")), false);
  assert.deepEqual(errors, []);
  console.log("Cache clearing surfaced a rejected removal and succeeded after retry.");
} finally {
  await browser.close();
}
