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

const resultEntry = (n: number, outputRef?: string, output = "") => ({
  type: "ai" as const, metadata: { startedAt: n, endedAt: n + 1, model: "m", tokens: 1 },
  blocks: [{ type: "tool_result" as const, toolCallId: "t", toolName: "bash", output, outputRef, isError: false }],
});
const repeatedReply = (a?: string, b?: string): Event => ({
  type: "tool_outputs_loaded", convId: "a", outputs: [
    { toolCallId: "t", outputRef: a, output: "alpha" }, { toolCallId: "t", outputRef: b, output: "beta" },
  ],
});

async function toolHistory(entries: unknown[], reply: Event, start = 0) {
  const { app, daemon } = await setup();
  const store = app.transcripts.get("a");
  const copy = () => store.current.messages.map(m => msgPlainText(m, {
    tools: new Map(), styles: [], outputs: store.toolOutputs.peek(), withOutputs: true,
  }));
  app.handleEvent({ ...loaded("a", entries), historyStartIndex: start, historyTotalEntries: start + entries.length, hasOlderHistory: !!start } as Event);
  daemon.on("load_tool_outputs", (cmd, d) => d.reply(cmd, reply));
  const load = async () => {
    app.loadToolOutputs("a", ["t"]);
    await until(() => !store.toolOutputsLoading.peek().has("t"));
  };
  await load();
  return { app, store, daemon, copy, load };
}

for (const refs of ["both", "reply only", "mixed", "legacy"] as const) {
  test(`reused tool id keeps both results in a complete transcript (${refs})`, async () => {
    const first = refs === "both" ? "1" : undefined;
    const last = refs === "both" || refs === "mixed" ? "2" : undefined;
    const { copy, store } = await toolHistory([resultEntry(1, first), resultEntry(2, last)],
      refs === "legacy" ? repeatedReply() : repeatedReply("1", "2"));
    expect(copy()).toEqual(["alpha", "beta"]);
    expect(store.toolOutputErrors.peek().size).toBe(0);
  });
}

test("a partial page can resolve an opaque output reference without seeing the other occurrence", async () => {
  const { copy } = await toolHistory([resultEntry(2, "one")], repeatedReply("one", "two"), 1);
  expect(copy()).toEqual(["alpha"]);
});

test("an ambiguous legacy result on a partial page is unavailable until paging proves the order", async () => {
  const { copy, store, load } = await toolHistory([resultEntry(2)], repeatedReply("one", "two"), 1);
  expect(copy()).toEqual([""]);
  expect(store.toolOutputErrors.peek().size).toBe(1);
  store.dispatch({
    type: "conversation_history_loaded", convId: "a", historyStartIndex: 0, historyTotalEntries: 2,
    entries: [resultEntry(1)], historyStartUserIndex: 0, historyEndIndex: 1, hasOlderHistory: false,
  });
  await load();
  expect(copy()).toEqual(["alpha", "beta"]);
  expect(store.toolOutputErrors.peek().size).toBe(0);
});

test("a retry belongs to the one missing result and cannot suppress a later reused id", async () => {
  const { app, store, copy, load } = await toolHistory([resultEntry(1, "missing")], repeatedReply("one", "two"));
  expect(store.toolOutputErrors.peek().size).toBe(1);
  const refresh = (ref: string) => app.handleEvent({
    ...loaded("a", [resultEntry(1, ref), resultEntry(2, "two")]), type: "history_updated",
  } as Event);
  refresh("missing");
  await load();
  expect(copy()).toEqual(["", "beta"]);
  expect([...store.toolOutputErrors.peek().keys()]).toMatchObject([{ outputRef: "missing" }]);
  refresh("one");
  expect(store.toolOutputErrors.peek().size).toBe(0);
  await load();
  expect(copy()).toEqual(["alpha", "beta"]);
});

test("a newer compact result reusing the id does not inherit the old cache or suppress a lookup", async () => {
  const { app, copy, daemon, load } = await toolHistory([resultEntry(1)], outputReply("alpha"));
  const refresh = (entries: unknown[]) => app.handleEvent({ ...loaded("a", entries), type: "history_updated" } as Event);
  refresh([resultEntry(1), resultEntry(2, "two")]);
  expect(copy()).toEqual(["alpha", ""]);
  daemon.on("load_tool_outputs", (cmd, d) => d.reply(cmd, repeatedReply("one", "two")));
  await load();
  expect(copy()).toEqual(["alpha", "beta"]);
  refresh([resultEntry(1), resultEntry(2, "different")]);
  expect(copy()).toEqual(["alpha", ""]);
  await load();
  expect(copy()).toEqual(["alpha", ""]);
});

