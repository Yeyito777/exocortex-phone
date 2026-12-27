import { afterEach, expect, test } from "bun:test";
import { FakeBridge } from "../src/bridge/fake";
import type { Event } from "../src/daemon/types";
import { App } from "../src/state/app";
import { msgPlainText } from "../src/ui/chat/plaintext";
import { disclosureSet } from "../src/ui/chat/expansion";
import { loadAllHistory, openFoldedHit, searchMessages } from "../src/ui/chat/search";
import { FakeDaemon, summary } from "./fake-daemon";
import { until } from "./helpers";

let running: App | null = null;
afterEach(() => { running?.dispose(); running = null; });

const tools = { type: "tools_available", providers: [], tools: [{ name: "send_user_message" }] } as unknown as Event;

async function setup(bridge = new FakeBridge(), bootstrapTools = false) {
  await bridge.start();
  const daemon = new FakeDaemon(bridge);
  daemon.on("get_history_revisions", (cmd, d) => d.reply(cmd, { type: "history_revisions", revs: {} }));
  if (bootstrapTools) daemon.on("ping", (cmd, d) => {
    if (cmd.type !== "ping" || cmd.updateStatusOnly) return d.reply(cmd, { type: "pong" });
    d.push({ type: "pong", reqId: cmd.reqId }, tools, { type: "conversations_list", conversations: [], folders: [] });
  });
  const app = running = new App(bridge);
  await app.hydrate();
  app.settings.update({ notifyOnComplete: true });
  app.start();
  await until(() => app.client.status.peek() === "ready" && app.sidebar.loaded.peek());
  return { app, daemon, bridge };
}

const loaded = (convId: string, entries: unknown[] = []) => ({
  type: "conversation_loaded", convId, provider: "anthropic", model: "m", effort: "low", fastMode: false,
  entries, historyStartIndex: 0, historyTotalEntries: entries.length, hasOlderHistory: false, contextTokens: null, toolOutputsIncluded: false,
}) as Event;

function calls(bridge: FakeBridge, method: string) {
  return bridge.calls.filter((c) => c.method === method).map((c) => c.params as Record<string, unknown>);
}

const compactTurn = [{
  type: "ai", metadata: { startedAt: 1, endedAt: 2, model: "m", tokens: 1 },
  blocks: [
    { type: "tool_call", toolCallId: "t", toolName: "bash", input: { command: "ls" }, summary: "ls" },
    { type: "tool_result", toolCallId: "t", toolName: "bash", output: "", isError: false },
  ],
}] as const;
const compactPage = (historyRev?: string) => ({ ...loaded("a", [...compactTurn]), historyRev }) as Event;
const compactRefresh = (resetHistoryWindow: boolean) => ({
  ...compactPage(), type: "history_updated", resetHistoryWindow,
}) as Event;
const outputReply = (output: string): Event => ({
  type: "tool_outputs_loaded", convId: "a", outputs: [{ toolCallId: "t", output }],
});

for (const change of ["trim", "rewind", "reopen", "legacy reopen"] as const) {
  test(`a ${change} cannot put old tool output in the new compact transcript or its export`, async () => {
    const { app, daemon } = await setup();
    const store = app.transcripts.get("a");
    const copy = () => msgPlainText(store.current.messages[0]!, { tools: new Map(), styles: [], outputs: store.toolOutputs.peek(), withOutputs: true });
    app.handleEvent(compactPage("one"));
    let output = "old output";
    daemon.on("load_tool_outputs", (cmd, d) => d.reply(cmd, outputReply(output)));
    app.loadToolOutputs("a", ["t"]);
    await until(() => copy().includes("old output"));
    app.handleEvent(compactPage("one"));
    app.handleEvent(compactRefresh(false));
    expect(copy()).toContain("old output");
    if (change === "rewind") {
      app.handleEvent({ type: "conversation_unwound", convId: "a", status: "applied", operationId: "op", userMessageIndex: 0,
        historyTotalEntries: 0, contextTokens: 0, summary: summary("a") });
      app.handleEvent(compactRefresh(false));
    } else if (change === "trim") app.handleEvent(compactRefresh(true));
    else app.handleEvent(compactPage(change === "reopen" ? "two" : undefined));
    expect(copy()).not.toContain("old output");
    output = "[Output removed by /trim]";
    app.loadToolOutputs("a", ["t"]);
    await until(() => copy().includes(output));
  });
}

