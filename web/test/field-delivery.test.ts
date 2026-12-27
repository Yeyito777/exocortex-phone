import { afterEach, expect, test } from "bun:test";
import { FakeBridge } from "../src/bridge/fake";
import { App } from "../src/state/app";
import { SEND_USER_MESSAGE_TOOL, type Event } from "../src/daemon/types";
import { FakeDaemon, summary } from "./fake-daemon";
import { until } from "./helpers";

let running: App | undefined;
afterEach(() => { running?.dispose(); running = undefined; });

async function phone(launch: "active" | "inactive" | "background" = "active", transition?: "background" | "active", identify = false, saved?: ReadonlyMap<string, string>) {
  const bridge = new FakeBridge({ hello: { appState: launch } });
  if (saved) for (const [key, value] of saved) bridge.storage.set(key, value);
  await bridge.start();
  const daemon = new FakeDaemon(bridge);
  daemon.on("ping", (cmd, d) => {
    d.reply(cmd, { type: "pong", ...(identify ? { directSendIds: true } : {}) });
    d.push(
      { type: "conversations_list", conversations: [summary("c1", { ownerChat: true }), summary("c2", { ownerChat: true })], folders: [] },
      { type: "queue_updated", messages: [] },
    );
  });
  daemon.on("load_conversation", (cmd, d) => d.reply(cmd, {
    type: "conversation_loaded", convId: (cmd as { convId: string }).convId, provider: "anthropic", model: "m", effort: "low", fastMode: false, toolOutputsIncluded: false,
    entries: [], historyStartIndex: 0, historyTotalEntries: 0, hasOlderHistory: false, contextTokens: 0,
  } as Event));
  const app = running = new App(bridge);
  const loading = app.hydrate();
  if (transition) bridge.emit({ type: "app.state", state: transition });
  await loading;
  app.settings.update({ notifyOnComplete: true });
  app.start();
  await until(() => app.client.status.value === "ready" && app.sidebar.conversations.value.has("c1"));
  daemon.push({ type: "tools_available", providers: [], tools: [{ name: SEND_USER_MESSAGE_TOOL }] } as unknown as Event);
  return { app, daemon, bridge };
}

for (const [initial, event] of [["background"], ["inactive"], ["active", "background"], ["background", "active"]] as const) {
  test(`first presence reflects ${initial} at launch and ${event ?? "no change"} during hydration`, async () => {
    const { app, daemon, bridge } = await phone(initial, event);
    await until(() => daemon.types().includes("client_presence"));
    expect(daemon.received.find(c => c.type === "client_presence")).toMatchObject({ focused: (event ?? initial) === "active" });
    expect(app.appState.peek()).toBe(event ?? initial);
    bridge.emit({ type: "app.state", state: "active" });
    await until(() => app.appState.peek() === "active");
  });
}

for (const initial of ["active", "background"] as const) {
  test(`wake after hours checks the channel even when the background interval began at ${initial} launch`, async () => {
    const { app, daemon, bridge } = await phone(initial, "background");
    const pings = () => daemon.received.filter(c => c.type === "ping").length;
    const before = pings();
    const clock = Date.now;
    try {
      Date.now = () => clock() + 4 * 60 * 60 * 1000;
      bridge.emit({ type: "app.state", state: "active" });
      await until(() => app.appState.peek() === "active");
      app.client.send({ type: "list_tasks" });
      await until(() => daemon.types().includes("list_tasks"));
      expect(pings()).toBe(before + 1);
    } finally {
      Date.now = clock;
    }
  });
}

const picture = { kind: "image", id: "bus", name: "bus.png", mediaType: "image/png", sizeBytes: 3, base64: "AQID" } as const;
const quote = { id: "original", author: "agent" as const, excerpt: "Where?", at: 1 };

async function loseReply(queued: boolean, view: "chat" | "messages" = "chat") {
  const { app, daemon, bridge } = await phone("active", undefined, true);
  app.openConversation("c1");
  await until(() => !!app.transcripts.peek("c1")?.current.loaded);
  app.setView(view);
  if (queued) app.sidebar.upsert(summary("c1", { ownerChat: true, streaming: true }));
  app.chatReplies.value = new Map([["c1", quote]]);
  app.attachments.set("c1", [picture]);
  app.drafts.set("c1", "bus");
  const sending = app.submit("bus", { timing: "message-end" });
  const type = queued ? "queue_message" : "send_message";
  await until(() => daemon.types().includes(type));
  const cmd = daemon.received.find(c => c.type === type)!;
  if (cmd.type !== "send_message" && cmd.type !== "queue_message") throw new Error("not sent");
  bridge.dropSSH();
  expect(await sending).toBe(false);
  expect(app.drafts.get("c1")).toBe("bus");
  expect(app.attachments.get("c1")).toEqual([picture]);
  expect(app.failedSends.peek()).toHaveLength(view === "chat" ? 1 : 0);
  const receipt = cmd.type === "queue_message" ? { queueEntryId: cmd.queueId } : { directSendId: cmd.directSendId };
  const at = cmd.type === "send_message" ? cmd.startedAt : 500;
  const entry = { type: "user" as const, text: "bus", images: cmd.images,
    metadata: { model: "m", tokens: 0, startedAt: at, endedAt: at, ...receipt } };
  return { app, daemon, bridge, cmd, entry };
}

for (const queued of [false, true]) {
  test(`a saved ${queued ? "follow-up" : "prompt"} supersedes a lost reply without a second send`, async () => {
    const { app, daemon, bridge, entry, cmd } = await loseReply(queued);
    daemon.on("load_conversation", (req, d) => d.reply(req, {
      type: "conversation_loaded", convId: "c1", entries: [entry], historyTotalEntries: 1, hasOlderHistory: false,
      provider: "anthropic", model: "m", effort: "low", fastMode: false, toolOutputsIncluded: false, contextTokens: 0,
    } as Event));
    bridge.setSSH({ state: "connected" });
    await until(() => app.client.status.peek() === "ready" && !!app.transcripts.peek("c1")?.current.messages.some(m => m.kind === "user"));
    expect(app.failedSends.peek()).toEqual([]);
    expect(app.drafts.get("c1")).toBe("");
    expect(app.attachments.get("c1")).toEqual([]);
    expect(app.chatReplies.peek().get("c1")).toBeUndefined();
    expect(daemon.types().filter(type => type === cmd.type)).toHaveLength(1);
    expect(app.transcripts.peek("c1")?.current.messages.filter(m => m.kind === "user")).toHaveLength(1);
    await app.flush();
    expect(JSON.parse(bridge.storage.get("chat/failedSends")!)).toEqual([]);
  });
}