test("an older tool reply cannot supply a replacement using the same id during the lookup", async () => {
  const { app, daemon } = await setup();
  const store = app.transcripts.get("a");
  const requests = () => daemon.received.filter(c => c.type === "load_tool_outputs");
  app.handleEvent(loaded("a", [resultEntry(1)]));
  app.loadToolOutputs("a", ["t"]);
  await until(() => requests().length === 1);
  app.handleEvent({ ...loaded("a", [resultEntry(2)]), type: "history_updated" } as Event);
  daemon.reply(requests()[0]!, outputReply("old"));
  await until(() => requests().length === 2 || !store.toolOutputsLoading.peek().size);
  expect(store.toolOutputs.peek().size).toBe(0);
  expect(requests()).toHaveLength(2);
  daemon.reply(requests()[1]!, outputReply("new"));
  await until(() => !store.toolOutputsLoading.peek().size);
  expect([...store.toolOutputs.peek().values()]).toEqual(["new"]);
});

test("a stored result cannot replace a full live result, including empty output", async () => {
  const { app, copy } = await toolHistory([resultEntry(1)], outputReply("alpha"));
  for (const output of ["live", ""]) {
    app.handleEvent({ type: "streaming_started", convId: "a", model: "m", provider: "anthropic", startedAt: 9 });
    app.handleEvent({ type: "message_complete", convId: "a", blocks: resultEntry(9, undefined, output).blocks, tokens: 1, endedAt: 10 } as Event);
  }
  expect(copy()).toEqual(["alpha", "live", ""]);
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
  await until(() => store.toolOutputErrors.peek().size === 1);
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
    expect(store.toolOutputErrors.peek().size).toBe(0);
    expect(store.toolOutputs.peek().size).toBe(0);
    expect(requests()).toHaveLength(2);
    daemon.reply(requests()[1]!, outputReply("new"));
    await until(() => store.toolOutputs.peek().size === 1);
    expect([...store.toolOutputs.peek().values()]).toEqual(["new"]);
  });
}