test("a reset before handoff cancels the old tool lookup and clears stale retry buttons", async () => {
  const { app, daemon } = await setup();
  const store = app.transcripts.get("a");
  app.handleEvent(compactPage());
  daemon.on("load_tool_outputs", (cmd, d) => d.reply(cmd, { type: "tool_outputs_loaded", convId: "a", outputs: [] }));
  app.loadToolOutputs("a", ["t"]);
  await until(() => store.toolOutputErrors.peek().has("t"));
  app.loadToolOutputs("a", ["t"]);
  app.handleEvent(compactRefresh(true));
  expect(await app.client.probe()).toBe(true);
  expect(daemon.received.filter(c => c.type === "load_tool_outputs")).toHaveLength(1);
  expect(store.toolOutputErrors.peek().size).toBe(0);
  expect(store.toolOutputsLoading.peek().size).toBe(0);
});

for (const stale of ["success", "error"] as const) {
  test(`a pre-trim tool output ${stale} cannot finish the replacement request`, async () => {
    const { app, daemon } = await setup();
    const store = app.transcripts.get("a");
    const requests = () => daemon.received.filter(c => c.type === "load_tool_outputs");
    app.handleEvent(compactPage());
    app.loadToolOutputs("a", ["t"]);
    await until(() => requests().length === 1);
    app.handleEvent(compactRefresh(true));
    app.loadToolOutputs("a", ["t"]);
    daemon.reply(requests()[0]!, stale === "success" ? outputReply("old") : { type: "error", message: "old" });
    expect(await app.client.probe()).toBe(true);
    expect(store.toolOutputsLoading.peek().has("t")).toBe(true);
    expect(store.toolOutputErrors.peek().has("t")).toBe(false);
    expect(store.toolOutputs.peek().has("t")).toBe(false);
    expect(requests()).toHaveLength(2);
    daemon.reply(requests()[1]!, outputReply("new"));
    await until(() => store.toolOutputs.peek().get("t") === "new");
  });
}

test("a clipped banner sends only whole characters to the native shell", async () => {
  const { bridge, daemon } = await setup();
  const prefix = "a".repeat(158);
  daemon.on("load_conversation", (cmd, d) => d.reply(cmd, loaded("b", [{
    type: "system", text: "\n### \n> **" + prefix + "📎 more\nsecond line",
    metadata: { startedAt: 3, endedAt: 3, model: "m", tokens: 0, kind: "sent_message", sent: { route: "phone" } },
  }])));
  daemon.push({ type: "conversation_updated", summary: summary("b"), ownerMessage: true });
  await until(() => calls(bridge, "notifications.post").length === 1);
  expect(calls(bridge, "notifications.post")[0]?.body).toBe(prefix + "…");
});

test("background grace lasts through the last snippet and native notification delivery", async () => {
  const { bridge, daemon } = await setup();
  const work = () => calls(bridge, "shell.setBackgroundWork").map((p) => p.active);
  let finish!: () => void;
  bridge.handlers["notifications.post"] = () => new Promise<void>((resolve) => { finish = resolve; });
  let peek: { reqId?: string } | undefined;
  daemon.on("load_conversation", (cmd) => { if (cmd.type === "load_conversation" && cmd.peek) peek = cmd; });
  daemon.push({ type: "conversation_updated", summary: summary("b", { streaming: true }) });
  await until(() => work().at(-1) === true);
  bridge.emit({ type: "app.state", state: "background" });
  daemon.push({ type: "conversation_updated", summary: summary("b"), ownerTurnFinished: true });
  await until(() => !!peek);
  expect(work()).toEqual([true]);
  daemon.reply(peek!, loaded("b"));
  await until(() => !!finish);
  expect(work()).toEqual([true]);
  finish();
  await until(() => work().at(-1) === false);
  expect(work()).toEqual([true, false]);
});