for (const queued of [false, true]) {
  test(`Messages view: a confirmed ${queued ? "follow-up" : "prompt"} retires the restored draft without resending`, async () => {
    const { app, entry, daemon, cmd } = await loseReply(queued, "messages");
    expect(app.composer.error("c1")).toContain(queued ? "Not queued" : "Not sent");
    const next = { ...picture, id: "new" };
    app.attachments.add("c1", [next]);
    const receipt = { type: "history_updated", convId: "c1", entries: [entry], historyTotalEntries: 1 } as Event;
    app.handleEvent({ ...receipt, convId: "c2" } as Event);
    expect(app.drafts.get("c1")).toBe("bus");
    app.handleEvent(receipt);
    expect(app.drafts.get("c1")).toBe("");
    expect(app.attachments.get("c1")).toEqual([next]);
    expect(app.chatReplies.peek().get("c1")).toBeUndefined();
    expect(app.composer.error("c1")).toBeNull();
    expect(daemon.types().filter(type => type === cmd.type)).toHaveLength(1);
  });
}

test("Messages view: a late receipt cannot discard a draft merged with a newer caption", async () => {
  const { app, bridge, daemon } = await phone("active", undefined, true);
  app.openConversation("c1");
  await until(() => !!app.transcripts.peek("c1")?.current.loaded);
  app.setView("messages");
  app.attachments.set("c1", [picture]);
  const sending = app.submit("bus");
  await until(() => daemon.types().includes("send_message"));
  const cmd = daemon.received.find(c => c.type === "send_message")!;
  if (cmd.type !== "send_message" || !cmd.directSendId) throw new Error("no direct send");
  app.drafts.set("c1", "later");
  bridge.dropSSH();
  expect(await sending).toBe(false);
  app.handleEvent({ type: "user_message", convId: "c1", text: "bus", directSendId: cmd.directSendId, startedAt: cmd.startedAt });
  expect(app.drafts.get("c1")).toBe("bus\nlater");
  expect(app.attachments.get("c1")).toEqual([picture]);
});

test("Messages view: late confirmation leaves a retyped draft and its new reply alone", async () => {
  const { app, cmd } = await loseReply(false, "messages");
  if (cmd.type !== "send_message") throw new Error("no direct send");
  app.drafts.set("c1", "new");
  app.drafts.set("c1", "bus");
  app.chatReplies.value = new Map([["c1", { ...quote, id: "new" }]]);
  app.handleEvent({ type: "user_message", convId: "c1", text: "bus", directSendId: cmd.directSendId, startedAt: cmd.startedAt });
  expect(app.drafts.get("c1")).toBe("bus");
  expect(app.attachments.get("c1")).toEqual([picture]);
  expect(app.chatReplies.peek().get("c1")?.id).toBe("new");
});

for (const outcome of ["ack", "snapshot", "refusal", "new quote", "cancel", "typed", "photo"] as const) {
  test(`/queue saves the selected reply with the entry (${outcome})`, async () => {
    const { app, daemon } = await phone();
    app.openConversation("c1");
    await until(() => !!app.transcripts.peek("c1")?.current.loaded);
    const other = { ...quote, id: "another" };
    app.chatReplies.value = new Map([["c1", quote], ["c2", other]]);
    const text = "bus /queue 5m";
    app.drafts.set("c1", text);
    const saving = app.submit(text);
    await until(() => daemon.types().includes("queue_message"));
    const cmd = daemon.received.find(c => c.type === "queue_message")!;
    if (!cmd.queueId) throw Error("No queue id");
    const row = app.queueOps.entry(cmd.queueId)!;
    expect(app.chatReplies.peek().get("c1")).toBe(quote);
    const preview = app.queueOps.replyFor(row);
    if (outcome === "new quote") app.chatReplies.value = new Map([["c1", other], ["c2", other]]);
    if (outcome === "cancel") app.clearReply("c1");
    if (outcome === "typed") app.drafts.set("c1", "newer");
    if (outcome === "photo") app.attachments.add("c1", [picture]);
    if (outcome === "snapshot") daemon.push({ type: "queue_updated", messages: [{ ...row }] });
    else if (outcome === "refusal") daemon.reply(cmd, { type: "error", message: "Full." });
    else daemon.reply(cmd, { type: "ack" });
    expect(await saving).toBe(outcome !== "refusal");
    expect(cmd).toMatchObject({ source: "global-idle", text: "bus", replyTo: quote.id });
    expect(row.replyTo).toBe(quote.id);
    expect(preview).toEqual(quote);
    expect(app.chatReplies.peek().get("c1")).toBe(outcome === "new quote" ? other
      : outcome === "refusal" || outcome === "typed" || outcome === "photo" ? quote : undefined);
    expect(app.chatReplies.peek().get("c2")).toBe(other);
    if (outcome === "refusal") {
      expect(app.drafts.get("c1")).toBe(text);
      expect(app.queuedReplies.has(cmd.queueId)).toBe(false);
    } else expect(app.queueOps.replyFor(app.queueOps.entry(cmd.queueId)!)).toEqual(quote);
  });
}

test("bare /queue, deferred commands and new chats leave an existing reply alone", async () => {
  const { app, daemon } = await phone();
  daemon.on("queue_message", (cmd, d) => d.reply(cmd, { type: "ack" }));
  app.openConversation("c1");
  await until(() => !!app.transcripts.peek("c1")?.current.loaded);
  app.chatReplies.value = new Map([["c1", quote]]);
  expect(await app.submit("/queue")).toBe(true);
  expect(await app.submit("/replay /queue 5m")).toBe(true);
  expect(await app.submit("/compact /queue 5m")).toBe(true);
  app.openConversation(null);
  expect(await app.submit("first /queue 5m")).toBe(true);
  const commands = daemon.received.filter(c => c.type === "queue_message");
  expect(commands.map(c => c.command?.name ?? c.target)).toEqual(["/replay", "/compact", "new-conversation"]);
  expect(commands.some(c => c.replyTo)).toBe(false);
  expect(app.chatReplies.peek().get("c1")).toBe(quote);
});

for (const newChat of [false, true]) {
  test(`/queue: the live idle queue settles a lost reply from ${newChat ? "a new chat" : "an existing chat"}`, async () => {
    const { app, daemon, bridge } = await phone();
    app.openConversation(newChat ? null : "c1");
    const draft = app.currentDraftId();
    const text = "bus /queue 5m";
    app.drafts.set(draft, text);
    app.chatReplies.value = new Map([["c1", quote]]);
    app.attachments.set(draft, [picture]);
    const sending = app.submit(text);
    await until(() => daemon.types().includes("queue_message"));
    const cmd = daemon.received.find(c => c.type === "queue_message")!;
    if (cmd.type !== "queue_message" || !cmd.queueId) throw new Error("no queue id");
    bridge.dropSSH();
    expect(await sending).toBe(false);
    expect(app.drafts.get(draft)).toBe(text);
    expect(app.attachments.get(draft)).toEqual([picture]);
    expect(app.chatReplies.peek().get("c1")).toBe(quote);
    const item = { id: cmd.queueId, convId: cmd.convId, createdAt: 1, text: "bus", source: "global-idle" as const, timing: "message-end" as const };
    app.handleEvent({ type: "queue_updated", messages: [{ ...item, id: "other" }] });
    expect(app.drafts.get(draft)).toBe(text);
    app.handleEvent({ type: "queue_updated", messages: [item] });
    expect(app.drafts.get(draft)).toBe("");
    expect(app.attachments.get(draft)).toEqual([]);
    expect(app.chatReplies.peek().get("c1")).toBe(newChat ? quote : undefined);
    expect(app.composer.error(draft)).toBeNull();
    expect(daemon.types().filter(t => t === "queue_message")).toHaveLength(1);
  });
}

