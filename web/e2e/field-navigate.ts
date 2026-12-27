/** Offline only. Point EXO_FIELD_DIST to a private Vite build. */
import assert from "node:assert/strict";
import { chromium, devices } from "playwright-core";
import type { DisplayEntry } from "../src/daemon/types";
import type { App } from "../src/state/app";
import type { FakeBridge } from "../src/bridge/fake";
import { emptyTranscript } from "../src/state/transcript/model";
import { summary } from "../test/fake-daemon";

const dist = process.env.EXO_FIELD_DIST;
assert.ok(dist);
const browser = await chromium.launch({
  executablePath: process.env.EXO_E2E_CHROMIUM,
  args: ["--disable-background-networking", "--host-resolver-rules=MAP * ~NOTFOUND"],
});
try {
  const page = await browser.newPage({ ...devices["iPhone 13"], offline: true, serviceWorkers: "block" });
  page.setDefaultTimeout(3500);
  const errors: string[] = [];
  page.on("pageerror", (err) => errors.push(err.message));
  await page.route("**/*", (route) => {
    const { origin, pathname } = new URL(route.request().url());
    if (origin !== "https://offline.test" || !/^\/(assets\/[\w.-]+)?$/.test(pathname)) return route.abort();
    return route.fulfill({ path: dist + (pathname === "/" ? "/index.html" : pathname) });
  });
  const sidebar = { v: 2, conversations: [summary("a"), summary("b")], folders: [] };
  const states = ["a", "b"].map((id) => {
    const s = emptyTranscript(id);
    s.loaded = true;
    const file = '<exocortex_file name_base64="cmVwb3J0LnR4dA==" size_bytes="128" truncated="false">\n[Attached file: report.txt]\n'
      + "row\n".repeat(30) + "needle\n</exocortex_file>";
    s.messages = [{ kind: "user", key: id, text: id === "a" ? "Question a" : file, metadata: null }];
    s.window.total = 1;
    return s;
  });
  await page.addInitScript(({ sidebar, states }) => {
    Object.defineProperty(window, "__exoApp", {
      configurable: true,
      set(app: App) {
        Object.defineProperty(window, "__exoApp", { value: app });
        if (app.bridge.kind !== "fake") throw Error("Expected FakeBridge");
        const bridge = app.bridge as FakeBridge;
        bridge.ssh.state = "waiting";
        bridge.storage.set("ui", JSON.stringify({ page: "chat", openConvId: "a" }));
        bridge.storage.set("cache/sidebar", JSON.stringify(sidebar));
        for (const state of states) bridge.storage.set("cache/conv/" + state.convId, JSON.stringify({ v: 1, savedAt: Date.now(), state }));
      },
    });
  }, { sidebar, states });
  await page.goto("https://offline.test/?bridge=fake&safe=47,34");
  await page.locator(".transcript.placed").waitFor();
  // Leaving a chat unmounts its composer. The fresh keyboard shortcut
  // must still wait for the pending send, like the disabled button.
  const input = page.locator(".composer-grow textarea");
  await page.evaluate(() => {
    const w = window as any;
    const app = w.__exoApp as App;
    w.submissions = [];
    w.previousStatus = app.client.status.peek();
    w.originalSubmit = app.submit;
    (app.client.status as { value: string }).value = "ready";
    app.submit = async text => {
      w.submissions.push(text);
      if (text === "first") await new Promise<void>(resolve => { w.acknowledge = resolve; });
      return true;
    };
  });
  await input.fill("first");
  await page.keyboard.press("Control+Enter");
  await page.locator(".composer .send .spinner").waitFor();
  await page.evaluate(() => ((window as any).__exoApp as App).openConversation("b"));
  await page.locator('[data-key="b"]').waitFor();
  await page.evaluate(() => ((window as any).__exoApp as App).openConversation("a"));
  await page.locator(".composer .send .spinner").waitFor();
  await input.fill("second");
  assert.ok(await page.locator(".composer .send").isDisabled());
  await page.keyboard.press("Control+Enter");
  assert.deepEqual(await page.evaluate(() => {
    const w = window as any;
    return [w.submissions, w.__exoApp.composer.submitting.peek().has("a")];
  }), [["first"], true]);
  await page.evaluate(() => (window as any).acknowledge());
  await page.locator(".composer .send:enabled").waitFor();
  await page.keyboard.press("Control+Enter");
  assert.deepEqual(await page.evaluate(() => {
    const w = window as any;
    const app = w.__exoApp as App;
    app.submit = w.originalSubmit;
    (app.client.status as { value: string }).value = w.previousStatus;
    app.drafts.clear("a");
    return w.submissions;
  }), ["first", "second"]);
  console.log("A remounted keyboard shortcut waits for the first send to finish.");

  await page.getByLabel("Conversation menu").tap();
  await page.locator(".action-item", { hasText: "Find in chat" }).tap();
  await page.locator(".find-input").fill("question");
  await page.locator(".find-hit").waitFor();
  await page.evaluate(() => {
    const app = (window as any).__exoApp as App;
    const store = app.transcripts.get("a");
    store.state.value = {
      ...store.current,
      messages: [{ kind: "user", key: "old", text: "Earlier question", metadata: null }, ...store.current.messages],
      tail: [{ kind: "system", key: "new", text: "Live question" }],
    };
  });
  await page.locator(".find-hit").nth(2).waitFor();
  assert.deepEqual(await page.locator(".find-preview").allTextContents(), ["Earlier question", "Question a", "Live question"]);
  const keyboard = async (height: number) => {
    await page.evaluate(height => {
      const app = (window as any).__exoApp as App;
      (app.bridge as FakeBridge).emit({ type: "keyboard", visible: !!height, height, duration: 0, curve: "linear" });
    }, height);
    await page.waitForFunction(h => getComputedStyle(document.querySelector(".sheet")!).bottom === h + "px", height);
  };
  const landscape = async () => {
    await page.setViewportSize({ width: 844, height: 390 });
    await page.evaluate(() => {
      const root = document.documentElement.style;
      root.setProperty("--sat", "0px");
      root.setProperty("--sab", "21px");
      root.setProperty("--sal", "59px");
      root.setProperty("--sar", "59px");
    });
  };
  await landscape();
  await page.evaluate(() => {
    const store = ((window as any).__exoApp as App).transcripts.get("a");
    store.state.value = { ...store.current, window: { ...store.current.window, hasOlder: true, startIndex: 30 } };
  });
  await page.locator(".find-note").waitFor();
  for (const height of [216, 253]) {
    await keyboard(height);
    const available = await page.locator(".find-results").evaluate(el => el.clientHeight);
    assert.ok(available >= 44, `Find results have only ${available}px with a ${height}px keyboard`);
    assert.ok(await page.locator(".find-hit").first().evaluate(el => {
      const r = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + 22));
    }));
    const loadAll = page.locator(".find-note button");
    await loadAll.scrollIntoViewIfNeeded();
    assert.ok(await loadAll.evaluate(el => {
      const r = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
    }));
  }
  await keyboard(0);
  await page.evaluate(() => {
    const app = (window as any).__exoApp as App;
    (app.bridge as FakeBridge).emit({ type: "notifications.tapped", tap: { id: "b1", data: { convId: "b" } } });
  });
  await page.locator('[data-key="b"]').waitFor();
  await page.locator(".find-input").waitFor({ state: "detached" });
  assert.deepEqual(errors, []);
  console.log("Offline notification opened B and dismissed A's mixed older/live results.");

  // An extracted attachment uses the full-text reader. Change the keyboard
  // height without typing again so the previous match must be re-revealed.
  await page.locator(".file-chip").tap();
  await page.getByLabel("Find in text").tap();
  const readerFind = page.locator(".reader-find-input");
  await readerFind.fill("needle");
  const status = page.locator(".reader-find-status");
  await status.filter({ hasText: "1/1" }).waitFor();
  await page.waitForFunction(() => CSS.highlights.has("reader-current"));
  await readerFind.fill("absent");
  await status.filter({ hasText: "No matches" }).waitFor();
  await page.waitForFunction(() => !CSS.highlights.has("reader-match"));
  const stale = await page.evaluate(() => CSS.highlights.has("reader-current"));
  await readerFind.fill("needle");
  await status.filter({ hasText: "1/1" }).waitFor();
  const heights: number[] = [];
  for (const height of [216, 253]) {
    await keyboard(height);
    heights.push(await page.locator(".reader-scroll").evaluate(el => el.clientHeight));
  }
  assert.deepEqual({ stale, readable: heights.every(h => h >= 44) }, { stale: false, readable: true });
  await page.waitForFunction(() => {
    const match = CSS.highlights.get("reader-current")?.values().next().value as Range | undefined;
    const box = document.querySelector(".reader-scroll")!.getBoundingClientRect();
    const r = match?.getBoundingClientRect();
    return r && r.top >= box.top && r.bottom <= box.bottom;
  });
  await keyboard(0);
  await page.locator(".reader-done").tap();
  await readerFind.waitFor({ state: "detached" });
  console.log("Reader clears obsolete highlights and keeps the match visible above the keyboard.");

  // Landscape can leave only 72px between the sheet title and keyboard.
  // A multiline recovery must not push the field, Ask or the answer below it.
  await page.evaluate(() => {
    const app = (window as any).__exoApp as App;
    app.handleEvent({ type: "btw_started", convId: "b", sessionId: "test", provider: "anthropic", model: "m", startedAt: 1, query: "one" });
    app.handleEvent({ type: "btw_text_chunk", convId: "b", sessionId: "test", text: "two" });
    app.handleEvent({ type: "btw_finished", convId: "b", sessionId: "test", endedAt: 2 });
  });
  await page.getByLabel("Aside: answered. Open.").tap();
  const aside = page.getByLabel("Ask aside", { exact: true });
  await aside.fill("first\nnewer");
  await page.waitForFunction(() => document.querySelector(".sheet")!.getBoundingClientRect().bottom <= innerHeight);
  for (const [height, textSize] of [[216, 0], [253, 0], [253, 6]] as const) {
    await page.evaluate(textSize => ((window as any).__exoApp as App).settings.update({ textSize }), textSize);
    await page.waitForFunction(large => document.documentElement.classList.contains("text-large") === large, textSize === 6);
    await keyboard(height);
    for (const selector of [".btw-input .ops-input", ".btw-send", ".btw-bar button", ".btw-scroll"]) {
      const visible = await page.locator(selector).evaluate((el, height) => {
        const r = el.getBoundingClientRect();
        const x = r.x + r.width / 2;
        return r.height >= 44 && r.bottom <= innerHeight - height && r.left >= 59 && r.right <= innerWidth - 59
          && [r.top + 2, r.bottom - 2].every(y => el.contains(document.elementFromPoint(x, y)));
      }, height);
      assert.ok(visible, `${selector} clipped with a ${height}px keyboard at text size ${textSize}`);
    }
  }
  await page.evaluate(() => ((window as any).__exoApp as App).settings.update({ textSize: 0 }));
  await keyboard(0);
  assert.equal(await aside.inputValue(), "first\nnewer");
  await page.locator(".overlay-backdrop").tap({ position: { x: 15, y: 15 } });
  await aside.waitFor({ state: "detached" });
  console.log("Aside controls and answer stay visible above the keyboard.");

  // A save can sit behind another write. Do not let a second edit appear
  // to take effect while the first one is still awaiting its reply.
  await page.evaluate(() => {
    const w = window as any;
    const app = w.__exoApp as App;
    app.sidebar.queue.value = [{
      id: "q", convId: "b", createdAt: Date.now(), text: "first", timing: "message-end", source: "daemon",
      images: [{ mediaType: "image/png", sizeBytes: 68, base64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=" }],
    }];
    app.queueOps.update = () => new Promise<void>((_, reject) => { w.rejectSave = () => reject(Error("offline")); });
  });
  await page.getByLabel("Queued message actions").tap();
  const edit = page.locator(".action-item", { hasText: /^Edit…/ });
  const iconLeft = await edit.locator(".action-icon").evaluate(el => el.getBoundingClientRect().left);
  await edit.tap();
  const queued = page.getByLabel("Queued message text");
  // The keyboard and larger text can hide the caret without another
  // keypress. Check both the outer sheet and the editor's own scroll.
  const checkEditor = async (field: typeof queued, save: typeof queued, line: number) => {
    const text = Array.from({ length: 25 }, (_, i) => "row " + i).join("\n");
    await field.fill(text);
    await field.evaluate((el: HTMLTextAreaElement, line) => {
      const pos = el.value.indexOf("row " + line) + ("row " + line).length;
      el.setSelectionRange(pos, pos);
      el.scrollTop = (line + 1) * parseFloat(getComputedStyle(el).lineHeight) + 20 - el.clientHeight;
    }, line);
    for (const [height, textSize] of [[216, 0], [253, 0], [253, 6]] as const) {
      await page.evaluate(textSize => ((window as any).__exoApp as App).settings.update({ textSize }), textSize);
      await page.waitForFunction(large => document.documentElement.classList.contains("text-large") === large, textSize === 6);
      await keyboard(height);
      await page.waitForFunction(({ line, height }) => {
        const el = document.querySelector<HTMLTextAreaElement>(".sheet-textarea")!;
        const body = el.closest(".sheet-body")!.getBoundingClientRect();
        const r = el.getBoundingClientRect();
        const css = getComputedStyle(el);
        const pad = parseFloat(css.paddingTop);
        const row = (el.scrollHeight - pad - parseFloat(css.paddingBottom)) / 25;
        const y = pad + line * row - el.scrollTop;
        return el === document.activeElement && r.height >= 44 && r.top >= body.top - 1 && r.bottom <= body.bottom + 1
          && r.bottom <= innerHeight - height && y >= -1 && y + row <= el.clientHeight + 1;
      }, { line, height });
    }
    assert.equal(await field.inputValue(), text);
    await page.evaluate(() => ((window as any).__exoApp as App).settings.update({ textSize: 0 }));
    await page.waitForFunction(() => !document.documentElement.classList.contains("text-large")
      && document.querySelector(".sheet-textarea")!.getBoundingClientRect().height >= 70);
    await save.scrollIntoViewIfNeeded();
    assert.ok(await save.evaluate(el => {
      const r = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
    }));
    await keyboard(0);
  };
  await page.emulateMedia({ reducedMotion: "reduce" });
  await checkEditor(queued, page.locator(".sheet-form .btn.primary"), 24);
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await queued.fill("edited");
  const edges = await queued.evaluate(el => {
    const r = el.getBoundingClientRect();
    return [r.left, innerWidth - r.right];
  });
  // A system gesture can interrupt a downward swipe past the close
  // threshold. The editor must return, with the unsaved change intact.
  const shifted = await page.getByRole("dialog", { name: "Edit queued message" }).evaluate(el => {
    const grab = el.querySelector(".sheet-grabber")!;
    for (const [type, clientY] of [["touchstart", 60], ["touchmove", 330], ["touchcancel", 330]] as const) {
      const finger = new Touch({ identifier: 1, target: grab, clientX: 400, clientY });
      grab.dispatchEvent(new TouchEvent(type, { bubbles: true, touches: type === "touchcancel" ? [] : [finger], changedTouches: [finger] }));
      if (type === "touchmove" && !(el as HTMLElement).style.transform) throw Error("drag did not start");
    }
    return (el as HTMLElement).style.transform;
  });
  assert.deepEqual({ shifted, safe: [iconLeft, ...edges].every(edge => edge >= 59) }, { shifted: "", safe: true });
  assert.equal(await queued.inputValue(), "edited");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => {
    const root = document.documentElement.style;
    root.setProperty("--sat", "47px");
    root.setProperty("--sab", "34px");
    root.removeProperty("--sal");
    root.removeProperty("--sar");
  });
  await page.locator(".sheet-form .btn.primary").tap();
  await page.locator(".sheet-form .spinner").waitFor();
  const blocked = async () => ({
    editor: !await queued.isEditable(),
    delivery: await page.locator('.sheet-form [role="radio"]:enabled').count() === 0,
    remove: await page.getByLabel("Remove image 1").isDisabled(),
  });
  const during = await blocked();
  await page.evaluate(() => (window as any).rejectSave());
  await page.locator(".sheet-form .sheet-error").waitFor();
  const after = await blocked();
  assert.equal(await queued.inputValue(), "edited");
  await page.locator(".sheet-form .btn.secondary").tap();

  // A command can fail while the Edit… menu is open, restoring its text.
  await page.evaluate(() => {
    const store = ((window as any).__exoApp as App).transcripts.get("b");
    store.state.value = {
      ...store.current,
      messages: [{ kind: "instructions", key: "instructions", text: "Brief" }, ...store.current.messages],
    };
  });
  await page.getByLabel("Conversation menu").tap();
  await page.locator(".action-item", { hasText: /^Edit…/ }).tap();
  const instructions = page.locator(".action-item", { hasText: "System instructions" });
  await instructions.waitFor();
  await page.evaluate(() => ((window as any).__exoApp as App).failSend("b", "recovered", "offline"));
  await instructions.tap();
  await instructions.waitFor({ state: "detached" });
  const draft = await page.evaluate(() => ((window as any).__exoApp as App).drafts.get("b"));
  await page.evaluate(() => ((window as any).__exoApp as App).drafts.clear("b"));
  await page.getByLabel("Conversation menu").tap();
  await page.locator(".action-item", { hasText: /^Edit…/ }).tap();
  await instructions.waitFor();
  await page.evaluate(() => {
    const store = ((window as any).__exoApp as App).transcripts.get("b");
    store.state.value = {
      ...store.current,
      messages: store.current.messages.map(m => m.kind === "instructions" ? { ...m, text: "Current" } : m),
    };
  });
  await instructions.tap();
  await instructions.waitFor({ state: "detached" });
  const current = await page.evaluate(() => ((window as any).__exoApp as App).drafts.get("b"));
  assert.deepEqual({ during, after, draft, current }, {
    during: { editor: true, delivery: true, remove: true },
    after: { editor: false, delivery: false, remove: false },
    draft: "recovered", current: "/instructions Current",
  });
  assert.deepEqual(errors, []);
  console.log("Queue controls lock through Save and stale instructions preserve a recovered draft.");

  // A pullback can finish while he chooses a delivery time for a different
  // message. Capture submissions at the boundary instead of opening a channel.
  await page.evaluate(() => {
    const w = window as any;
    const app = w.__exoApp as App;
    (app.client.status as { value: string }).value = "ready";
    w.choices = [];
    app.submit = async (text, opts) => {
      w.choices.push([text, opts?.timing ?? null, app.attachments.get("b").length, app.chatReplies.peek().get("b")?.id ?? null]);
      return true;
    };
  });
  for (const change of ["text", "file", "reply", "offline", "none", "finished"]) {
    await page.evaluate(() => {
      const app = (window as any).__exoApp as App;
      app.attachments.clear("b");
      app.clearReply("b");
      (app.client.status as { value: string }).value = "ready";
      app.sidebar.patch("b", { streaming: true });
    });
    await input.fill(change);
    await page.getByLabel("Choose when to queue message").tap();
    const deliver = page.locator(".action-item", { hasText: /^Next tool call/ });
    await deliver.waitFor();
    await page.evaluate(change => {
      const app = (window as any).__exoApp as App;
      if (change === "text") app.restoreDraft("b", "earlier");
      if (change === "file") app.restoreDraft("b", "", [{ id: "f", kind: "file", name: "restored.txt", text: "older", sizeBytes: 5, truncated: false }]);
      if (change === "reply") app.restoreReply("b", { id: "earlier", author: "agent", at: 3, excerpt: "old" });
      if (change === "offline") (app.client.status as { value: string }).value = "offline";
      if (change === "finished") app.sidebar.patch("b", { streaming: false });
    }, change);
    if (change === "finished") {
      // Send keeps the keyboard up. The sheet still owns the decision
      // even if the model finishes before the next keydown.
      assert.ok(await input.evaluate(el => el === document.activeElement));
      await page.keyboard.press("Meta+Enter");
      assert.ok(!await page.evaluate(() => (window as any).choices.some(([text]: string[]) => text === "finished")));
    }
    if (change === "none") {
      // The button stays mounted during its exit animation. A second
      // Return must not activate the same action again.
      await deliver.focus();
      await page.keyboard.press("Enter");
      await page.keyboard.press("Enter");
    } else await deliver.tap();
    await deliver.waitFor({ state: "detached" });
  }
  assert.deepEqual(await page.evaluate(() => (window as any).choices), [
    ["none", "next-turn", 0, null], ["finished", null, 0, null],
  ]);
  assert.deepEqual(errors, []);
  console.log("Delivery choices send only the original draft, even if the reply finished.");

  // A peer's entire turn can start and end under the sheet. Rewind would
  // erase that unseen turn even though the selected message is unchanged.
  await page.evaluate(() => {
    const w = window as any;
    const app = w.__exoApp as App;
    app.sidebar.queue.value = [];
    app.drafts.clear("b");
    const store = app.transcripts.get("b");
    store.loading.value = false;
    w.unwinds = 0;
    app.client.request = async cmd => {
      if (cmd.type === "unwind_conversation") w.unwinds++;
      throw Error("unexpected request");
    };
    store.dispatch({
      type: "conversation_loaded", convId: "b", provider: "anthropic", model: "m", effort: "low", fastMode: false,
      entries: [{ type: "user", text: "Question to edit", unwindFingerprint: "original" }],
      contextTokens: 1, toolOutputsIncluded: false,
    });
  });
  await page.getByLabel("Conversation menu").tap();
  await page.locator(".action-item", { hasText: /^Edit…/ }).tap();
  await page.locator(".action-item", { hasText: "Question to edit" }).tap();
  const edited = page.getByLabel("Edited message");
  await landscape();
  await checkEditor(edited, page.locator(".rewind-confirm"), 11);
  await edited.fill("unsent edit");
  await page.evaluate(() => {
    const app = (window as any).__exoApp as App;
    app.handleEvent({ type: "queue_updated", messages: [
      { id: "q-peer", convId: "b", text: "queued by a peer", createdAt: 1, source: "daemon", timing: "next-turn" },
    ] });
  });
  await page.locator(".rewind-confirm").tap();
  await page.locator(".sheet-form .sheet-error").waitFor();
  assert.equal(await page.evaluate(() => (window as any).unwinds), 0);
  assert.match(await page.locator(".sheet-form .sheet-error").innerText(), /queue changed/i);
  assert.equal(await edited.inputValue(), "unsent edit");
  await page.evaluate(() => {
    const app = (window as any).__exoApp as App;
    app.handleEvent({ type: "queue_updated", messages: [] });
    app.handleEvent({
      type: "history_updated", convId: "b", contextTokens: 1, toolOutputsIncluded: false,
      entries: [{ type: "user", text: "Question to edit", unwindFingerprint: "original" },
        { type: "user", text: "peer prompt" }, { type: "ai", metadata: null, blocks: [{ type: "text", text: "peer answer" }] }],
    });
  });
  await page.locator(".rewind-confirm").tap();
  await page.locator(".sheet-form .sheet-error").filter({ hasText: /conversation changed/i }).waitFor();
  assert.equal(await page.evaluate(() => (window as any).unwinds), 0);
  assert.equal(await edited.inputValue(), "unsent edit");
  assert.deepEqual(errors, []);
  console.log("Rewind preserved the queued prompt and peer turn received under the editor.");

  // The model may reuse call_0 even within one entry. Lazy results need
  // occurrence identity across turns; inline pairs must not steal each other.
  await keyboard(0);
  await page.locator(".sheet-form .btn.secondary", { hasText: "Cancel" }).tap();
  await edited.waitFor({ state: "detached" });
  await page.setViewportSize({ width: 390, height: 844 });
  for (const inline of [false, true]) {
    await page.evaluate(inline => {
      const w = window as any;
      const app = w.__exoApp as App;
      app.setView("detail");
      const blocks = (i: number) => [
        { type: "tool_call", toolCallId: "call_0", toolName: "bash", input: { command: "ls " + i }, summary: "ls " + i },
        { type: "tool_result", toolCallId: "call_0", toolName: "bash", isError: false,
          ...(inline ? { output: i ? "second" : "first" } : { output: "", outputRef: "result-" + i }) },
      ];
      const assistant = (i: number) => ({ type: "ai", metadata: { startedAt: i + 2, endedAt: i + 3, model: "m", tokens: 1 }, blocks: blocks(i) });
      const entries = inline
        ? [{ ...assistant(0), blocks: [...blocks(0), ...blocks(1)] }]
        : [assistant(0), { type: "user", text: "again" }, assistant(1)];
      w.lookups = [];
      w.__exoApp.client.request = async (cmd: { type: string; toolCallIds: string[] }) => {
        if (cmd.type !== "load_tool_outputs") throw Error("unexpected " + cmd.type);
        w.lookups.push(cmd.toolCallIds);
        return { type: "tool_outputs_loaded", convId: "b", outputs: [
          { toolCallId: "call_0", outputRef: "result-0", output: "alpha" },
          { toolCallId: "call_0", outputRef: "result-1", output: "beta" },
        ] };
      };
      app.handleEvent({ type: "history_updated", convId: "b", contextTokens: 1, toolOutputsIncluded: inline,
        resetHistoryWindow: true, entries: entries as DisplayEntry[] });
    }, inline);
    const outputs = page.locator(".tool-output");
    await outputs.nth(1).filter({ hasText: inline ? "second" : "beta" }).waitFor();
    assert.deepEqual(await outputs.allTextContents(), inline ? ["first", "second"] : ["alpha", "beta"]);
    assert.deepEqual(await page.evaluate(() => (window as any).lookups), inline ? [] : [["call_0"]]);
  }
  assert.deepEqual(errors, []);
  console.log("A reused call ID kept distinct compact and inline tool results.");
} finally {
  await browser.close();
}
