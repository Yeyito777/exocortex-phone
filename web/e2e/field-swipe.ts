/**
 * Offline Chat gestures and keyboard. Build the bundle, then run
 * EXO_E2E_CHROMIUM=... bun e2e/field-swipe.ts [dist].
 * Chromium exercises the handlers, not iOS gesture recognition.
 */
import assert from "node:assert/strict";
import { chromium, devices } from "playwright-core";
import type { FakeBridge } from "../src/bridge/fake";
import type { App } from "../src/state/app";
import { emptyTranscript } from "../src/state/transcript/model";
import { chatMessageId } from "../src/daemon/protocol/messages";
import type { MessageMetadata } from "../src/daemon/types";
import { summary } from "../test/fake-daemon";

const dir = process.argv[2] ?? "dist";
const state = emptyTranscript("c1");
state.loaded = true;
state.window.total = 1;
state.messages.push({
  kind: "user", text: "Why this one?", key: "u:1", idx: 0,
  metadata: { startedAt: Date.now(), messageId: "m1" } as MessageMetadata,
});
const sidebar = { v: 2, conversations: ["c1", "c2"].map(id => ({ ...summary(id), ownerChat: true })), folders: [] };
const browser = await chromium.launch({ executablePath: process.env.EXO_E2E_CHROMIUM });
try {
  const page = await browser.newPage({ ...devices["iPhone 13"], reducedMotion: "reduce", serviceWorkers: "block", offline: true });
  page.setDefaultTimeout(5000);
  const errors: Error[] = [];
  page.on("pageerror", e => errors.push(e));
  await page.route("**/*", async route => {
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
      },
    });
  }, { sidebar, state });
  await page.goto("https://offline.test/?bridge=fake&safe=47,34");
  await page.locator(".transcript.placed.swipe-reply .row-user").waitFor();
  const editor = page.locator(".composer-grow textarea");
  const held = () => page.evaluate(() => ((window as any).__exoApp as App).heldSends.peek().map(h => [h.convId, h.text, h.replyTo?.id ?? null]));
  const session = await page.context().newCDPSession(page);
  // A long pause in the keyboard's candidate list is still active typing.
  // Drive the same staged-update check used by the native event handler.
  const immediateApply = () => page.evaluate(async () => {
    const app = (window as any).__exoApp as App;
    const bridge = app.bridge as FakeBridge;
    const count = () => bridge.calls.filter(c => c.method === "updates.apply").length;
    const before = count();
    app.lastTypedAt = Date.now() - 5000;
    app.updates.staged.value = { version: "test", applyImmediately: true };
    await app.updates.apply(true);
    app.updates.staged.value = null;
    return count() > before;
  });
  await editor.focus();
  await session.send("Input.imeSetComposition", { text: "に", selectionStart: 1, selectionEnd: 1 });
  await page.locator(".composer .send").waitFor();
  assert.equal(await page.locator(".composer .send").isDisabled(), true, "tap must wait for the IME commit");
  await page.keyboard.press("Control+Enter");
  assert.deepEqual(await held(), [], "the shortcut must not submit unfinished marked text");
  assert.equal(await immediateApply(), false, "a reload would lose the keyboard's uncommitted selection");
  await page.keyboard.insertText("日");
  assert.equal(await editor.inputValue(), "日");
  await page.locator(".composer .send:enabled").waitFor();
  assert.equal(await immediateApply(), true, "after commit the saved text can be reloaded");
  await page.keyboard.press("Control+Enter");
  assert.deepEqual(await held(), [["c1", "日", null]]);
  assert.equal(await editor.inputValue(), "");
  assert.deepEqual(errors, []);
  console.log("PASS composition, commit and submit");
  // Control the pager offset directly so the threshold and cancellation are
  // deterministic. Native scroll snap and touch arbitration need an iPhone.
  const pull = (key: string, finish: "touchend" | "touchcancel") =>
    page.locator(`[data-key="${key}"]`).evaluate((row, finish) => {
      const pager = row.closest<HTMLElement>(".pager")!;
      const finger = new Touch({ identifier: 1, target: row, clientX: 240, clientY: 300 });
      const rest = 2 * pager.clientWidth;
      pager.style.scrollSnapType = "none";
      row.dispatchEvent(new TouchEvent("touchstart", { bubbles: true, touches: [finger] }));
      pager.scrollLeft = rest + 70;
      pager.dispatchEvent(new Event("scroll"));
      if (!row.classList.contains("swipe-armed")) throw Error("pull failed to arm");
      row.dispatchEvent(new TouchEvent(finish, { bubbles: true, changedTouches: [finger] }));
      pager.scrollLeft = rest;
      pager.dispatchEvent(new Event("scroll"));
      pager.style.removeProperty("scroll-snap-type");
      return ((window as any).__exoApp as App).chatReplies.peek().get("c1")?.id ?? null;
    }, finish);
  assert.equal(await pull("u:1", "touchcancel"), null, "an interrupted swipe must not start a reply");
  assert.equal(await pull("u:1", "touchend"), "m1");
  await page.locator(".reply-bar-close").tap();
  console.log("PASS cancelled and completed reply gestures");

  // Two messages from a daemon snapshot. No local quote cache on this client.
  const target = chatMessageId("q1");
  await page.evaluate(replyTo => {
    const app = (window as any).__exoApp as App;
    const first = { id: "q1", convId: "c1", text: "Tomorrow", createdAt: Date.now(), timing: "steer", source: "daemon" } as const;
    app.sidebar.queue.value = [first, { ...first, id: "q2", text: "At noon", replyTo, createdAt: first.createdAt + 1 }];
  }, target);
  const first = page.locator('[data-key="q:q1"]');
  await first.waitFor();
  const excerpt = await page.locator('[data-key="q:q2"] .sent-quote-excerpt').allTextContents();
  const selected = await pull("q:q1", "touchend");
  // The reply opened the keyboard: with it up a tap on a message only closes it.
  await page.waitForFunction(() => document.activeElement instanceof HTMLTextAreaElement);
  await page.evaluate(() => { ((window as any).__exoApp as App).clearReply("c1"); (document.activeElement as HTMLElement | null)?.blur(); });
  await first.locator(".bubble").tap();
  await page.locator(".action-item.cancel").waitFor();
  const reply = page.locator(".action-item", { hasText: /^Reply$/ });
  assert.deepEqual({ selected, excerpt, actions: await reply.count() },
    { selected: target, excerpt: ["Tomorrow"], actions: 1 }, "a waiting chat message takes replies and can be quoted");
  await reply.tap();
  assert.match(await page.locator(".reply-bar").innerText(), /Tomorrow/);
  await editor.fill("Yes");
  await page.locator(".composer .send").tap();
  assert.deepEqual((await held()).at(-1), ["c1", "Yes", target]);
  console.log("PASS waiting message swipe, menu, remote quote and send");

  // The paste starts a real asynchronous FileReader import. A shortcut in
  // that window must not detach the caption from its photo.
  await editor.fill("Caption");
  const beforePaste = await held();
  await editor.evaluate(el => {
    const data = new DataTransfer();
    const bytes = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="), c => c.charCodeAt(0));
    data.items.add(new File([bytes], "photo.png", { type: "image/png" }));
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
    const app = (window as any).__exoApp as App;
    if (!app.attachments.importingFor("c1").peek()) throw Error("paste did not start");
    el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true }));
  });
  assert.deepEqual(await held(), beforePaste, "must wait for the pasted photo");
  await page.waitForFunction(() => ((window as any).__exoApp as App).attachments.get("c1").length === 1);
  assert.equal(await editor.inputValue(), "Caption");
  await page.keyboard.press("Control+Enter");
  assert.deepEqual((await held()).at(-1), ["c1", "Caption", null]);
  assert.equal(await page.evaluate(() => ((window as any).__exoApp as App).heldSends.peek().at(-1)?.images?.length), 1);
  console.log("PASS paste with a hardware keyboard");

  // Keep the entire send target above the keyboard after rotation. A long
  // draft must scroll inside the editor, including when replying.
  const rotate = async (landscape: boolean, height: number, duration = 0) => {
    await page.setViewportSize(landscape ? { width: 844, height: 390 } : { width: 390, height: 844 });
    await page.evaluate(({ landscape, height, duration }) => {
      document.documentElement.style.setProperty("--sat", landscape ? "0px" : "47px");
      document.documentElement.style.setProperty("--sab", landscape ? "21px" : "34px");
      const app = (window as any).__exoApp as App;
      (app.bridge as FakeBridge).emit({ type: "keyboard", visible: !!height, height, duration, curve: "linear" });
    }, { landscape, height, duration });
    await page.waitForFunction(h => {
      const pager = document.querySelector(".pager")!;
      return pager.scrollLeft === 2 * pager.clientWidth && getComputedStyle(document.querySelector(".chat-page")!).paddingBottom === h + "px";
    }, height);
  };
  const draft = "A line in the draft.\n".repeat(40) + "Last line";
  await editor.fill(draft);
  await rotate(false, 336);
  await rotate(true, 216);
  const send = page.locator(".composer .send");
  const checkSend = async (keyboard = 216) => {
    const bottom = await send.evaluate(el => el.getBoundingClientRect().bottom);
    assert.ok(bottom <= 390 - keyboard - 8, `Send ends at ${bottom}, keyboard begins at ${390 - keyboard}`);
    await page.waitForFunction(() => {
      const el = document.querySelector<HTMLTextAreaElement>(".composer-grow textarea")!;
      return Math.abs(el.scrollHeight - el.clientHeight - el.scrollTop) <= 1;
    });
  };
  await checkSend();
  await page.evaluate(msg => ((window as any).__exoApp as App).replyTo("c1", msg), state.messages[0]!);
  await page.locator(".reply-bar").waitFor();
  await checkSend();
  assert.ok(await page.locator(".reply-bar-close").evaluate(el => {
    const r = el.getBoundingClientRect();
    return el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
  }), "Cancel reply must take its own tap");
  // Even the first animation frame must keep the destructive target
  // off Cancel reply. Freeze it so a fast renderer cannot mask overlap.
  const freeze = await page.addStyleTag({ content: ".saved-voice { animation-play-state: paused !important; }" });
  await page.evaluate(async () => {
    const app = (window as any).__exoApp as App;
    await app.voice.start("c1");
    await app.voice.suspend();
  });
  const discard = page.locator(".saved-voice [aria-label='Discard recording']");
  await discard.waitFor();
  await editor.focus();
  assert.ok(await discard.evaluate(el => {
    const r = el.getBoundingClientRect();
    const cancel = document.querySelector(".reply-bar-close")!.getBoundingClientRect();
    return r.bottom <= cancel.top || r.right <= cancel.left;
  }), "Discard recording overlaps Cancel reply");
  await freeze.evaluate(el => (el as HTMLStyleElement).remove());
  // Focus scrolls the editor by itself, which counts as his own scroll for a moment.
  await page.waitForTimeout(1000);
  // With very little height left, scroll up from Send to the saved clip.
  await rotate(true, 253);
  await checkSend(253);
  await discard.scrollIntoViewIfNeeded();
  await discard.tap();
  await discard.waitFor({ state: "hidden" });
  await rotate(true, 216);
  await editor.focus();
  await page.evaluate(() => {
    const app = (window as any).__exoApp as App;
    app.attachments.add("c1", [{ id: "note", kind: "file", name: "notes.txt", text: "hi", sizeBytes: 2, truncated: false }]);
  });
  await page.locator(".att-tray").waitFor();
  await checkSend();
  // A rejection can leave his reply, the error and the attachment in
  // place at once. Check hit testing before Playwright can scroll a
  // clipped button into view on our behalf.
  await page.evaluate(() => ((window as any).__exoApp as App).composer.setError("c1",
    "Message exceeds the 12 MB attachment budget. Remove an item before sending."));
  await page.locator(".composer-error").waitFor();
  for (const size of [0, 6]) {
    const height = size ? 253 : 216;
    await page.evaluate(textSize => ((window as any).__exoApp as App).settings.update({ textSize }), size);
    await page.waitForFunction(large => document.documentElement.classList.contains("text-large") === large, !!size);
    await rotate(true, height);
    await checkSend(height);
    for (const selector of [".att-remove", ".reply-bar-close", ".composer-error-close", ".composer .send"]) {
      assert.ok(await page.locator(selector).evaluate(el => {
        const r = el.getBoundingClientRect();
        return el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
      }), `${selector} is clipped behind another row at text size ${size}`);
    }
  }
  // The same recovery state in portrait needs a full attachment target,
  // even when the enlarged error would take six lines above the keyboard.
  await rotate(false, 336);
  const hittable = (selector: string) => page.locator(selector).evaluate(el => {
    const r = el.getBoundingClientRect();
    return el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
  });
  for (const selector of [".att-remove", ".reply-bar-close", ".composer-error-close", ".composer .send"]) {
    assert.ok(await hittable(selector), `${selector} is clipped in portrait with large text`);
  }
  await page.evaluate(async () => {
    const app = (window as any).__exoApp as App;
    await app.voice.start("c1");
    await app.voice.suspend();
  });
  await editor.focus();
  await discard.waitFor();
  assert.ok(await hittable(".composer .send"));
  await discard.scrollIntoViewIfNeeded();
  assert.ok(await hittable(".saved-voice [aria-label='Discard recording']"), "saved voice actions overlap the editor");
  await discard.tap();
  await discard.waitFor({ state: "hidden" });
  await page.locator(".att-remove").tap();
  await page.locator(".att-tray").waitFor({ state: "hidden" });
  await send.tap();
  assert.deepEqual((await held()).at(-1), ["c1", draft, "m1"]);
  // The notice scroll area must not clip the picker that opens above it.
  await page.evaluate(async () => {
    const app = (window as any).__exoApp as App;
    app.settings.update({ textSize: 4 });
    await app.voice.start("c1");
    await app.voice.suspend();
  });
  await editor.fill("/");
  await page.locator(".picker-close").waitFor();
  assert.ok(await hittable(".picker-close"), "the saved recording hides the top of the slash picker");
  await page.locator(".picker-close").tap();
  await discard.tap();
  await discard.waitFor({ state: "hidden" });
  await page.evaluate(() => ((window as any).__exoApp as App).settings.update({ textSize: 0 }));
  await rotate(false, 0);
  await page.evaluate(() => ((window as any).__exoApp as App).sidebar.patch("c1", { tasks: [] }));
  console.log("PASS landscape keyboard, long draft and reply");

  // A hardware keyboard can give way to the on-screen one and back
  // without an edit to invalidate the slash picker's measurements.
  await rotate(true, 0);
  await editor.fill("/");
  const picker = page.locator(".picker");
  await picker.waitFor();
  await rotate(true, 216, 0.08);
  await picker.waitFor({ state: "hidden", timeout: 1000 });
  await editor.fill("/r");
  await rotate(true, 0, 0.08);
  await page.waitForFunction(() => getComputedStyle(document.querySelector(".composer-wrap")!).transform === "none");
  await picker.waitFor({ timeout: 1000 });
  assert.ok(await picker.evaluate(el => el.getBoundingClientRect().top > document.querySelector(".chat-page .topbar")!.getBoundingClientRect().bottom));
  await rotate(false, 0);
  console.log("PASS slash picker follows the animated keyboard without another keystroke");

  await editor.fill("/rename My title");
  const hint = await page.locator(".picker-hint").innerText();
  assert.match(hint, /^\/rename \[title\]\nRename chat/);
  assert.doesNotMatch(hint, /Tap Run to execute/);
  await editor.fill("/frobnicate now");
  assert.match(await page.locator(".picker-hint.warning").innerText(), /^Unknown command/);
  console.log("PASS command usage and warning");

  // Offline Chat can hold a plain message, but the Run button is
  // unavailable. A hardware shortcut must respect the same gate.
  await editor.fill("/new");
  assert.ok(await page.getByLabel("Run command").isDisabled());
  await page.keyboard.press("Meta+Enter");
  assert.deepEqual(await page.evaluate(() => {
    const app = (window as any).__exoApp as App;
    return [app.currentDraftId(), app.drafts.get("c1")];
  }), ["c1", "/new"]);
  await editor.fill("ordinary");
  await page.locator(".composer .send:enabled").waitFor();
  await editor.evaluate(el => {
    for (const mode of [{ repeat: true }, { isComposing: true }]) {
      el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true, ...mode }));
    }
  });
  assert.equal(await editor.inputValue(), "ordinary", "a repeated keypress or IME confirmation cannot send the draft");
  // Even the input and shortcut together can beat the next render.
  await editor.evaluate((el: HTMLTextAreaElement) => {
    el.value = "/new";
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }));
  });
  assert.equal(await editor.inputValue(), "/new");
  console.log("PASS disabled Run with hardware keyboard");

  // A second navigation can arrive before the first smooth scroll has
  // moved even one pixel. Inspect its destination without a timing sleep.
  await page.emulateMedia({ reducedMotion: "no-preference" });
  const targets = await page.evaluate(async () => {
    const app = (window as any).__exoApp as App;
    const pager = document.querySelector<HTMLElement>(".pager")!;
    const scroll = pager.scrollTo.bind(pager);
    const destinations: number[] = [];
    pager.scrollTo = ((opts: ScrollToOptions) => {
      destinations.push(opts.left! / pager.clientWidth);
      scroll(opts);
    }) as typeof pager.scrollTo;
    try {
      app.setPage("sidebar");
      await Promise.resolve();
      app.setPage("chat");
      await Promise.resolve();
      return destinations;
    } finally {
      pager.scrollTo = scroll;
    }
  });
  assert.deepEqual(targets, [1, 2], "the second navigation must cancel the pending scroll to the sidebar");
  await page.emulateMedia({ reducedMotion: "reduce" });
  await editor.focus();
  // The last scroll callback from Chat can run after Back was requested,
  // before the browser paints the programmatic change to the sidebar.
  const destination = await page.evaluate(async () => {
    const app = (window as any).__exoApp as App;
    const pager = document.querySelector(".pager")!;
    const schedule = window.setTimeout;
    const callbacks: VoidFunction[] = [];
    try {
      window.setTimeout = ((fn: VoidFunction, ms: number) => {
        if (ms !== 110 && ms !== 60) return schedule(fn, ms);
        callbacks.push(fn);
        return 0;
      }) as typeof window.setTimeout;
      pager.dispatchEvent(new Event("scroll"));
    } finally {
      window.setTimeout = schedule;
    }
    if (callbacks.length !== 1) throw Error("missing pager scroll callback");
    app.setPage("sidebar");
    await Promise.resolve();
    callbacks[0]!();
    return app.ui.page.peek();
  });
  assert.equal(destination, "sidebar", "a stale Chat scroll cannot reverse Back");
  // A failed send can restore its reply while the chat is offscreen.
  await page.waitForFunction(() => {
    const pager = document.querySelector(".pager")!;
    return pager.scrollLeft === pager.clientWidth && document.activeElement?.tagName !== "TEXTAREA";
  });
  await page.evaluate(() => {
    const app = (window as any).__exoApp as App;
    const sent = app.heldSends.peek().find(h => h.replyTo)!;
    app.chatReplies.value = new Map([[sent.convId, sent.replyTo!]]);
  });
  await page.locator(".reply-bar").waitFor({ state: "attached" });
  const frames = () => page.evaluate(() => new Promise<void>(resolve =>
    requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))));
  await frames();
  const restoredFocus = await editor.evaluate(el => el === document.activeElement);

  // The new-chat focus delay must not outlive the navigation that scheduled it.
  await page.clock.install();
  await page.evaluate(() => ((window as any).__exoApp as App).openConversation(null));
  await page.locator(".new-chat-model").waitFor();
  await frames();
  await page.evaluate(() => ((window as any).__exoApp as App).setPage("sidebar"));
  await frames();
  await page.clock.runFor(500);
  const delayedFocus = await editor.evaluate(el => el === document.activeElement);
  assert.deepEqual({ restoredFocus, delayedFocus }, { restoredFocus: false, delayedFocus: false },
    "neither a restored reply nor delayed new chat focus should steal the sidebar keyboard");
  console.log("PASS sidebar focus after reply restoration and quick back");

  // The selected conversation can change before Preact has replaced its
  // textarea. The old shortcut must never send that text into the next chat.
  await page.evaluate(() => ((window as any).__exoApp as App).openConversation("c1"));
  await page.locator(".reply-bar").waitFor();
  await frames();
  await editor.fill("Private to A");
  const beforeSwitch = await held();
  await editor.evaluate(el => {
    const app = (window as any).__exoApp as App;
    app.drafts.set("c2", "Private to B");
    app.openConversation("c2");
    el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true }));
  });
  await frames();
  assert.deepEqual(await held(), beforeSwitch, "a stale editor cannot submit into the next chat");
  assert.equal(await editor.inputValue(), "Private to B");
  assert.equal(await page.locator(".reply-bar").count(), 0);
  await page.evaluate(() => ((window as any).__exoApp as App).openConversation("c1"));
  await page.locator(".reply-bar").waitFor();
  await frames();
  assert.equal(await editor.inputValue(), "Private to A");
  await page.locator(".composer .send").tap();
  assert.deepEqual((await held()).at(-1), ["c1", "Private to A", target]);
  console.log("PASS switched-chat drafts and reply targets");

  // The first frame of a newly mounted editor is already editable. Paste
  // there, before passive effects, while the saved draft is still intact.
  await editor.focus();
  const firstFrame = await page.evaluate(async () => {
    const app = (window as any).__exoApp as App;
    app.openConversation("c2");
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    const el = document.querySelector<HTMLTextAreaElement>(".composer-grow textarea")!;
    if (app.ui.composerFocused.peek() !== (el === document.activeElement)) throw Error("The previous editor still owns focus");
    el.focus();
    const onOpen = el.value;
    el.setSelectionRange(el.value.length, el.value.length);
    document.execCommand("insertText", false, " plus this");
    return { onOpen, saved: app.drafts.get("c2") };
  });
  assert.deepEqual(firstFrame, { onOpen: "Private to B", saved: "Private to B plus this" });
  console.log("PASS first-frame input keeps the saved draft");
  // A failed send prepends the rejected text to whatever he is typing.
  // Keep the IME's marked range native until it commits.
  await editor.fill("Next ");
  await session.send("Input.imeSetComposition", { text: "あ", selectionStart: 1, selectionEnd: 1 });
  await page.evaluate(() => {
    const app = (window as any).__exoApp as App;
    const store = app.transcripts.get("c2");
    store.dispatch({ type: "streaming_started", convId: "c2", provider: "anthropic", model: "test", startedAt: Date.now() });
    store.dispatch({ type: "text_chunk", convId: "c2", text: "partial" });
    app.failSend("c2", "Earlier", "Rejected");
  });
  await frames();
  assert.equal(await editor.inputValue(), "Next あ");
  await session.send("Input.imeSetComposition", { text: "あめ", selectionStart: 2, selectionEnd: 2 });
  await page.keyboard.insertText("雨");
  assert.equal(await editor.inputValue(), "Earlier\nNext 雨", "IME commit must preserve text restored mid-composition");
  assert.equal(await page.evaluate(() => ((window as any).__exoApp as App).drafts.get("c2")), "Earlier\nNext 雨");
  console.log("PASS live chunk and failed send during composition");

  // Pause beyond the midpoint, then return to Chat without letting go.
  // Crossing the midpoint alone must not commit a navigation.
  const moveBack = (phase: "start" | "reverse" | "finish") => page.evaluate(phase => {
    const pager = document.querySelector<HTMLElement>(".pager")!;
    const row = document.querySelector<HTMLElement>(".chat-page")!;
    const finger = (clientX: number) => new Touch({ identifier: 2, target: row, clientX, clientY: 200 });
    if (phase === "start") {
      pager.style.scrollSnapType = "none";
      row.dispatchEvent(new TouchEvent("touchstart", { bubbles: true, touches: [finger(20)] }));
      row.dispatchEvent(new TouchEvent("touchmove", { bubbles: true, touches: [finger(280)] }));
      pager.scrollLeft = pager.clientWidth;
      pager.dispatchEvent(new Event("scroll"));
    } else {
      if (phase === "reverse") pager.scrollLeft = 2 * pager.clientWidth;
      if (phase === "reverse") pager.dispatchEvent(new Event("scroll"));
      row.dispatchEvent(new TouchEvent("touchend", { bubbles: true, changedTouches: [finger(280)] }));
      pager.style.removeProperty("scroll-snap-type");
    }
  }, phase);
  const navigation = () => page.evaluate(() => {
    const ui = ((window as any).__exoApp as App).ui;
    return [ui.page.peek(), ui.paging.peek(), ui.composerFocused.peek()];
  });
  // The browser's native scroll can follow the synthetic scroll and
  // restart settling, independently of the clock used to pause the drag.
  const release = async (phase: "reverse" | "finish") => {
    await moveBack("start");
    await page.clock.runFor(250);
    assert.deepEqual(await navigation(), ["chat", true, false], "a paused back swipe has not left Chat");
    await moveBack(phase);
    await page.waitForFunction(() => !((window as any).__exoApp as App).ui.paging.peek());
  };
  await release("reverse");
  assert.deepEqual(await navigation(), ["chat", false, false]);
  await release("finish");
  assert.deepEqual(await navigation(), ["sidebar", false, false]);
  console.log("PASS paused, reversed and completed back swipes");

  // A deep link can arrive while a finger is still touching the sidebar.
  // The scroll is deferred until release, including a system cancellation.
  for (const kind of ["touchcancel", "touchend"] as const) {
    await page.evaluate(() => {
      const app = (window as any).__exoApp as App;
      const row = document.querySelector(".page-sidebar")!;
      const touch = new Touch({ identifier: 3, target: row, clientX: 90, clientY: 100 });
      row.dispatchEvent(new TouchEvent("touchstart", { bubbles: true, touches: [touch] }));
      (app.bridge as FakeBridge).emit({ type: "url.open", url: "exocortex://conversation/c1" });
    });
    await page.waitForFunction(() => document.querySelector(".page-chat")?.getAttribute("aria-hidden") === "false");
    await page.evaluate(kind => {
      const row = document.querySelector(".page-sidebar")!;
      const touch = new Touch({ identifier: 3, target: row, clientX: 90, clientY: 100 });
      row.dispatchEvent(new TouchEvent(kind, { bubbles: true, changedTouches: [touch] }));
    }, kind);
    await frames();
    const selected = await page.evaluate(() => {
      const ui = ((window as any).__exoApp as App).ui;
      const pager = document.querySelector(".pager")!;
      return [ui.openConvId.peek(), ui.page.peek(), pager.scrollLeft / pager.clientWidth];
    });
    assert.deepEqual(selected, ["c1", "chat", 2], "show the linked chat after " + kind);
    await page.evaluate(() => ((window as any).__exoApp as App).setPage("sidebar"));
    await page.waitForFunction(() => {
      const pager = document.querySelector(".pager")!;
      return pager.scrollLeft === pager.clientWidth && !((window as any).__exoApp as App).ui.paging.peek();
    });
  }
  console.log("PASS deep link during a held sidebar touch");

  // Chat is still the logical page until the back swipe settles. Opening
  // another conversation changes the target without changing that page.
  await page.evaluate(() => ((window as any).__exoApp as App).openConversation("c1"));
  await page.waitForFunction(() => {
    const pager = document.querySelector(".pager")!;
    return pager.scrollLeft === 2 * pager.clientWidth;
  });
  await moveBack("start");
  await page.evaluate(() => {
    const app = (window as any).__exoApp as App;
    (app.bridge as FakeBridge).emit({ type: "url.open", url: "exocortex://conversation/c2" });
  });
  await page.waitForFunction(() => ((window as any).__exoApp as App).ui.openConvId.peek() === "c2");
  await moveBack("finish");
  await page.waitForFunction(() => !((window as any).__exoApp as App).ui.paging.peek());
  assert.equal((await navigation())[0], "chat", "the old back swipe hid the linked chat");
  assert.equal(await page.locator(".pager").evaluate(p => p.scrollLeft / p.clientWidth), 2);
  console.log("PASS deep link during a back swipe from another chat");

  // Use a real browser touch here. Its end goes to the original DOM node
  // even when a link has unmounted that conversation in the meantime.
  await page.evaluate(() => ((window as any).__exoApp as App).openConversation("c1"));
  await page.locator('[data-key="u:1"]').waitFor();
  await frames();
  const point = await page.locator(".chat-title").evaluate(el => {
    const r = el.getBoundingClientRect();
    const x = r.left + r.width / 2, y = r.top + r.height / 2;
    if (!el.contains(document.elementFromPoint(x, y))) throw Error("touch would miss the outgoing header");
    return { x, y };
  });
  await session.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
  assert.equal(await page.evaluate(() => ((window as any).__exoApp as App).ui.touching.peek()), true);
  await page.evaluate(() => ((window as any).__exoApp as App).openConversation("c2"));
  await page.locator('[data-key="u:1"]').waitFor({ state: "detached" });
  await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await frames();
  assert.equal(await page.evaluate(() => ((window as any).__exoApp as App).ui.touching.peek()), false, "detached touch blocked updates");
  await page.evaluate(() => ((window as any).__exoApp as App).setPage("sidebar"));
  await page.waitForFunction(() => {
    const pager = document.querySelector(".pager")!;
    return pager.scrollLeft === pager.clientWidth;
  });
  console.log("PASS touch released after conversation switch");
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