test("/queue: an acknowledgment after reconnect keeps the next photo's reply", async () => {
  const { app, daemon, bridge } = await phone();
  app.openConversation("c1");
  await until(() => !!app.transcripts.peek("c1")?.current.loaded);
  app.chatReplies.value = new Map([["c1", quote]]);
  const saving = app.submit("bus /queue 5m");
  await until(() => daemon.types().includes("queue_message"));
  const cmd = daemon.received.find(c => c.type === "queue_message")!;
  const entry = app.queueOps.entry(cmd.queueId!)!;
  bridge.dropSSH();
  expect(await saving).toBe(false);
  app.attachments.add("c1", [picture]);
  app.handleEvent({ type: "queue_updated", messages: [entry] });
  expect(app.attachments.get("c1")).toEqual([picture]);
  expect(app.drafts.get("c1")).toBe("");
  expect(app.chatReplies.peek().get("c1")).toBe(quote);
  expect(app.queueOps.replyFor(entry)).toEqual(quote);
});

test("/queue: delivery before the acknowledgement survives a dropped link", async () => {
  const { app, daemon, bridge } = await phone();
  app.openConversation("c1");
  await until(() => !!app.transcripts.peek("c1")?.current.loaded);
  const sending = app.submit("bus /queue");
  await until(() => daemon.types().includes("queue_message"));
  const cmd = daemon.received.find(c => c.type === "queue_message")!;
  if (cmd.type !== "queue_message" || !cmd.queueId) throw new Error("no queue id");
  daemon.push({ type: "user_message", convId: "c1", text: "bus", queueId: cmd.queueId, startedAt: 50 });
  await until(() => !!app.transcripts.peek("c1")?.current.messages.some(m => m.kind === "user"));
  bridge.dropSSH();
  expect(await sending).toBe(true);
  expect(app.drafts.get("c1")).toBe("");
  expect(app.composer.error("c1")).toBeNull();
});

test("a confirmed follow-up still waiting on reconnect keeps the new draft and its photo", async () => {
  const { app, cmd } = await loseReply(true);
  if (cmd.type !== "queue_message") throw new Error("no follow-up");
  app.drafts.set("c1", "new caption");
  const fresh = { ...picture, id: "new" };
  app.attachments.set("c1", [fresh]);
  app.chatReplies.value = new Map([["c1", { ...quote, id: "new" }]]);
  const item = { id: cmd.queueId!, convId: "c1", createdAt: 1, text: "bus", source: "daemon" as const, timing: "message-end" as const };
  app.handleEvent({ type: "queue_updated", messages: [{ ...item, convId: "c2" }] });
  expect(app.failedSends.peek()).toHaveLength(1);
  app.handleEvent({ type: "queue_updated", messages: [item] });
  expect(app.failedSends.peek()).toEqual([]);
  expect(app.drafts.get("c1")).toBe("new caption");
  expect(app.attachments.get("c1")).toEqual([fresh]);
  expect(app.chatReplies.peek().get("c1")?.id).toBe("new");
});

test("the exact receipt clears a warning, without clearing a retyped identical draft", async () => {
  const { app, cmd } = await loseReply(false);
  if (cmd.type !== "send_message") throw new Error("no direct send");
  expect(cmd.acceptAck).toBe(true);
  expect(cmd.directSendId).toBeTruthy();
  app.drafts.set("c1", "another message");
  app.drafts.set("c1", "bus");
  const event = { type: "user_message" as const, convId: "c1", text: cmd.text, startedAt: cmd.startedAt };
  app.handleEvent({ ...event, directSendId: "other" });
  app.handleEvent(event);
  expect(app.failedSends.peek()).toHaveLength(1);
  app.handleEvent({ ...event, directSendId: cmd.directSendId! });
  expect(app.failedSends.peek()).toEqual([]);
  expect(app.drafts.get("c1")).toBe("bus");
  expect(app.attachments.get("c1")).toEqual([picture]);
});

test("a restored caption takes its own files only, even when another photo was picked offline", async () => {
  const { app, cmd } = await loseReply(false);
  if (cmd.type !== "send_message" || !cmd.directSendId) throw new Error("no direct receipt");
  const second = { ...picture, id: "second" };
  app.attachments.add("c1", [second]);
  app.handleEvent({ type: "user_message", convId: "c1", text: "bus", directSendId: cmd.directSendId, startedAt: cmd.startedAt });
  expect(app.drafts.get("c1")).toBe("");
  expect(app.attachments.get("c1")).toEqual([second]);
});

test("an unconfirmed send with no matching history keeps the recoverable caption and photo", async () => {
  const { app, bridge, daemon } = await loseReply(false);
  bridge.setSSH({ state: "connected" });
  await until(() => app.client.status.peek() === "ready" && daemon.types().filter(t => t === "load_conversation").length >= 2);
  expect(app.failedSends.peek()).toMatchObject([{ unconfirmed: "direct", text: "bus" }]);
  expect(app.attachments.get("c1")).toEqual([picture]);
  expect(app.drafts.get("c1")).toBe("bus");
  expect(daemon.types().filter(type => type === "send_message")).toHaveLength(1);
});

test("a tagged send is confirmed by its own echo even after identical peer text and an open refresh", async () => {
  const { app, daemon } = await phone("active", undefined, true);
  const send = app.sendMessage("c1", "same", undefined, { fromChat: true });
  await until(() => daemon.types().includes("send_message"));
  const cmd = daemon.received.find(c => c.type === "send_message")!;
  if (cmd.type !== "send_message" || !cmd.directSendId) throw new Error("no direct receipt");
  const at = cmd.startedAt;
  const metadata = { startedAt: at, endedAt: at, model: "m", tokens: 0 };
  const entry = (directSendId: string) => ({ type: "user" as const, text: "same", metadata: { ...metadata, directSendId } });
  const page = (ids: string[]) => ({ type: "history_updated", convId: "c1", entries: ids.map(entry), historyTotalEntries: ids.length } as Event);
  app.handleEvent(page(["peer"]));
  const current = () => app.transcripts.get("c1").current.messages;
  expect(current()).toHaveLength(2);
  app.handleEvent(page(["peer", cmd.directSendId]));
  expect(current()).toHaveLength(2);
  daemon.push({ type: "user_message", convId: "c1", text: "same", startedAt: at, directSendId: cmd.directSendId });
  expect(await send).toBe(true);
  expect(current()).toHaveLength(2);
});