test("a failed native post does not consume the next owner's banner", async () => {
  const { app, bridge, daemon } = await setup();
  bridge.handlers["notifications.post"] = () => { throw "failed: unavailable"; };
  daemon.on("load_conversation", (cmd, d) => d.reply(cmd, loaded("b")));
  const sent = { type: "conversation_updated", summary: summary("b"), ownerMessage: true } as const;
  daemon.push(sent);
  await until(() => calls(bridge, "notifications.post").length === 1);
  expect(app.ops.notify.posted.peek()).toBe(0);
  delete bridge.handlers["notifications.post"];
  daemon.push(sent);
  await until(() => app.ops.notify.posted.peek() === 1);
  expect(calls(bridge, "notifications.post")).toHaveLength(2);
});

function sentPresence(daemon: FakeDaemon) {
  return daemon.received.flatMap((c) => c.type === "client_presence" ? [c.focused] : []);
}

test("presence reaches a daemon delivering pong and tools in the same batch, including reconnect", async () => {
  const { app, daemon, bridge } = await setup(new FakeBridge(), true);
  await app.client.probe();
  expect(sentPresence(daemon)).toEqual([true]);
  bridge.dropSSH();
  await until(() => app.client.status.peek() !== "ready");
  bridge.setSSH({ state: "connected" });
  await until(() => daemon.opens === 2 && app.client.status.peek() === "ready");
  await app.client.probe();
  expect(sentPresence(daemon)).toEqual([true, true]);
});

test("denied phone notifications keep the fallback available until permission returns", async () => {
  const fake = new FakeBridge();
  fake.handlers["notifications.status"] = () => ({ authorization: "denied" });
  const { app, daemon, bridge } = await setup(fake);
  daemon.push(tools);
  await until(() => sentPresence(daemon).length > 0);
  expect(sentPresence(daemon)).toEqual([false]);
  bridge.emit({ type: "app.state", state: "background" });
  delete bridge.handlers["notifications.status"];
  bridge.emit({ type: "app.state", state: "active" });
  await until(() => sentPresence(daemon).at(-1) === true);
  expect(app.ops.notify.error.peek()).toBeNull();
  bridge.emit({ type: "app.state", state: "background" });
  fake.handlers["notifications.status"] = () => ({ authorization: "denied" });
  bridge.emit({ type: "app.state", state: "active" });
  await until(() => app.ops.notify.authorization.peek() === "denied");
  await app.client.probe();
  expect(sentPresence(daemon)).toEqual([false, true, false]);
});

test("an older status read cannot restore presence after permission was revoked", async () => {
  const { app, daemon, bridge } = await setup();
  daemon.push(tools);
  await until(() => sentPresence(daemon).at(-1) === true);
  let stale!: (result: unknown) => void;
  bridge.handlers["notifications.status"] = () => new Promise((resolve) => { stale = resolve; });
  const first = app.ops.notify.refreshAuthorization();
  bridge.handlers["notifications.status"] = () => ({ authorization: "denied" });
  await app.ops.notify.refreshAuthorization();
  stale({ authorization: "authorized" });
  await first;
  expect(app.ops.notify.authorization.peek()).toBe("denied");
  await app.client.probe();
  expect(sentPresence(daemon)).toEqual([true, false]);
});

const folder = (id: string) => ({ id, name: id, parentId: null, createdAt: 1, updatedAt: 1, pinned: false, sortOrder: 0 });

test("an unrelated same-row patch cannot acknowledge an ignored pin or mute", async () => {
  const { app, daemon } = await setup();
  const row = summary("a");
  const group = folder("f");
  app.sidebar.replaceAll([row], [group]);
  daemon.on("pin_conversation", (_, d) => d.push({ type: "sidebar_state_patched", conversations: [{ ...row, unread: true }] }));
  daemon.on("mute_folder", (_, d) => d.push({ type: "sidebar_state_patched", folders: [{ ...group, name: "new" }] }));
  daemon.on("list_conversations", (cmd, d) => d.reply(cmd, { type: "conversations_list", conversations: [row], folders: [group] }));
  const pin = await app.sidebarActions.pinConversation("a", true);
  const mute = await app.sidebarActions.muteFolder("f", true);
  expect([pin, mute]).toEqual([false, false]);
});