test("a clipped banner sends only whole characters to the native shell", async () => {
  const { bridge, daemon } = await setup();
  const prefix = "a".repeat(798);
  daemon.on("load_conversation", (cmd, d) => d.reply(cmd, loaded("b", [{
    type: "system", text: "\n### \n> **" + prefix + "📎** more\nsecond line",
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
  // Coming back ends the grace every absence gets, not the work under way.
  bridge.emit({ type: "app.state", state: "active" });
  await Promise.resolve();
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

for (const cached of [true, false]) {
  test(`a launch tap ${cached ? "in the cache" : "missing from the slim sidebar"} never opens the previous chat`, async () => {
    const target = "1798010000000-abc123";
    const bridge = new FakeBridge({ hello: { launch: { notificationTap: { id: "tap", data: { convId: target } } } } });
    bridge.storage.set("ui", JSON.stringify({ page: "chat", openConvId: "previous" }));
    const rows = [summary("previous"), summary(target, { ownerChat: true })];
    bridge.storage.set("cache/sidebar", JSON.stringify({ v: 2, conversations: cached ? rows : rows.slice(0, 1), folders: [] }));
    await bridge.start();
    const daemon = new FakeDaemon(bridge);
    daemon.on("ping", (cmd, d) => {
      d.reply(cmd, { type: "pong" });
      d.push({ type: "conversations_list", conversations: rows, folders: [] });
    });
    daemon.on("load_conversation", (cmd, d) => {
      if (cmd.type === "load_conversation") d.reply(cmd, loaded(cmd.convId));
    });
    const app = running = new App(bridge);
    await app.hydrate();
    const first = app.ui.openConvId.peek();
    app.start();
    await until(() => app.transcripts.peek(target)?.current.loaded === true);
    expect(daemon.received.filter(c => c.type === "load_conversation").map(c => c.convId)).toEqual([target]);
    expect(daemon.received.find(c => c.type === "load_conversation")?.initialBackfill).toBeUndefined();
    expect(first).toBe(target);
    expect(calls(bridge, "storage.getMany").flatMap(p => p.keys)).not.toContain("cache/conv/previous");
    expect(calls(bridge, "notifications.remove")).toContainEqual({ threadId: target });
  });
}

test("a newer tap during a slow transcript read owns the first live subscription", async () => {
  const target = "1798010000000-abc123";
  const bridge = new FakeBridge();
  bridge.storage.set("ui", JSON.stringify({ page: "chat", openConvId: "previous" }));
  bridge.handlers["storage.getMany"] = ({ keys }) => {
    if (keys.includes("cache/conv/previous")) bridge.emit({ type: "notifications.tapped", tap: { id: "late", data: { convId: target } } });
  };
  await bridge.start();
  const daemon = new FakeDaemon(bridge);
  daemon.on("ping", (cmd, d) => {
    d.reply(cmd, { type: "pong" });
    d.push({ type: "conversations_list", conversations: [summary("previous"), summary(target)], folders: [] });
  });
  daemon.on("load_conversation", (cmd, d) => {
    if (cmd.type === "load_conversation") d.reply(cmd, loaded(cmd.convId));
  });
  const app = running = new App(bridge);
  await app.hydrate();
  app.start();
  await until(() => app.transcripts.peek(target)?.current.loaded === true);
  expect(calls(bridge, "storage.getMany").flatMap(p => p.keys)).toContain(`cache/conv/${target}`);
  expect(daemon.received.filter(c => c.type === "load_conversation").map(c => c.convId)).toEqual([target]);
});

test("a local Chat banner lets him reply offline even outside the slim sidebar", async () => {
  const id = "1798010000000-abc123";
  const live = await setup();
  live.daemon.on("load_conversation", (cmd, d) => d.reply(cmd, loaded(id)));
  live.daemon.push({ type: "conversation_updated", summary: summary(id, { ownerChat: true }), ownerMessage: true });
  await until(() => calls(live.bridge, "notifications.post").length === 1);
  const { data } = calls(live.bridge, "notifications.post")[0]!;
  live.app.dispose();

  const bridge = new FakeBridge({ hello: { launch: { notificationTap: { id: "tap", data } } } });
  await bridge.start();
  bridge.setSSH({ state: "waiting" });
  const app = running = new App(bridge);
  await app.hydrate();
  app.start();
  await until(() => app.draftStorageState === "ok");
  expect(app.ui.openConvId.peek()).toBe(id);
  expect(app.viewOf(id)).toBe("chat");
  expect(await app.submit("reply now")).toBe(true);
  await app.flush("pagehide");
  expect(app.heldSends.peek()).toMatchObject([{ convId: id, text: "reply now" }]);
  expect([...bridge.storage.keys()].some(k => k.startsWith("chat/heldSends/"))).toBe(true);
  // A current summary and his saved view both take precedence.
  app.setView("messages");
  expect(app.viewOf(id)).toBe("messages");
  app.setView("chat");
  app.sidebar.upsert(summary(id, { ownerChat: false }));
  expect(app.viewOf(id)).toBe("messages");
});

test("an unreadable error cannot swallow a sent message in the same bridge batch", async () => {
  const { app, daemon, bridge } = await setup();
  const chat = summary("a", { ownerChat: true });
  daemon.on("load_conversation", (cmd, d) => d.reply(cmd, loaded("a", [
    { type: "system", text: "The build is ready", metadata: { kind: "sent_message" } },
  ])));
  // The sent message has already superseded the error in the history page.
  daemon.push(
    { type: "conversation_updated", summary: chat, ownerTurnFinished: true, ownerTurnFailed: true },
    { type: "conversation_updated", summary: chat, ownerMessage: true },
  );
  await until(() => daemon.types().includes("load_conversation"));
  await app.client.probe();
  await app.client.probe();
  expect(calls(bridge, "notifications.post")).toMatchObject([{ body: "The build is ready" }]);
});

for (const outcome of ["accepted", "rejected", "opened"] as const) {
  test(`a second message while iOS is deciding the first banner (${outcome})`, async () => {
    const { app, daemon, bridge } = await setup();
    const chat = summary("a", { ownerChat: true });
    let finish!: () => void;
    bridge.handlers["notifications.post"] = () => new Promise<void>((resolve, reject) => {
      finish = () => outcome === "accepted" ? resolve() : reject("unavailable");
    });
    let text = "First";
    daemon.on("load_conversation", (cmd, d) => d.reply(cmd, loaded("a", [
      { type: "system", text, metadata: { kind: "sent_message" } },
    ])));
    daemon.push({ type: "conversation_updated", summary: chat, ownerMessage: true });
    await until(() => !!finish);
    text = "Second";
    daemon.push({ type: "conversation_updated", summary: chat, ownerMessage: true });
    await app.client.probe();
    if (outcome === "opened") {
      app.openConversation("a");
      app.setPage("sidebar");
    }
    delete bridge.handlers["notifications.post"];
    finish();
    await app.client.probe();
    await app.client.probe();
    const bodies = calls(bridge, "notifications.post").map(p => p.body);
    expect(bodies).toEqual(outcome === "rejected" ? ["First", "Second"] : ["First"]);
  });
}