test("a peer turn on the same clock cannot accept a legacy message still behind an upload", async () => {
  const { app, daemon, bridge } = await phone();
  let release!: () => void;
  bridge.handlers["channel.write"] = ({ data }) => {
    if (data.includes("list_tasks")) return new Promise<void>(resolve => { release = resolve; });
  };
  app.client.send({ type: "list_tasks" });
  await until(() => !!release);
  daemon.on("send_message", (cmd, d) => d.reply(cmd, { type: "error", message: "busy" }));
  const sending = app.sendMessage("c1", "mine", undefined, { fromChat: true });
  const startedAt = app.transcripts.get("c1").current.pending!.metadata.startedAt;
  daemon.push({ type: "streaming_started", convId: "c1", startedAt, streamTurnId: "peer", model: "m", provider: "anthropic" },
    { type: "conversation_updated", summary: summary("c2", { title: "barrier" }) });
  await until(() => app.sidebar.conversations.peek().get("c2")?.title === "barrier");
  release();
  expect(await sending).toBe(false);
  expect(daemon.types().filter(t => t === "send_message")).toHaveLength(1);
  expect(app.failedSends.peek()).toMatchObject([{ text: "mine", reason: "busy" }]);
});

for (const where of ["menu", "upload"]) {
  for (const changed of [true, false]) {
    test(`a summary-only Stop held by the ${where} stays with the ${changed ? "finished" : "renamed"} turn`, async () => {
      const { app, daemon, bridge } = await phone();
      // The sidebar can know the chat is busy before the first stream
      // snapshot. No clock or logical id is available to send yet.
      const initial = summary("c1", { title: "Busy", streaming: true });
      app.handleEvent({ type: "conversation_updated", summary: initial });
      expect(app.isStreaming("c1")).toBe(true);
      expect(app.transcripts.peek("c1")?.current.pending).toBeFalsy();
      let release!: () => void;
      bridge.handlers["channel.write"] = ({ data }) => {
        if (data.includes("list_tasks")) return new Promise<void>(resolve => { release = resolve; });
      };
      daemon.on("abort", (cmd, d) => d.reply(cmd, { type: "ack" }));
      app.client.send({ type: "list_tasks" });
      await until(() => !!release);
      const action = app.turns.stopFromMenu("c1");
      const stopping = where === "upload" ? app.abort("c1") : null;
      // No message_complete when unsubscribed. A stop and restart
      // can be coalesced into a single sidebar paint.
      daemon.push(
        { type: "conversation_updated", summary: { ...initial, streaming: !changed } },
        { type: "conversation_updated", summary: { ...initial, title: "New" } },
      );
      await until(() => app.sidebar.conversations.peek().get("c1")?.title === "New");
      release();
      await (stopping ?? action());
      expect(await app.client.probe()).toBe(true);
      expect(daemon.types().filter(t => t === "abort")).toHaveLength(changed ? 0 : 1);
    });
  }
}

for (const change of ["patched idle", "removed", "moved", "restored", "unwound", "unrelated", "still busy"]) {
  test(`a summary-only Stop observes sidebar changes (${change})`, async () => {
    const { app, daemon } = await phone();
    const busy = summary("c1", { streaming: true });
    const idle = summary("c1");
    app.handleEvent({ type: "conversation_updated", summary: busy });
    const stop = app.turns.stopFromMenu("c1");
    const update: Event = change === "removed" ? { type: "sidebar_state_patched", removedConversationIds: ["c1"] }
      : change === "moved" ? { type: "conversation_moved", conversations: [summary("c2")] }
      : change === "restored" ? { type: "conversation_restored", summary: idle }
      : change === "unwound" ? { type: "conversation_unwound", convId: "c1", status: "applied", operationId: "op",
        userMessageIndex: 0, historyTotalEntries: 0, contextTokens: 0, summary: idle }
      : { type: "sidebar_state_patched", conversations: [change === "unrelated" ? summary("c2") : change === "still busy" ? busy : idle] };
    daemon.on("abort", (cmd, d) => d.reply(cmd, { type: "ack" }));
    daemon.push(update, { type: "sidebar_state_patched", conversations: [{ ...busy, title: "Later" }] });
    await until(() => app.sidebar.conversations.peek().get("c1")?.title === "Later");
    await stop();
    const same = change === "unrelated" || change === "still busy";
    expect(daemon.types().filter(t => t === "abort")).toHaveLength(same ? 1 : 0);
    if (!same) {
      await app.turns.stopFromMenu("c1")();
      expect(daemon.types().filter(t => t === "abort")).toHaveLength(1);
    }
  });
}

test("only a patched idle or removed chat ends a detached working row", async () => {
  const { app } = await phone();
  const old = app.transcripts.get("c1");
  const other = app.transcripts.get("c2");
  for (const store of [old, other]) {
    store.dispatch({ type: "streaming_started", convId: store.convId, startedAt: 42, model: "m", provider: "anthropic" });
  }
  app.handleEvent({ type: "sidebar_state_patched", conversations: [summary("c1")] });
  expect(app.isStreaming("c1")).toBe(false);
  expect(app.isStreaming("c2")).toBe(true);
  app.handleEvent({ type: "sidebar_state_patched", removedConversationIds: ["c2"] });
  expect(app.isStreaming("c2")).toBe(false);
});

test("a legacy Stop menu cannot target a later turn reusing the previous clock", async () => {
  const { app, daemon } = await phone();
  app.openConversation("c1");
  await until(() => !!app.transcripts.peek("c1")?.current.loaded);
  const turn = { type: "streaming_started", convId: "c1", startedAt: 21, model: "m", provider: "anthropic" } as const;
  app.handleEvent(turn);
  const stop = app.turns.stopFromMenu("c1");
  app.handleEvent({ type: "streaming_stopped", convId: "c1" });
  app.handleEvent(turn);
  expect(app.transcripts.get("c1").current.pending?.metadata.startedAt).toBe(21);
  daemon.on("abort", (cmd, d) => d.reply(cmd, { type: "ack" }));
  await stop();
  expect(daemon.types()).not.toContain("abort");
  await app.turns.stopFromMenu("c1")();
  expect(daemon.types().filter(t => t === "abort")).toHaveLength(1);
});

test("a completed turn still retires a Stop waiting behind an upload", async () => {
  const { app, daemon, bridge } = await phone();
  app.transcripts.get("c1").dispatch({ type: "streaming_started", convId: "c1", startedAt: 21, streamTurnId: "old", model: "m", provider: "anthropic" });
  let release!: () => void;
  bridge.handlers["channel.write"] = ({ data }) => {
    if (data.includes("list_tasks")) return new Promise<void>(resolve => { release = resolve; });
  };
  app.client.send({ type: "list_tasks" });
  await until(() => !!release);
  daemon.on("abort", (cmd, d) => d.reply(cmd, { type: "ack" }));
  const stopping = app.abort("c1");
  daemon.push({ type: "message_complete", convId: "c1", endedAt: 24, tokens: 1, blocks: [{ type: "text", text: "done" }] },
    { type: "conversation_updated", summary: summary("c2", { title: "barrier" }) });
  await until(() => app.sidebar.conversations.peek().get("c2")?.title === "barrier");
  release();
  await stopping;
  expect(await app.client.probe()).toBe(true);
  expect(daemon.types()).not.toContain("abort");
});