test("rapid pin and unpin retain the last choice until each command is answered", async () => {
  const { app, daemon } = await setup();
  const row = summary("a", { sortOrder: -1 });
  app.sidebar.replaceAll([row], []);
  daemon.on("ping", () => {});
  const pin = app.sidebarActions.pinConversation("a", true);
  const unpin = app.sidebarActions.pinConversation("a", false);
  expect(app.sidebar.conversations.peek().get("a")?.pinned).toBe(false);
  await until(() => daemon.types().filter(t => t === "pin_conversation").length === 2);
  daemon.push({ type: "sidebar_state_patched", conversations: [{ ...row, pinned: true, sortOrder: 3 }] });
  expect(await pin).toBe(true);
  expect(app.sidebar.conversations.peek().get("a")?.pinned).toBe(false);
  expect(app.sidebar.pending.size).toBe(1);
  daemon.push({ type: "sidebar_state_patched", conversations: [row] });
  expect(await unpin).toBe(true);
  expect(app.sidebar.pending.size).toBe(0);
});

test("mark then unmark while the daemon is busy waits for the matching mark", async () => {
  const { app, daemon } = await setup();
  app.sidebar.replaceAll([summary("a")], []);
  daemon.on("ping", () => {});
  const mark = app.sidebarActions.markConversation("a", true);
  const unmark = app.sidebarActions.markConversation("a", false);
  await until(() => daemon.types().filter(t => t === "mark_conversation").length === 2);
  daemon.push({ type: "conversation_marked", convId: "a", marked: true });
  expect(await mark).toBe(true);
  expect(app.sidebar.conversations.peek().get("a")?.marked).toBe(false);
  daemon.push({ type: "conversation_marked", convId: "a", marked: false });
  expect(await unmark).toBe(true);
});

test("a peer's pin patch cannot mask the refusal of a folder move", async () => {
  const { app, daemon } = await setup();
  const folders = [folder("f")];
  app.sidebar.replaceAll([summary("a")], folders);
  daemon.on("move_sidebar_items", (cmd, d) => {
    const conversations = [summary("a", { pinned: true })];
    d.push({ type: "sidebar_state_patched", conversations });
    d.reply(cmd, { type: "conversations_list", conversations, folders });
  });
  expect(await app.sidebarActions.moveItems(["c:a"], "f")).toBe(false);
  expect(app.sidebar.conversations.peek().get("a")).toMatchObject({ pinned: true, folderId: null });
});

test("switching back to a warm chat before the new load cannot repeat its old banner", async () => {
  const { app, daemon, bridge } = await setup();
  app.sidebar.replaceAll([summary("a"), summary("b")], []);
  const message = (text: string) => ({
    type: "system", text, metadata: { startedAt: 3, endedAt: 3, model: "m", tokens: 0, kind: "sent_message", sent: { route: "phone" } },
  });
  daemon.on("load_conversation", (cmd, d) => d.reply(cmd, loaded("a", [message("Old post")])));
  app.openConversation("a");
  await until(() => app.transcripts.get("a").current.loaded);
  daemon.on("load_conversation", (cmd, d) => {
    if (cmd.type === "load_conversation" && cmd.peek) d.reply(cmd, loaded("a", [message("New post")]));
  });
  app.openConversation("b");
  app.openConversation("a");
  bridge.emit({ type: "app.state", state: "background" });
  daemon.push({ type: "conversation_updated", summary: summary("a"), ownerMessage: true });
  await until(() => calls(bridge, "notifications.post").length === 1);
  expect(calls(bridge, "notifications.post")[0]).toMatchObject({ body: "New post" });
});

test("deferred deletion cleanup cannot undo a notification tap on a restored chat", async () => {
  const { app, daemon, bridge } = await setup();
  app.sidebar.replaceAll([summary("a")], []);
  daemon.on("load_conversation", (cmd, d) => d.reply(cmd, loaded("a", [{ type: "user", text: "History" }])));
  app.openConversation("a");
  const store = app.transcripts.get("a");
  await until(() => store.current.loaded);
  daemon.push({ type: "sidebar_state_patched", removedConversationIds: ["a"] });
  daemon.push({ type: "conversation_restored", summary: summary("a") });
  bridge.emit({ type: "notifications.tapped", tap: { id: "tap-a", data: { convId: "a" } } });
  await app.client.probe();
  expect(app.ui.openConvId.peek()).toBe("a");
  expect(app.transcripts.peek("a")).toBe(store);
});