for (const lane of ["direct", "inline", "global", "new-chat"] as const) {
  test(`the ${lane} delivery ID belongs to this channel's bootstrap, never its probes or the next channel`, async () => {
    const { app, daemon, bridge } = await phone("active", undefined, true);
    const type = lane === "direct" ? "send_message" : "queue_message";
    daemon.on(type, (cmd, d) => d.reply(cmd, { type: "ack" }));
    for (const [i, epoch] of ["one", "two", undefined].entries()) {
      bridge.dropSSH();
      daemon.on("ping", (cmd, d) => d.reply(cmd, {
        type: "pong", directSendIds: true,
        ...(cmd.type === "ping" && !cmd.updateStatusOnly && epoch ? { deliveryEpoch: epoch } : {}),
      }));
      bridge.setSSH({ state: "connected" });
      await until(() => daemon.opens === i + 2 && app.client.status.peek() === "ready");
      expect(await app.client.probe()).toBe(true);
      const sent = lane === "direct" ? app.sendMessage("c1", "prompt")
        : lane === "inline" ? app.queueMessage("c1", "prompt", "next-turn")
        : app.queueOps.queueIdle({ convId: lane === "new-chat" ? null : "c1", text: "prompt", waitTarget: { type: "global" } });
      expect(await sent).toBe(true);
      const cmd = daemon.received.filter(c => c.type === type).at(-1)!;
      expect(cmd).toHaveProperty(lane === "direct" ? "directSendId" : "queueId");
      if (epoch) expect(cmd).toHaveProperty("deliveryEpoch", epoch);
      else expect(cmd).not.toHaveProperty("deliveryEpoch");
    }
    expect(daemon.received.filter(c => c.type === type)).toHaveLength(3);
  });
}

test("a held send mints its ID on drain but a pre-existing queue ID cannot take the new epoch", async () => {
  const { app, daemon, bridge } = await phone("active", undefined, true);
  bridge.dropSSH();
  await until(() => app.client.status.peek() === "offline");
  daemon.on("ping", (cmd, d) => d.reply(cmd, { type: "pong", directSendIds: true, deliveryEpoch: "new" }));
  daemon.on("queue_message", (cmd, d) => d.reply(cmd, { type: "ack" }));
  daemon.on("send_message", (cmd, d) => d.reply(cmd, { type: "ack" }));
  expect(await app.deliver({ convId: "c1", body: "held", origin: { fromChat: true } })).toBe(true);
  const queued = app.queueMessage("c2", "awaiting", "message-end");
  bridge.setSSH({ state: "connected" });
  expect(await queued).toBe(true);
  await until(() => daemon.types().includes("send_message"));
  expect(daemon.received.find(c => c.type === "send_message")).toHaveProperty("deliveryEpoch", "new");
  expect(daemon.received.find(c => c.type === "queue_message")).not.toHaveProperty("deliveryEpoch");
});

test("an existing queue ID cannot acquire a later epoch, even if it started on a legacy channel", async () => {
  const { app, daemon, bridge } = await phone();
  bridge.dropSSH();
  daemon.on("ping", (cmd, d) => d.reply(cmd, { type: "pong", deliveryEpoch: "later" }));
  daemon.on("queue_message", (cmd, d) => d.reply(cmd, { type: "ack" }));
  bridge.setSSH({ state: "connected" });
  await until(() => daemon.opens === 2 && app.client.status.peek() === "ready");
  for (const epoch of ["earlier", undefined]) {
    await app.client.request({
      type: "queue_message", convId: "c1", text: "prompt", timing: "message-end", queueId: epoch ?? "legacy",
      ...(epoch ? { deliveryEpoch: epoch } : {}),
    });
    const req = daemon.received.filter(c => c.type === "queue_message").at(-1)!;
    if (epoch) expect(req).toHaveProperty("deliveryEpoch", epoch);
    else expect(req).not.toHaveProperty("deliveryEpoch");
  }
});

test("the next legacy channel does not inherit support for direct identifiers", async () => {
  const { app, daemon, bridge } = await phone("active", undefined, true);
  bridge.dropSSH();
  daemon.on("ping", (cmd, d) => d.reply(cmd, { type: "pong" }));
  bridge.setSSH({ state: "connected" });
  await until(() => daemon.opens > 1 && app.client.status.peek() === "ready");
  daemon.on("send_message", (cmd, d) => {
    if (cmd.type === "send_message") d.push({ type: "user_message", convId: "c1", text: cmd.text, startedAt: cmd.startedAt });
  });
  expect(await app.sendMessage("c1", "legacy")).toBe(true);
  const cmd = daemon.received.find(c => c.type === "send_message");
  expect(cmd).not.toHaveProperty("directSendId");
  expect(cmd).not.toHaveProperty("acceptAck");
});

for (const view of ["chat", "messages"] as const) for (const early of [true, false]) {
  test(`${view}: after app reload a receipt arriving ${early ? "before" : "after"} draft storage clears only the automatic restore`, async () => {
    const { app, bridge, entry } = await loseReply(false, view);
    await app.flush();
    app.dispose();
    const cold = new FakeBridge();
    for (const [key, value] of bridge.storage) cold.storage.set(key, value);
    await cold.start();
    const next = running = new App(cold);
    await next.hydrate();
    const receipt = { type: "history_updated", convId: "c1", entries: [entry], historyTotalEntries: 1 } as Event;
    if (early) next.handleEvent(receipt);
    await next.loadDraftStorage();
    if (!early) {
      expect(next.drafts.get("c1")).toBe("bus");
      expect(next.attachments.get("c1")).toHaveLength(1);
      next.handleEvent(receipt);
    }
    expect(next.failedSends.peek()).toEqual([]);
    expect(next.drafts.get("c1")).toBe("");
    expect(next.attachments.get("c1")).toEqual([]);
  });
}

const photoPrefix = "chat/failedImages/";
const newer = { ...picture, id: "next", base64: "BAUG" };

async function failPhoto(queued: boolean, refused: boolean) {
  const { app, daemon, bridge } = await phone("active", undefined, true);
  app.openConversation("c1");
  await until(() => !!app.transcripts.peek("c1")?.current.loaded);
  app.setView("chat");
  if (queued) app.sidebar.upsert(summary("c1", { ownerChat: true, streaming: true }));
  app.attachments.set("c1", [picture]);
  const sending = app.submit("first caption");
  const type = queued ? "queue_message" : "send_message";
  await until(() => daemon.types().includes(type));
  const cmd = daemon.received.find(c => c.type === type)!;
  if (cmd.type !== "send_message" && cmd.type !== "queue_message") throw new Error("not sent");
  app.drafts.set("c1", "new caption");
  app.attachments.set("c1", [newer]);
  if (refused) daemon.reply(cmd, { type: "error", message: "refused" });
  else bridge.dropSSH();
  expect(await sending).toBe(false);
  expect(app.drafts.get("c1")).toBe("new caption");
  expect(app.attachments.get("c1")).toEqual([newer]);
  expect(app.failedSends.peek()[0]?.images).toEqual(cmd.images);
  await app.flush();
  const receipt = { type: "user_message", convId: "c1", text: cmd.text,
    ...(cmd.type === "send_message" ? { directSendId: cmd.directSendId, startedAt: cmd.startedAt } : { queueId: cmd.queueId, startedAt: 500 }) } as Event;
  app.dispose();
  return { saved: bridge.storage, receipt, images: cmd.images };
}

for (const queued of [false, true]) for (const refused of [false, true]) {
  test(`a ${refused ? "refused" : "disconnected"} Chat ${queued ? "follow-up" : "prompt"} keeps its photos across launch without changing a newer draft`, async () => {
    const { saved, receipt, images } = await failPhoto(queued, refused);
    expect(saved.get("chat/failedSends")).not.toContain(picture.base64);
    const { app, daemon, bridge } = await phone("active", undefined, true, saved);
    await until(() => app.draftStorageState !== "loading");
    expect(app.failedSends.peek()[0]?.images).toEqual(images);
    const photos = () => [...bridge.storage.keys()].filter(k => k.startsWith(photoPrefix));
    expect(photos()).toHaveLength(1);
    expect(daemon.types().filter(t => t === "send_message" || t === "queue_message")).toEqual([]);
    daemon.on("send_message", (cmd, d) => d.reply(cmd, { type: "ack" }));
    expect(await app.sendMessage("c2", "elsewhere", undefined, { fromChat: true })).toBe(true);
    await app.flush();
    expect(photos()).toHaveLength(1);
    if (refused) expect(await app.sendMessage("c1", "new send", undefined, { fromChat: true })).toBe(true);
    else app.handleEvent(receipt);
    await app.flush();
    expect(photos()).toEqual([]);
    expect(app.failedSends.peek()).toEqual([]);
    expect(app.drafts.get("c1")).toBe("new caption");
    expect(app.attachments.get("c1")).toEqual([newer]);
  });
}

test("a locked photo can be retried without reloading the editor or duplicating the bubble", async () => {
  const { saved, images } = await failPhoto(false, true);
  const cold = new FakeBridge();
  for (const [key, value] of saved) cold.storage.set(key, value);
  const key = [...saved.keys()].find(k => k.startsWith(photoPrefix))!;
  expect(key).toBeDefined();
  await cold.start();
  const app = running = new App(cold);
  await app.hydrate();
  expect(cold.calls.some(c => JSON.stringify(c.params)?.includes(key))).toBe(false);
  cold.handlers["storage.get"] = p => { if (p.key === key) return null; };
  await app.loadDraftStorage();
  expect(app.draftStorageState).toBe("failed");
  expect(app.failedSends.peek()[0]?.images).toBeUndefined();
  app.drafts.set("c1", "even newer");
  // An unrelated record must not put a photo in the wrong chat.
  cold.handlers["storage.get"] = p => { if (p.key === key) return JSON.stringify({ ...JSON.parse(saved.get(key)!), convId: "c2" }); };
  await app.loadDraftStorage();
  expect(app.draftStorageState).toBe("failed");
  expect(app.failedSends.peek()[0]?.images).toBeUndefined();
  delete cold.handlers["storage.get"];
  await app.loadDraftStorage();
  expect(app.draftStorageState).toBe("ok");
  expect(app.failedSends.peek()).toMatchObject([{ text: "first caption", images }]);
  expect(app.drafts.get("c1")).toBe("even newer");
  expect(app.attachments.get("c1")).toEqual([newer]);
});

test("a receipt while a photo is loading retires the photo and cannot bring its bubble back", async () => {
  const { saved, receipt } = await failPhoto(true, false);
  const cold = new FakeBridge();
  for (const [key, value] of saved) cold.storage.set(key, value);
  const key = [...saved.keys()].find(k => k.startsWith(photoPrefix))!;
  expect(key).toBeDefined();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  cold.handlers["storage.get"] = async p => {
    if (p.key === key) { await gate; return saved.get(key); }
  };
  await cold.start();
  const app = running = new App(cold);
  await app.hydrate();
  const loading = app.loadDraftStorage();
  await until(() => cold.calls.some(c => c.method === "storage.get" && (c.params as { key: string }).key === key));
  app.handleEvent(receipt);
  release();
  await loading;
  await app.flush();
  expect(app.failedSends.peek()).toEqual([]);
  expect(cold.storage.has(key)).toBe(false);
  expect(app.draftStorageState).toBe("ok");
  expect(app.drafts.get("c1")).toBe("new caption");
  expect(app.attachments.get("c1")).toEqual([newer]);
});

for (const next of ["reply", "voice"] as const) {
  test(`a late refusal cannot attach the first caption and photo to a new ${next}`, async () => {
    const { app, daemon } = await phone("active", undefined, true);
    app.openConversation("c1");
    await until(() => app.transcripts.peek("c1")?.current.loaded === true);
    app.setView("chat");
    app.attachments.set("c1", [picture]);
    const sending = app.submit("first");
    await until(() => daemon.types().includes("send_message"));
    if (next === "reply") app.chatReplies.value = new Map([["c1", quote]]);
    else await app.voice.start("c1");
    daemon.reply(daemon.received.find(c => c.type === "send_message")!, { type: "error", message: "refused" });
    expect(await sending).toBe(false);
    if (next === "voice") {
      daemon.on("transcribe_audio", (cmd, d) => d.reply(cmd, { type: "transcription_result", text: "second" }));
      await app.voice.finish("c1");
    }
    expect(app.drafts.get("c1")).toBe(next === "voice" ? "second" : "");
    expect(app.attachments.get("c1")).toEqual([]);
    expect(app.chatReplies.peek().get("c1")).toEqual(next === "reply" ? quote : undefined);
    expect(app.failedSends.peek()).toMatchObject([{ text: "first", restored: false, images: [{ base64: picture.base64 }] }]);
  });
}