test("a tapped chat missing again before the deferred open still opens on reconnect", async () => {
  const { app, bridge, daemon } = await setup();
  bridge.dropSSH();
  await until(() => app.client.status.peek() !== "ready");
  bridge.emit({ type: "notifications.tapped", tap: { id: "tap-a", threadId: "a" } });
  await Promise.resolve();
  // A partial cached sidebar is swapped out before navigation runs.
  app.sidebar.replaceAll([summary("a")], [], true);
  app.sidebar.replaceAll([summary("b")], [], true);
  await Promise.resolve();
  expect(app.ui.openConvId.peek()).toBeNull();
  daemon.on("ping", (cmd, d) => {
    d.reply(cmd, { type: "pong" });
    d.push({ type: "conversations_list", conversations: [summary("a"), summary("b")], folders: [] });
  });
  bridge.setSSH({ state: "connected" });
  await until(() => app.client.status.peek() === "ready" && app.sidebar.conversations.peek().has("a"));
  expect(app.ui.openConvId.peek()).toBe("a");
});

test("switching chats stops Load all from paging the previous conversation", async () => {
  const { app } = await setup();
  const store = app.transcripts.get("a");
  app.ui.openConvId.value = "a";
  const page = (startIndex: number) => {
    store.state.value = {
      ...store.current, loaded: true,
      window: { ...store.current.window, hasOlder: startIndex > 0, startIndex },
    };
  };
  page(2);
  const requests: string[] = [];
  app.loadOlder = (id) => {
    requests.push(id);
    store.loadingOlder.value = true;
    queueMicrotask(() => {
      app.openConversation("b");
      page(2 - requests.length);
      store.loadingOlder.value = false;
    });
  };
  await loadAllHistory(app, store);
  expect(requests).toEqual(["a"]);
});

test("a search hit inside a folded restart notice opens its row", async () => {
  const { app } = await setup();
  const store = app.transcripts.get("notice");
  app.settings.update({ foldStyle: "rows" });
  store.state.value = { ...store.current, messages: [
    { kind: "user", key: "prompt", text: "What happened?", metadata: null },
    { kind: "system", key: "notice", text: "✗ Daemon restarted" },
    { kind: "assistant", key: "reply", blocks: [{ type: "text", text: "Ready" }], metadata: null },
  ] };
  openFoldedHit(app, store, "notice", "restarted");
  expect(disclosureSet(store.convId).peek().has("turn:prompt")).toBe(true);
});

for (const foldStyle of ["gutter", "rows"] as const) {
  test(`find opens a hit in a rendered tool detail omitted by its old summary (${foldStyle})`, async () => {
    const { app } = await setup();
    const store = app.transcripts.get("tool-" + foldStyle);
    app.settings.update({ foldStyle });
    store.state.value = { ...store.current, messages: [
      { kind: "user", key: "prompt", text: "Check", metadata: null },
      { kind: "assistant", key: "reply", metadata: null, blocks: [
        { type: "tool_call", toolName: "exo", toolCallId: "call", input: { subagent: "Read the almanac" }, summary: "Read…" },
        { type: "text", text: "Done" },
      ] },
    ] };
    const hits = searchMessages(store.current.messages, "almanac", { tools: new Map(), styles: [] });
    expect(hits).toHaveLength(1);
    openFoldedHit(app, store, hits[0]!.key, "almanac");
    expect(disclosureSet(store.convId).peek().size).toBe(1);
  });
}

test("an unavailable error preview does not suppress the next real notification", async () => {
  const { app, daemon, bridge } = await setup();
  const chat = summary("a", { ownerChat: true });
  daemon.on("load_conversation", (cmd, d) => d.reply(cmd, loaded("a")));
  daemon.push({ type: "conversation_updated", summary: chat, ownerTurnFinished: true, ownerTurnFailed: true });
  await until(() => daemon.types().includes("load_conversation"));
  await app.client.probe();
  expect(calls(bridge, "notifications.post")).toHaveLength(0);
  daemon.push({ type: "conversation_updated", summary: chat, ownerMessage: true });
  await app.client.probe();
  await app.client.probe();
  expect(calls(bridge, "notifications.post")).toHaveLength(1);
});