test("a completed history receipt for an open send retires its optimistic Working row", async () => {
  const { app, daemon } = await phone("active", undefined, true);
  app.openConversation("c1");
  await until(() => app.transcripts.peek("c1")?.current.loaded === true);
  const sending = app.submit("check");
  await until(() => daemon.types().includes("send_message"));
  const cmd = daemon.received.find(c => c.type === "send_message")!;
  app.openConversation("c2");
  await until(() => app.transcripts.peek("c2")?.current.loaded === true);
  // No direct acknowledgement or terminal events reached us. Opening it
  // again returns the canonical prompt and the already completed reply.
  const meta = { model: "m", startedAt: cmd.startedAt, endedAt: cmd.startedAt, tokens: 0 };
  daemon.on("load_conversation", (c, d) => d.reply(c, {
    type: "conversation_loaded", convId: "c1", provider: "anthropic", model: "m", effort: "low", fastMode: false,
    toolOutputsIncluded: false, contextTokens: 0, historyTotalEntries: 2, hasOlderHistory: false, entries: [
      { type: "user", text: "check", metadata: { ...meta, directSendId: cmd.directSendId } },
      { type: "ai", blocks: [{ type: "text", text: "done" }], metadata: { ...meta, endedAt: cmd.startedAt + 50 } },
    ],
  }));
  app.openConversation("c1");
  expect(await sending).toBe(true);
  const store = app.transcripts.peek("c1")!;
  expect(store.current.messages.map(m => m.kind)).toEqual(["user", "assistant"]);
  expect(store.current.pending).toBeNull();
  expect(app.isStreaming("c1")).toBe(false);
});

async function loseCreation(followUp = "") {
  const { app, bridge, daemon } = await phone("active", undefined, true);
  app.openConversation(null);
  const root = app.currentDraftId();
  app.drafts.set(root, "new chat");
  app.attachments.set(root, [picture]);
  const started = app.submit("new chat");
  await until(() => daemon.types().includes("new_conversation"));
  const id = app.currentDraftId();
  if (followUp) app.drafts.set(id, followUp);
  bridge.dropSSH();
  expect(await started).toBe(false);
  expect(app.drafts.get(root)).toBe(followUp ? `new chat\n${followUp}` : "new chat");
  expect(app.attachments.get(root)).toEqual([picture]);
  expect(app.composer.error(root)).toContain("Could not start");
  return { app, bridge, daemon, id, root };
}

for (const via of ["conversation_restored", "sidebar_state_patched", "conversation_moved"] as const) {
  test(`a recovered new chat settles when its first live receipt is ${via}`, async () => {
    const { app, id, root } = await loseCreation();
    const row = summary(id, { messageCount: 1 });
    app.sidebar.replaceAll([row], [], true);
    app.handleEvent({ type: "sidebar_state_patched", conversations: [summary("other")] });
    app.handleEvent({ type: "conversation_restored", summary: summary("other") });
    expect(app.drafts.get(root)).toBe("new chat");
    expect(app.attachments.get(root)).toEqual([picture]);
    app.handleEvent(via === "conversation_restored" ? { type: via, summary: row } : { type: via, conversations: [row] });
    expect(app.drafts.get(root)).toBe("");
    expect(app.attachments.get(root)).toEqual([]);
    expect(app.composer.error(root)).toBeNull();
  });
}

test("after a lost creation reply only the real chat receipt retires the restored prompt and photo", async () => {
  const { app, bridge, daemon, id, root } = await loseCreation();
  const next = { ...picture, id: "new" };
  app.attachments.set(root, [picture, next]);
  daemon.on("ping", (cmd, d) => {
    d.reply(cmd, { type: "pong" });
    d.push({ type: "conversations_list", conversations: [summary(id, { messageCount: 0 })], folders: [] });
  });
  bridge.setSSH({ state: "connected" });
  await until(() => app.sidebar.conversations.peek().has(id));
  expect(app.drafts.get(root)).toBe("new chat");
  daemon.push({ type: "conversation_updated", summary: summary(id, { messageCount: 1 }) });
  await until(() => app.sidebar.conversations.peek().get(id)?.messageCount === 1);
  expect(app.drafts.get(root)).toBe("");
  expect(app.attachments.get(root)).toEqual([next]);
  expect(app.composer.error(root)).toBeNull();
  expect(daemon.types().filter(t => t === "new_conversation")).toHaveLength(1);
});

for (const early of [true, false]) {
  test(`after relaunch, a new chat receipt ${early ? "before" : "after"} storage settles only from live data`, async () => {
    const { app, bridge, id, root } = await loseCreation();
    await app.flush();
    app.dispose();
    const cold = new FakeBridge();
    for (const [key, value] of bridge.storage) cold.storage.set(key, value);
    const conversations = [summary(id, { messageCount: 1 })];
    cold.storage.set("cache/sidebar", JSON.stringify({ v: 1, conversations, folders: [] }));
    await cold.start();
    const next = running = new App(cold);
    await next.hydrate();
    const receipt = { type: "conversations_list" as const, conversations, folders: [] };
    if (early) next.handleEvent(receipt);
    await next.loadDraftStorage();
    if (!early) {
      expect(next.drafts.get(root)).toBe("new chat");
      expect(next.attachments.get(root)).toEqual([picture]);
      next.handleEvent(receipt);
    }
    expect(next.drafts.get(root)).toBe("");
    expect(next.attachments.get(root)).toEqual([]);
  });
}

test("a definite creation error leaves the rejected prompt available even if the id already existed", async () => {
  const { app, daemon } = await phone();
  app.openConversation(null);
  const root = app.currentDraftId();
  daemon.on("new_conversation", (cmd, d) => d.reply(cmd, { type: "error", message: "id already in use" }));
  const pending = app.submit("new chat");
  const id = app.currentDraftId();
  expect(await pending).toBe(false);
  app.handleEvent({ type: "conversations_list", conversations: [summary(id)], folders: [] });
  expect(app.drafts.get(root)).toBe("new chat");
  expect(app.composer.error(root)).toContain("already in use");
});

for (const follow of ["", "second message"]) {
  test(`a late creation receipt leaves ${follow ? "provisional follow-ups" : "retyped matching text"} alone`, async () => {
    const { app, id, root } = await loseCreation(follow);
    if (!follow) {
      app.drafts.clear(root);
      app.drafts.set(root, "new chat");
    }
    app.handleEvent({ type: "conversations_list", conversations: [summary(id, { messageCount: 1 })], folders: [] });
    expect(app.drafts.get(root)).toBe(follow ? "new chat\nsecond message" : "new chat");
    expect(app.attachments.get(root)).toEqual([picture]);
  });
}