test("a native delivery finishing after a chat was read clears only its own banner", async () => {
  const { app, daemon, bridge } = await setup();
  let finish!: () => void;
  bridge.handlers["notifications.post"] = () => new Promise<void>((resolve) => { finish = resolve; });
  daemon.on("load_conversation", (cmd, d) => d.reply(cmd, loaded("a")));
  bridge.emit({ type: "app.state", state: "background" });
  daemon.push({ type: "conversation_updated", summary: summary("a"), ownerMessage: true });
  await until(() => !!finish);
  const id = calls(bridge, "notifications.post")[0]!.id;
  app.openConversation("a");
  bridge.emit({ type: "app.state", state: "active" });
  await until(() => app.appState.peek() === "active");
  app.setPage("sidebar");
  const before = calls(bridge, "notifications.remove").length;
  finish();
  await app.client.probe();
  expect(calls(bridge, "notifications.remove").slice(before)).toEqual([{ ids: [id] }]);
});

test("a tap during hydration takes precedence over the cold-launch tap", async () => {
  const bridge = new FakeBridge({ hello: { launch: { notificationTap: { id: "first", threadId: "a" } } } });
  await bridge.start();
  const daemon = new FakeDaemon(bridge);
  daemon.on("ping", (cmd, d) => {
    d.reply(cmd, { type: "pong" });
    d.push({ type: "conversations_list", conversations: [summary("a"), summary("b")], folders: [] });
  });
  daemon.on("load_conversation", (cmd, d) => {
    if (cmd.type === "load_conversation") d.reply(cmd, loaded(cmd.convId));
  });
  const app = running = new App(bridge);
  const loading = app.hydrate();
  bridge.emit({ type: "notifications.tapped", tap: { id: "second", data: { convId: "b" } } });
  await loading;
  app.start();
  await until(() => app.sidebar.loaded.peek());
  await app.client.probe();
  expect(app.ui.openConvId.peek()).toBe("b");
  expect(daemon.received.filter(cmd => cmd.type === "load_conversation").map(cmd => cmd.convId)).toEqual(["b"]);
});

test("a background launch registers push once foreground permission is known", async () => {
  const { app, bridge } = await setup(new FakeBridge({ hello: { appState: "background" } }));
  expect(calls(bridge, "push.register")).toHaveLength(0);
  bridge.emit({ type: "app.state", state: "active" });
  await until(() => app.ops.notify.authorized);
  expect(calls(bridge, "push.register")).toHaveLength(1);
  bridge.emit({ type: "app.state", state: "inactive" }, { type: "app.state", state: "active" });
  await app.client.probe();
  expect(calls(bridge, "push.register")).toHaveLength(1);
});

for (const action of ["inactive", "returned", "disabled"] as const) {
  test(`late permission reply cannot suppress fallback after ${action}`, async () => {
    const { app, daemon, bridge } = await setup(new FakeBridge(), true);
    const notify = app.ops.notify;
    await notify.setEnabled(false);
    await app.client.probe();
    const before = sentPresence(daemon).length;
    let grant!: () => void;
    bridge.handlers["notifications.request"] = () => new Promise(resolve => {
      grant = () => resolve({ authorization: "authorized" });
    });
    const request = notify.setEnabled(true);
    if (action === "disabled") {
      await notify.setEnabled(false);
      grant();
      await request;
      expect(notify.enabled).toBe(false);
    } else {
      bridge.emit({ type: "app.state", state: "inactive" });
      await until(() => app.appState.peek() === "inactive");
      if (action === "inactive") {
        grant();
        expect(await request).toBe(true);
      }
      bridge.handlers["notifications.status"] = () => ({ authorization: "denied" });
      bridge.emit({ type: "app.state", state: "active" });
      await until(() => notify.authorization.peek() === "denied");
      if (action === "returned") {
        grant();
        await request;
      }
      expect(notify.authorization.peek()).toBe("denied");
    }
    await app.client.probe();
    expect(sentPresence(daemon).slice(before)).not.toContain(true);
  });
}