for (const photos of [false, true]) for (const saving of [true, false]) {
  test(`a storage failure while ${saving ? "saving" : "retiring"} refused ${photos ? "photos" : "text"} blocks reload until retry`, async () => {
    const { app, daemon, bridge } = await phone("active", undefined, true);
    app.openConversation("c1");
    await until(() => app.transcripts.peek("c1")?.current.loaded === true);
    app.setView("chat");
    const key = "chat/failedSends";
    if (photos) app.attachments.set("c1", [picture]);
    const blocked = (k: string) => photos ? k.startsWith(photoPrefix) : k === key;
    function block() {
      bridge.handlers["storage.set"] = bridge.handlers["storage.remove"] = p => { if (blocked(p.key)) throw new Error("full"); };
      bridge.handlers["storage.setMany"] = p => { if (Object.keys(p.entries).some(blocked)) throw new Error("full"); };
    }
    const sending = app.submit("first caption");
    await until(() => daemon.types().includes("send_message"));
    const cmd = daemon.received.find(c => c.type === "send_message")!;
    if (saving) block();
    app.drafts.set("c1", "second caption");
    bridge.dropSSH();
    expect(await sending).toBe(false);
    expect(app.failedSends.peek()[0]).toMatchObject({ text: "first caption", restored: false });
    if (!saving) {
      await app.flush();
      expect(JSON.parse(bridge.storage.get(key)!)).toHaveLength(1);
      block();
      app.handleEvent({ type: "user_message", convId: "c1", text: cmd.text, directSendId: cmd.directSendId, startedAt: cmd.startedAt } as Event);
      expect(app.failedSends.peek()).toEqual([]);
    }
    const reloaded = () => bridge.calls.some(c => c.method === "updates.rollback");
    await app.updates.rollback();
    expect(reloaded()).toBe(false);
    delete bridge.handlers["storage.set"];
    delete bridge.handlers["storage.setMany"];
    delete bridge.handlers["storage.remove"];
    await app.updates.rollback();
    expect(reloaded()).toBe(true);
    expect(JSON.parse(bridge.storage.get(key)!)).toMatchObject(saving ? [{ text: "first caption" }] : []);
    expect(JSON.parse(bridge.storage.get("drafts/c1")!).text).toBe("second caption");
    const savedPhotos = [...bridge.storage].filter(([k]) => k.startsWith(photoPrefix));
    expect(savedPhotos).toHaveLength(saving && photos ? 1 : 0);
    if (saving && photos) expect(savedPhotos[0]![1]).toContain(picture.base64);
  });
}

test("a listed but unreadable Chat refusal survives a later refusal in a different chat", async () => {
  const bridge = new FakeBridge();
  const key = "chat/failedSends";
  const older = ["c1", "c2"].map((convId, i) => ({ id: String(i), convId, at: i + 1, text: "old " + convId, reason: "refused", restored: false, photoId: convId }));
  bridge.storage.set(key, JSON.stringify(older));
  for (const row of older) bridge.storage.set(photoPrefix + row.photoId, JSON.stringify({ ...row, images: [picture] }));
  bridge.handlers["storage.getMany"] = ({ keys }) => {
    if (keys.includes(key)) return { [key]: null };
  };
  await bridge.start();
  const app = running = new App(bridge);
  await app.hydrate();
  await app.loadDraftStorage();
  app.client.request = async () => { throw Error("declined"); };
  const pending = app.sendMessage("c2", "new c2", undefined, { fromChat: true });
  app.drafts.set("c2", "newer draft");
  expect(await pending).toBe(false);
  await app.flush();
  expect(JSON.parse(bridge.storage.get(key)!)).toEqual(older);
  expect(app.draftStorageState).toBe("failed");
  await app.updates.apply();
  expect(bridge.calls.some(c => c.method === "updates.apply")).toBe(false);
  delete bridge.handlers["storage.getMany"];
  await app.loadDraftStorage();
  await app.flush();
  expect(app.failedSends.peek().map(f => f.text)).toEqual(["old c1", "new c2"]);
  expect(JSON.parse(bridge.storage.get(key)!)).toMatchObject([{ text: "old c1" }, { text: "new c2" }]);
  expect(bridge.storage.has(photoPrefix + "c2")).toBe(false);
  expect(app.failedSends.peek()[0]?.images).toMatchObject([{ base64: picture.base64 }]);
});

for (const key of ["drafts/c1", "attachments/c1", "chat/failedSends"]) {
  test(`an exact receipt after a failed read of ${key} still settles on Retry`, async () => {
    const chat = key === "chat/failedSends";
    const { app, bridge, entry } = await loseReply(!chat, chat ? "chat" : "messages");
    await app.flush();
    app.dispose();
    const cold = new FakeBridge();
    for (const [key, value] of bridge.storage) cold.storage.set(key, value);
    cold.handlers["storage.getMany"] = ({ keys }) => {
      if (keys.includes(key)) return { [key]: null };
    };
    await cold.start();
    const next = running = new App(cold);
    await next.hydrate();
    await next.loadDraftStorage();
    expect(next.draftStorageState).toBe("failed");
    next.handleEvent({ type: "history_updated", convId: "c1", entries: [entry], historyTotalEntries: 1 } as Event);
    delete cold.handlers["storage.getMany"];
    await next.loadDraftStorage();
    await next.flush();
    expect(next.draftStorageState).toBe("ok");
    expect(next.failedSends.peek()).toEqual([]);
    expect(next.drafts.get("c1")).toBe("");
    expect(next.attachments.get("c1")).toEqual([]);
    expect(cold.storage.has("drafts/c1")).toBe(false);
    expect(cold.storage.has("attachments/c1")).toBe(false);
    expect(cold.calls.some(c => c.method === "channel.write")).toBe(false);
  });
}

for (const change of ["receipt clock", "new draft"]) {
  test(`Retry after a late receipt does not clear a changed ${change}`, async () => {
    const { app, bridge, entry } = await loseReply(false, "messages");
    await app.flush();
    app.dispose();
    const cold = new FakeBridge();
    for (const [key, value] of bridge.storage) cold.storage.set(key, value);
    cold.handlers["storage.list"] = ({ prefix }) => {
      if (prefix === "attachments/") throw Error("locked");
    };
    await cold.start();
    const next = running = new App(cold);
    await next.hydrate();
    await next.loadDraftStorage();
    if (change === "receipt clock") entry.metadata.startedAt!++;
    next.handleEvent({ type: "history_updated", convId: "c1", entries: [entry], historyTotalEntries: 1 } as Event);
    if (change === "new draft") next.drafts.set("c1", "my edit");
    delete cold.handlers["storage.list"];
    await next.loadDraftStorage();
    expect(next.drafts.get("c1")).toBe(change === "new draft" ? "my edit" : "bus");
    expect(next.attachments.get("c1")).toEqual([picture]);
  });
}

test("a live receipt clears a restored draft even if its Chat refusal needs a second read", async () => {
  const { app, bridge, entry } = await loseReply(false);
  await app.flush();
  app.dispose();
  const cold = new FakeBridge();
  for (const [key, value] of bridge.storage) cold.storage.set(key, value);
  cold.handlers["storage.getMany"] = ({ keys }) => {
    if (keys.includes("chat/failedSends")) return { "chat/failedSends": null };
  };
  await cold.start();
  const next = running = new App(cold);
  await next.hydrate();
  next.handleEvent({ type: "history_updated", convId: "c1", entries: [entry], historyTotalEntries: 1 } as Event);
  delete cold.handlers["storage.getMany"];
  await next.loadDraftStorage();
  expect(next.drafts.get("c1")).toBe("");
  expect(next.attachments.get("c1")).toEqual([]);
  await next.flush();
  expect(JSON.parse(cold.storage.get("chat/failedSends")!)).toEqual([]);
});
