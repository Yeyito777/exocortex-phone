import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { FakeBridge } from "../src/bridge/fake";
import type { ConversationLoadedEvent, DisplayEntry, LoadConversationCommand } from "../src/daemon/types";
import { App } from "../src/state/app";
import { TranscriptStore } from "../src/state/transcripts";
import { loadAllHistory, searchMessages } from "../src/ui/chat/search";
import { FakeDaemon, summary } from "./fake-daemon";
import { until } from "./helpers";

const original: DisplayEntry = { type: "ai", blocks: [{ type: "text", text: "answer 🙂".repeat(600) }], metadata: null };
const hash = createHash("sha256").update(JSON.stringify(original)).digest("hex");
const fresh: DisplayEntry = { type: "user", text: "new question" };
function page(entries: DisplayEntry[], extra: Partial<ConversationLoadedEvent> = {}): ConversationLoadedEvent {
  return { type: "conversation_loaded", convId: "a", entries, provider: "anthropic", model: "m", effort: "low",
    fastMode: false, contextTokens: 42, toolOutputsIncluded: false, ...extra };
}

let running: App | undefined;
afterEach(() => { running?.dispose(); running = undefined; });

async function setup() {
  const bridge = new FakeBridge();
  await bridge.start();
  const daemon = new FakeDaemon(bridge);
  const app = running = new App(bridge);
  await app.hydrate();
  const chats = ["a", "b"].map((id) => summary(id, { ownerChat: true }));
  app.sidebar.replaceAll(chats, []);
  daemon.on("ping", (cmd, d) => {
    d.reply(cmd, { type: "pong" });
    d.push({ type: "conversations_list", conversations: chats, folders: [] });
  });
  const loads = () => daemon.received.filter((c): c is LoadConversationCommand => c.type === "load_conversation");
  return { app, bridge, daemon, loads };
}

async function holdWrite(app: App, bridge: FakeBridge) {
  let release!: () => void;
  bridge.handlers["channel.write"] = ({ data }) => {
    if (data.includes("list_tasks")) return new Promise<void>(resolve => { release = resolve; });
  };
  app.client.send({ type: "list_tasks" });
  await until(() => !!release);
  return release;
}

test("a burst of offline opens does not retain every transcript until the readiness timeout", async () => {
  const { app } = await setup();
  const wait = app.client.waitForReady.bind(app.client);
  let waits = 0;
  app.client.waitForReady = timeout => { waits++; return wait(timeout); };
  for (let i = 0; i < 24; i++) app.openConversation("offline-" + i);
  expect(waits).toBeLessThanOrEqual(1);
  expect(app.transcripts.peek("offline-22")?.loading.peek()).toBe(false);
  expect(app.transcripts.peek("offline-23")?.loading.peek()).toBe(true);
  app.openConversation(null);
  expect(app.transcripts.peek("offline-23")?.loading.peek()).toBe(false);
});

test("opening before the channel connects requests only the last selection, once", async () => {
  const { app, daemon, loads } = await setup();
  app.openConversation("b");
  app.openConversation("a");
  app.start();
  await until(() => app.client.status.peek() === "ready");
  await app.client.probe();
  expect(loads().map((c) => c.convId)).toEqual(["a"]);
  expect(loads()[0]?.chatPreview).toBe(true);
  expect(loads()[0]?.initialBackfill).toBeUndefined();
  expect(daemon.types().indexOf("load_conversation")).toBeLessThan(daemon.types().indexOf("ping"));
});

test("a blocked write cannot make superseded opens subscribe to chats the reader left", async () => {
  const { app, bridge, loads } = await setup();
  app.start();
  await until(() => app.client.status.peek() === "ready");
  const release = await holdWrite(app, bridge);
  app.openConversation("a");
  app.openConversation("b");
  app.openConversation("a");
  release();
  await app.client.probe();
  expect(loads().map(c => c.convId)).toEqual(["a"]);
  expect(app.transcripts.peek("b")?.loading.peek()).toBe(false);
  expect(app.transcripts.peek("b")?.loadError.peek()).toBeNull();
  expect(app.transcripts.peek("a")?.loading.peek()).toBe(true);
});

for (const reopened of [false, true]) {
  test(`a stale cache retry cannot reopen an unsubscribed chat${reopened ? " over a newer request" : ""}`, async () => {
    const { app, daemon, loads } = await setup();
    const a = app.transcripts.get("a");
    a.dispatch(page([original]));
    await until(() => !!a.historyBase);
    app.openConversation("a");
    app.start();
    await until(() => !!loads()[0]?.cachedEntryHashes && app.client.status.peek() === "ready");
    app.openConversation("b");
    await app.client.probe();
    if (reopened) {
      app.openConversation("a");
      await app.client.probe();
    }
    const active = loads().at(-1)!;
    daemon.reply(loads()[0]!, page([], { entryOrder: [-1000] }));
    daemon.push({ type: "conversation_updated", summary: summary("b", { title: "barrier" }) });
    await until(() => app.sidebar.conversations.peek().get("b")?.title === "barrier");
    await app.client.probe();
    expect(loads().map(c => c.convId)).toEqual(reopened ? ["a", "b", "a"] : ["a", "b"]);
    expect(a.loadError.peek()).toBeNull();
    expect(a.loading.peek()).toBe(reopened);
    daemon.reply(active, page([fresh], { convId: active.convId }));
    const store = app.transcripts.get(active.convId);
    await until(() => !store.loading.peek());
    expect(store.current.messages[0]?.kind).toBe("user");
  });
}

for (const stale of ["absent", "previous"] as const) {
  test(`a stale open cannot redirect the next follow-up (aside: ${stale})`, async () => {
    const { app, daemon, loads } = await setup();
    const aside = (sessionId: string) => ({
      sessionId, query: "aside", provider: "anthropic" as const, model: "m", startedAt: 1, endedAt: 2,
      phase: "complete" as const, text: "answer", status: "Complete",
    });
    app.start();
    await until(() => app.client.status.peek() === "ready");
    app.openConversation("a");
    await until(() => loads().length === 1);
    app.openConversation("b");
    await until(() => loads().length === 2);
    app.openConversation("a");
    await until(() => loads().length === 3);
    daemon.reply(loads()[2]!, page([fresh], { btw: aside("current") }));
    await until(() => app.ops.btw.peek("a")?.sessionId === "current");
    daemon.reply(loads()[0]!, page([original], { btw: stale === "absent" ? null : aside("previous") }));
    await app.client.probe();
    expect(app.transcripts.get("a").current.messages[0]?.kind).toBe("user");
    expect(app.ops.btw.ask("a", "follow up")).toBeNull();
    await app.client.probe();
    expect(daemon.received.find(cmd => cmd.type === "btw_followup" || cmd.type === "btw_query"))
      .toMatchObject({ type: "btw_followup", sessionId: "current", query: "follow up" });
  });
}

test("aside mutations keep their guard and request across reconnect, and recover a refusal exactly once", async () => {
  const { app, bridge, daemon } = await setup();
  app.start();
  await until(() => app.client.status.peek() === "ready");
  app.openConversation("a");
  const btw = app.ops.btw;
  expect(btw.ask("a", "why?\nsecond line")).toBeNull();
  await app.client.probe();
  const starts = () => daemon.received.filter(c => c.type === "btw_query");
  const start = starts()[0]!;
  expect(start).toMatchObject({ convId: "a", query: "why?\nsecond line", requireAbsent: true });
  expect(start.reqId).toStartWith("btw-");
  bridge.dropSSH();
  await until(() => app.client.status.peek() !== "ready");
  bridge.setSSH({ state: "connected" });
  await until(() => daemon.opens === 2 && app.client.status.peek() === "ready");
  await app.client.probe();
  expect(starts()).toEqual([start, start]);

  const refusal = { type: "btw_mutation_settled", mutation: "start", sessionId: start.sessionId, convId: "a", reqId: start.reqId, refusal: "Another aside is open." } as const;
  const peer = { sessionId: "peer", query: "first", provider: "anthropic", model: "m", startedAt: 1, endedAt: 2, phase: "complete", text: "done", status: "Complete" } as const;
  daemon.push({ ...refusal, reqId: "wrong" }, { ...refusal, convId: "b" }, { ...refusal, sessionId: "wrong" });
  await app.client.probe();
  expect(btw.replay.size).toBe(1);
  expect(btw.draft("a").peek()).toBe("");
  btw.draft("a").value = "newer";
  daemon.push(refusal);
  await app.client.probe();
  expect(btw.replay.size).toBe(0);
  daemon.push({ type: "btw_snapshot", convId: "a", btw: peer }, { type: "error", convId: "a", reqId: start.reqId, message: refusal.refusal }, refusal);
  await app.client.probe();
  expect(btw.draft("a").peek()).toBe("why?\nsecond line\nnewer");
  expect(btw.draft("b").peek()).toBe("");
  expect(app.drafts.get("a")).toBe("");
  expect(app.ui.toasts.peek().filter(t => t.text === refusal.refusal)).toHaveLength(1);
  expect(btw.peek("a")?.sessionId).toBe("peer");
  const retry: string[] = [];
  btw.replayUnresolved(cmd => retry.push(cmd.type));
  expect(retry).toEqual([]);
});

test("a refused follow-up rolls back only its optimistic question, including a direct error", async () => {
  const { app, daemon } = await setup();
  app.start();
  await until(() => app.client.status.peek() === "ready");
  const btw = app.ops.btw;
  const base = { convId: "a", sessionId: "s" };
  app.handleEvent({ type: "btw_started", ...base, query: "first", provider: "anthropic", model: "m", startedAt: 1 });
  app.handleEvent({ type: "btw_finished", ...base, endedAt: 2 });
  expect(btw.ask("a", "second")).toBeNull();
  await app.client.probe();
  const next = daemon.received.find(c => c.type === "btw_followup")!;
  expect(next.reqId).toStartWith("btw-");
  daemon.push({ type: "error", convId: "b", reqId: next.reqId, message: "unrelated" },
    { type: "error", convId: "a", message: "retriable" },
    { type: "btw_mutation_settled", ...base, mutation: "followup", turnId: "peer", reqId: next.reqId, refusal: "other" });
  await app.client.probe();
  expect(btw.replay.size).toBe(1);
  expect(btw.draft("a").peek()).toBe("");
  daemon.reply(next, { type: "error", convId: "a", message: "Unavailable." });
  await app.client.probe();
  expect(btw.peek("a")?.turns.map(t => t.query)).toEqual(["first"]);
  expect(btw.peek("a")?.phase).toBe("complete");
  expect(btw.replay.size).toBe(0);
  expect(btw.draft("a").peek()).toBe("second");
});

test("a peer snapshot cannot let another action consume a pending aside's refusal", async () => {
  const { app, daemon } = await setup();
  app.start();
  await until(() => app.client.status.peek() === "ready");
  const btw = app.ops.btw;
  const snap = { type: "btw_snapshot", convId: "a", btw: { sessionId: "s", query: "first", provider: "anthropic", model: "m", startedAt: 1, endedAt: 2, phase: "complete", status: "Complete", text: "done" } } as const;
  app.handleEvent(snap);
  expect(btw.ask("a", "second")).toBeNull();
  await app.client.probe();
  const cmd = daemon.received.find(c => c.type === "btw_followup")!;
  app.handleEvent(snap);
  expect(btw.ask("a", "third")).toContain("Wait for");
  expect(btw.close("a")).toBe(false);
  daemon.reply(cmd, { type: "btw_mutation_settled", convId: "a", sessionId: "s", mutation: "followup", turnId: cmd.turnId, refusal: "Changed." });
  await app.client.probe();
  expect(btw.draft("a").peek()).toBe("second");
  expect(btw.close("a")).toBe(true);
});

test("end aside is bound to the reviewed turn and late refusals cannot settle a newer attempt", async () => {
  const { app, daemon } = await setup();
  app.start();
  await until(() => app.client.status.peek() === "ready");
  app.openConversation("a");
  const btw = app.ops.btw;
  const base = { convId: "a", sessionId: "s" };
  const begin = () => app.handleEvent({ type: "btw_started", ...base, query: "first", provider: "anthropic", model: "m", startedAt: 1 });
  begin();
  expect(btw.close("a")).toBe(true);
  await app.client.probe();
  const closes = () => daemon.received.filter(c => c.type === "btw_close");
  const first = closes()[0]!;
  expect(first).toMatchObject({ ...base, expectedTurnId: "s" });
  expect(first.reqId).toStartWith("btw-");
  const refused = { type: "btw_mutation_settled", ...base, mutation: "close", reqId: first.reqId, refusal: "Changed." } as const;
  app.handleEvent(refused);
  begin();
  app.handleEvent({ type: "btw_followup_started", ...base, turnId: "two", query: "second", startedAt: 3 });
  app.handleEvent({ type: "btw_finished", ...base, turnId: "two", endedAt: 4 });
  expect(btw.ask("a", "third")).toBeNull();
  await app.client.probe();
  const followup = daemon.received.find(c => c.type === "btw_followup")!;
  expect(followup).toMatchObject({ sessionId: "s", expectedTurnId: "two" });
  daemon.reply(followup, { type: "btw_mutation_settled", ...base, mutation: "followup", turnId: followup.turnId, refusal: "Question changed." });
  await app.client.probe();
  expect(btw.draft("a").peek()).toBe("third");
  btw.draft("a").value = "";
  expect(btw.close("a")).toBe(true);
  await app.client.probe();
  const second = closes()[1]!;
  expect(second).toMatchObject({ ...base, expectedTurnId: "two" });
  expect(second.reqId).not.toBe(first.reqId);
  app.handleEvent(refused);
  expect(btw.replay.values()).toEqual([second]);
  app.handleEvent({ type: "btw_mutation_settled", ...base, mutation: "close" }); // older daemon
  expect(btw.replay.size).toBe(0);
  expect(btw.draft("a").peek()).toBe("");
  expect(app.ui.toasts.peek().filter(t => t.text === refused.refusal)).toHaveLength(1);
});

for (const kind of ["start", "followup"] as const) {
  for (const change of ["disconnect", "peer", "end"] as const) {
    test(`an aside ${kind} behind an upload cannot leak through after ${change}`, async () => {
      const { app, bridge, daemon } = await setup();
      app.start();
      await until(() => app.client.status.peek() === "ready");
      const release = await holdWrite(app, bridge);
      const btw = app.ops.btw;
      const start = (sessionId: string) => {
        app.handleEvent({ type: "btw_started", convId: "a", sessionId, query: "first", provider: "anthropic", model: "m", startedAt: 1 });
        app.handleEvent({ type: "btw_finished", convId: "a", sessionId, endedAt: 2 });
      };
      if (kind === "followup") start("original");
      expect(btw.ask("a", "my question")).toBeNull();
      btw.draft("a").value = "newer";
      if (change === "disconnect") {
        bridge.dropSSH();
        await until(() => app.client.status.peek() !== "ready");
        bridge.setSSH({ state: "connected" });
        await until(() => daemon.opens === 2 && app.client.status.peek() === "ready");
      } else if (change === "peer") {
        start("peer");
      } else expect(btw.close("a")).toBe(true);
      release();
      await app.client.probe();
      expect(daemon.types().filter(t => t === "btw_query" || t === "btw_followup")).toEqual([]);
      expect(btw.draft("a").peek()).toBe(change === "end" ? "newer" : "my question\nnewer");
      const close = daemon.received.find(c => c.type === "btw_close");
      if (change === "end" && kind === "followup") {
        expect(close).toMatchObject({ sessionId: "original", expectedTurnId: "original" });
      } else {
        expect(close).toBeUndefined();
        expect(btw.replay.size).toBe(0);
      }
      const remaining = change === "peer" ? "peer" : change === "disconnect" && kind === "followup" ? "original" : undefined;
      expect(btw.peek("a")?.sessionId).toBe(remaining);
    });
  }
}

for (const changed of [true, false]) {
  test(`a follow-up waiting behind an upload rechecks the last reviewed question (changed: ${changed})`, async () => {
    const { app, bridge, daemon } = await setup();
    app.start();
    await until(() => app.client.status.peek() === "ready");
    const release = await holdWrite(app, bridge);
    const btw = app.ops.btw;
    const base = { convId: "a", sessionId: "s" };
    const snapshot = { type: "btw_snapshot", convId: "a", btw: { sessionId: "s", query: "first", provider: "anthropic", model: "m", startedAt: 1, endedAt: 2, phase: "complete", status: "Complete", text: "done" } } as const;
    app.handleEvent(snapshot);
    expect(btw.ask("a", "my question")).toBeNull();
    if (changed) {
      app.handleEvent({ type: "btw_followup_started", ...base, query: "peer", turnId: "second", startedAt: 3 });
      app.handleEvent({ type: "btw_finished", ...base, turnId: "second", endedAt: 4 });
    } else app.handleEvent(snapshot);
    release();
    await app.client.probe();
    const sent = daemon.received.filter(c => c.type === "btw_followup");
    expect(sent).toHaveLength(changed ? 0 : 1);
    if (!changed) expect(sent[0]).toMatchObject({ sessionId: "s", expectedTurnId: "s" });
    expect(btw.draft("a").peek()).toBe(changed ? "my question" : "");
    expect(btw.peek("a")?.turns.map(t => t.query)).toEqual(changed ? ["first", "peer"] : ["first"]);
  });
}

for (const update of ["stream", "snapshot", "same"] as const) {
  test(`a close queued behind an upload must not discard a peer follow-up on an older daemon (${update})`, async () => {
    const { app, bridge, daemon } = await setup();
    app.start();
    await until(() => app.client.status.peek() === "ready");
    const release = await holdWrite(app, bridge);
    const first = { id: "s", query: "first", startedAt: 1, endedAt: 2, phase: "complete", text: "one", status: "Complete" } as const;
    const second = { ...first, id: "peer", query: "second", startedAt: 3, endedAt: 4, text: "two" };
    const base = { convId: "a", sessionId: "s" };
    const btw = app.ops.btw;
    const snapshot = { ...first, sessionId: "s", provider: "anthropic", model: "m" } as const;
    if (update === "stream") app.handleEvent({ type: "btw_started", ...base, provider: "anthropic", model: "m", query: "first", startedAt: 1 });
    else app.handleEvent({ type: "btw_snapshot", convId: "a", btw: { ...snapshot, turns: [first] } });
    expect(btw.close("a")).toBe(true);
    expect(btw.peek("a")).toBeNull();
    if (update === "stream") {
      app.handleEvent({ type: "btw_text_chunk", ...base, text: "one" });
      app.handleEvent({ type: "btw_finished", ...base, endedAt: 2 });
      expect(btw.peek("a")).toBeNull();
      app.handleEvent({ type: "btw_followup_started", ...base, turnId: "peer", query: "second", startedAt: 3 });
    } else app.handleEvent({ type: "btw_snapshot", convId: "a", btw: { ...snapshot, turns: update === "same" ? [first] : [first, second] } });
    release();
    await app.client.probe();
    const closes = daemon.received.filter(c => c.type === "btw_close");
    expect(closes).toHaveLength(update === "same" ? 1 : 0);
    if (update !== "same") {
      expect(btw.peek("a")?.turns.map(t => t.id)).toEqual(["s", "peer"]);
      expect(btw.peek("a")?.turns[0]).toMatchObject({ text: "one", phase: "complete" });
      expect(btw.replay.size).toBe(0);
    }
  });
}

test("only the matching live preview paints, never entering history or storage", async () => {
  const { app, daemon, loads } = await setup();
  app.start();
  await until(() => app.client.status.peek() === "ready");
  app.openConversation("a");
  await until(() => !!loads()[0]);
  const store = app.transcripts.get("a");
  const preview = { type: "chat_preview" as const, reqId: loads()[0]!.reqId!, convId: "a", entries: [fresh], hasOlderHistory: true };
  app.handleEvent({ ...preview, reqId: "obsolete" });
  expect(store.preview.peek()).toBeNull();
  daemon.push(preview);
  await until(() => !!store.preview.peek());
  expect(store.current.messages).toHaveLength(0);
  expect(store.loading.peek()).toBe(true);
  expect(store.toCache()).toBeNull();
  expect(store.historyBase).toBeNull();
  app.openConversation("b");
  expect(store.preview.peek()).toBeNull();
  await until(() => loads().length === 2); // let B reach native before switching back
  app.openConversation("a");
  await until(() => loads().length === 3);
  app.handleEvent(preview);
  expect(store.preview.peek()).toBeNull();
  daemon.reply(loads()[2]!, preview);
  await until(() => !!store.preview.peek());
  app.handleEvent({ ...page([fresh]), reqId: loads()[0]!.reqId });
  expect(store.preview.peek()).toBeTruthy();
  expect(store.loading.peek()).toBe(true);
  daemon.reply(loads()[2]!, page([original], { hasOlderHistory: true, historyStartIndex: 50 }));
  await until(() => store.current.loaded);
  expect(store.preview.peek()).toBeNull();
  expect(store.current.messages[0]?.kind).toBe("assistant");
  expect(store.current.window.startIndex).toBe(50);
  expect(daemon.types()).not.toContain("load_conversation_history");
});

test("warm requests reuse exact immutable entries, keep fresh metadata and retry a broken delta in full", async () => {
  const { app, daemon, loads } = await setup();
  const store = app.transcripts.get("a");
  store.dispatch(page([original]));
  await until(() => !!store.historyBase);
  app.openConversation("a");
  app.start();
  await until(() => !!loads()[0]);
  expect(loads()[0]?.cachedEntryHashes).toEqual([hash]);
  daemon.reply(loads()[0]!, page([fresh], { entryOrder: [-1, 0], contextTokens: 99 }));
  await until(() => store.current.contextTokens === 99);
  expect(store.current.messages.map((m) => m.kind)).toEqual(["assistant", "user"]);
  app.requestLoad("a");
  await until(() => loads().length === 2);
  daemon.reply(loads()[1]!, page([], { entryOrder: [-1000] }));
  await until(() => loads().length === 3);
  expect(loads()[2]?.cachedEntryHashes).toBeUndefined();
  expect(store.current.contextTokens).toBe(99);
  daemon.reply(loads()[2]!, page([fresh]));
  await until(() => store.current.contextTokens === 42);
  expect(store.current.messages).toHaveLength(1);
});

test("disk cache reconstructs hash candidates and keeps a contiguous bounded tail", async () => {
  const store = new TranscriptStore("a");
  store.dispatch(page([{ type: "system_instructions", text: "instructions" }, { type: "user", text: "x".repeat(910000) }, original]));
  const saved = store.toCache()!;
  expect(saved.state.messages.map((m) => m.kind)).toEqual(["instructions", "assistant"]);
  expect(saved.state.window.hasOlder).toBe(true);
  const reopened = new TranscriptStore("a");
  reopened.dispatch({ type: "hydrate_cache", state: JSON.parse(JSON.stringify(saved.state)) });
  await until(() => !!reopened.historyBase);
  expect(reopened.historyBase!.hashes).toEqual([hash]);
  expect(reopened.current.loaded).toBe(false);
});

test("partial bootstrap paints visible rows and folder totals without committing an incomplete digest", async () => {
  const bridge = new FakeBridge();
  await bridge.start();
  const daemon = new FakeDaemon(bridge);
  const app = running = new App(bridge);
  await app.hydrate();
  const f = { id: "f", name: "folder", parentId: null, pinned: false, sortOrder: 0, createdAt: 1, updatedAt: 1 };
  daemon.on("ping", (cmd, d) => {
    d.reply(cmd, { type: "pong" });
    d.push({ type: "conversations_list", conversations: [summary("a", { folderId: "f", streaming: true })], folders: [f],
      sidebarPartial: { remaining: 1, folderConversationCounts: { f: 2 } } });
  });
  app.sidebar.replaceAll([summary("b"), summary("missing")], [f], true);
  app.sidebarActions.startSelection("c:b");
  app.sidebarActions.toggleSelected("c:missing");
  app.start();
  await until(() => !!app.sidebar.firstPageCounts.peek());
  expect([...app.sidebarActions.selection.peek()!]).toEqual(["c:b", "c:missing"]);
  expect(bridge.calls.filter((c) => c.method === "ssh.status")).toHaveLength(1);
  expect(daemon.received[0]).toMatchObject({ sidebarView: { folderView: "tree" } });
  expect(app.sidebar.loaded.peek()).toBe(false);
  expect(app.client.sidebarCache.size).toBe(0);
  expect(app.sidebar.folderActivity.peek().get("f")).toMatchObject({ count: 2, streaming: 1 });
  daemon.push({ type: "conversations_list", conversations: [summary("b", { folderId: "f" })], sidebarRest: true });
  await until(() => app.sidebar.loaded.peek());
  expect(app.client.sidebarCache.size).toBe(2);
  expect(app.sidebar.firstPageCounts.peek()).toBeNull();
  expect([...app.sidebarActions.selection.peek()!]).toEqual(["c:b"]);
  expect([...app.sidebar.conversations.peek().keys()]).toEqual(["a", "b"]);
  expect(app.sidebar.folderActivity.peek().get("f")).toMatchObject({ count: 2, streaming: 1 });
  daemon.push({ type: "conversations_list", conversations: [], sidebarRest: true });
  await until(() => daemon.types().includes("list_conversations"));
  expect(app.client.sidebarCache.size).toBe(2);
});

test("a load error clears the transient view and allows a normal retry", async () => {
  const { app, daemon, loads } = await setup();
  app.start();
  await until(() => app.client.status.peek() === "ready");
  app.openConversation("a");
  const store = app.transcripts.get("a");
  await until(() => !!loads()[0]);
  daemon.push({ type: "chat_preview", convId: "a", reqId: loads()[0]!.reqId!, entries: [fresh], hasOlderHistory: false });
  await until(() => !!store.preview.peek());
  daemon.reply(loads()[0]!, { type: "error", message: "read failed" });
  await until(() => !!store.loadError.peek());
  expect(store.preview.peek()).toBeNull();
  expect(store.current.loaded).toBe(false);
  app.requestLoad("a");
  expect(store.loadError.peek()).toBeNull();
  await until(() => loads().length === 2);
  daemon.reply(loads()[1]!, page([fresh]));
  await until(() => store.current.loaded);
  expect(store.current.messages).toHaveLength(1);
});

test.each([false, true])("Load all & search pages through a split reply (live tail update: %p)", async (update) => {
  const { app, daemon } = await setup();
  const ai = (text: string): DisplayEntry => ({ type: "ai", blocks: [{ type: "text", text }], metadata: null });
  daemon.on("load_conversation", (cmd, d) => d.reply(cmd, page([ai("end")], {
    historyStartIndex: 1, historyStartBlockIndex: 2, hasOlderHistory: true, historyTotalEntries: 2,
  })));
  const cursors: number[] = [];
  daemon.on("load_conversation_history", (cmd, d) => {
    if (cmd.type !== "load_conversation_history") return;
    const block = cmd.beforeBlockIndex!;
    cursors.push(block);
    d.reply(cmd, {
      type: "conversation_history_loaded", convId: "a", historyTotalEntries: 2,
      entries: block === 2 ? [ai("middle")] : [{ type: "user", text: "needle" }, ai("start")],
      historyStartIndex: block === 2 ? 1 : 0, historyStartBlockIndex: block === 2 ? 1 : 0,
      historyStartUserIndex: block === 2 ? 1 : 0, historyEndIndex: 1, historyEndBlockIndex: block,
      hasOlderHistory: block === 2,
    });
    if (update && block === 2) d.push({
      type: "history_updated", convId: "a", entries: [ai("updated")],
      historyStartIndex: 1, historyStartBlockIndex: 2, historyStartUserIndex: 1,
      historyTotalEntries: 2, hasOlderHistory: true, contextTokens: null, toolOutputsIncluded: false,
    });
  });
  app.start();
  app.openConversation("a");
  const store = app.transcripts.get("a");
  await until(() => store.current.loaded);
  await loadAllHistory(app, store);
  expect(searchMessages(store.current.messages, "needle", { tools: new Map(), styles: [] })).toHaveLength(1);
  expect(cursors).toEqual([2, 1]);
  expect(store.current.window.hasOlder).toBe(false);
  expect(store.current.messages[1]).toMatchObject({ blocks: ["start", "middle", update ? "updated" : "end"].map((text) => ({ type: "text", text })) });
});

for (const gap of ["entries", "new reply", "longer reply"] as const) {
  test(`Load all & search can fill a gap in a history update (${gap})`, async () => {
    const { app, daemon } = await setup();
    const ai = (...texts: string[]): DisplayEntry => ({ type: "ai", blocks: texts.map(text => ({ type: "text", text })), metadata: null });
    const prefix = gap === "longer reply" ? [fresh, ai("start")] : [fresh];
    const entry = gap === "entries" ? 2 : 1;
    const block = gap === "entries" ? 0 : 2;
    const cursors: number[][] = [];
    daemon.on("load_conversation", (cmd, d) => d.reply(cmd, page(prefix, { historyTotalEntries: prefix.length, hasOlderHistory: false })));
    daemon.on("load_conversation_history", (cmd, d) => {
      if (cmd.type !== "load_conversation_history") return;
      cursors.push([cmd.beforeEntryIndex, cmd.beforeBlockIndex ?? 0]);
      d.reply(cmd, {
        type: "conversation_history_loaded", convId: "a", entries: [fresh, ai("start", "needle")],
        historyStartIndex: 0, historyStartUserIndex: 0, historyEndIndex: entry, historyEndBlockIndex: block,
        historyTotalEntries: entry + 1, hasOlderHistory: false,
      });
    });
    app.start();
    app.openConversation("a");
    const store = app.transcripts.get("a");
    await until(() => store.current.loaded);
    app.handleEvent({
      type: "history_updated", convId: "a", entries: gap === "entries" ? [{ type: "user", text: "next" }] : [ai("end")],
      historyStartIndex: entry, historyStartBlockIndex: block, historyStartUserIndex: 1, historyTotalEntries: entry + 1,
      hasOlderHistory: true, contextTokens: null, toolOutputsIncluded: false,
    });
    await loadAllHistory(app, store);
    expect(cursors).toEqual([[entry, block]]);
    expect(searchMessages(store.current.messages, "needle", { tools: new Map(), styles: [] })).toHaveLength(1);
    expect(store.current.messages.map(m => m.idx)).toEqual(gap === "entries" ? [0, 1, 2] : [0, 1]);
    expect(store.current.window.hasOlder).toBe(false);
  });
}

test("Load all & search stops on an ignored page with no cursor progress", async () => {
  const { app, daemon } = await setup();
  daemon.on("load_conversation", (cmd, d) => d.reply(cmd, page([fresh], {
    historyStartIndex: 1, hasOlderHistory: true, historyTotalEntries: 2,
  })));
  daemon.on("load_conversation_history", (cmd, d) => d.reply(cmd, {
    type: "conversation_history_loaded", convId: "a", entries: [], historyTotalEntries: 2,
    historyStartIndex: 0, historyStartUserIndex: 0, historyEndIndex: 0, hasOlderHistory: false,
  }));
  app.start();
  app.openConversation("a");
  const store = app.transcripts.get("a");
  await until(() => store.current.loaded);
  await loadAllHistory(app, store, 3);
  expect(daemon.types().filter((type) => type === "load_conversation_history")).toHaveLength(1);
  expect(store.current.window.hasOlder).toBe(true);
});

for (const source of ["open", "older", "pushed"] as const) {
  test(`a delayed ${source} page cannot restore trimmed history at a reused cursor`, async () => {
    const { app, daemon, loads } = await setup();
    app.start();
    await until(() => app.client.status.peek() === "ready");
    app.openConversation("a");
    await until(() => loads().length === 1);
    const store = app.transcripts.get("a");
    const cursor = { historyStartIndex: 1, historyStartUserIndex: 1, historyTotalEntries: 2, hasOlderHistory: true };
    if (source !== "open") {
      daemon.reply(loads()[0]!, page([original], { ...cursor, ...(source === "pushed" ? { initialBackfillReqId: "pushed" } : {}) }));
      await until(() => store.current.loaded);
      if (source === "older") {
        app.loadOlder("a");
        await until(() => daemon.types().includes("load_conversation_history"));
      }
    }
    const old = store.historyReqId;
    const previous = { type: "conversation_history_loaded", convId: "a", historyTotalEntries: 2,
      entries: [{ type: "user", text: "deleted" }], historyStartIndex: 0, historyStartUserIndex: 0, historyEndIndex: 1, hasOlderHistory: false } as const;
    app.handleEvent({ type: "history_updated", convId: "a", entries: [fresh], resetHistoryWindow: true,
      ...cursor, contextTokens: 12, toolOutputsIncluded: false });
    if (source === "open") daemon.reply(loads()[0]!, page([original], cursor));
    else daemon.push({ ...previous, entries: [...previous.entries], reqId: old! });
    daemon.push({ type: "conversation_updated", summary: summary("b", { title: "barrier" }) });
    await until(() => app.sidebar.conversations.peek().get("b")?.title === "barrier");
    expect(store.current.messages).toMatchObject([{ text: "new question" }]);
    if (source === "open") {
      await until(() => loads().length === 2);
      daemon.reply(loads()[1]!, page([fresh], cursor));
      await until(() => !store.loading.peek());
    }
    expect(store.loadingOlder.peek()).toBe(false);
    app.loadOlder("a");
    const reqId = store.historyReqId;
    expect(reqId).toBeTruthy();
    daemon.push({ ...previous, entries: [{ type: "user", text: "survived" }], reqId: reqId! });
    await until(() => !store.loadingOlder.peek());
    expect(store.current.messages).toMatchObject([{ text: "survived" }, { text: "new question" }]);
  });
}

test("a reused user clock cannot keep the old prefix after an offline rewind", () => {
  const user = (messageId: string): DisplayEntry => ({
    type: "user", text: "again", metadata: { startedAt: 12, endedAt: 12, model: "m", tokens: 1, messageId },
  });
  const store = new TranscriptStore("a");
  store.dispatch(page([original, user("old")]));
  store.dispatch(page([user("new")], { historyStartIndex: 1, historyTotalEntries: 2, hasOlderHistory: true }));
  expect(store.current.window.startIndex).toBe(1);
  expect(store.current.messages).toMatchObject([{ metadata: { messageId: "new" } }]);
});

for (const changed of ["input", "poster", "status", "output ref", "presentation", "identical"] as const) {
  test(`a reused provider call id cannot retain replaced work or attachments (${changed})`, () => {
    const store = new TranscriptStore("a");
    const row = (next: boolean): Extract<DisplayEntry, { type: "ai" }> => ({
      type: "ai", metadata: null, blocks: [
        { type: "tool_call", toolCallId: "call_1", toolName: "exo", summary: "message",
          input: { message: next ? { text: changed === "input" ? "new" : "old", conversation: "other" }
            : { conversation: "other", text: "old" } },
          presentation: { detail: next && changed === "presentation" ? "new label" : "old label" } },
        { type: "tool_result", toolName: "exo", toolCallId: "call_1", output: "", isError: next && changed === "status",
          outputRef: next && changed === "output ref" ? "second" : "first",
          images: [{ id: next && changed === "poster" ? "new" : "old", mediaType: "image/png", width: 1, height: 1, sizeBytes: 1 }] },
      ],
    });
    store.dispatch(page([fresh, row(false)]));
    const old = store.current.messages[1];
    store.dispatch(page([row(true)], { historyStartIndex: 1, historyTotalEntries: 2, hasOlderHistory: true }));
    expect(store.current.messages.at(-1)).toMatchObject({ blocks: row(true).blocks });
    if (changed === "identical") expect(store.current.messages.at(-1)).toBe(old);
    if (changed !== "presentation") expect(store.current.window.startIndex).toBe(changed === "identical" ? 0 : 1);
  });
}

for (const source of ["legacy call", "same-clock result", "matching call", "adjacent blocks"] as const) {
  test(`a split history update only joins compatible work (${source})`, () => {
    const store = new TranscriptStore("a");
    const result = source === "same-clock result";
    const metadata = result ? { startedAt: 7, endedAt: 8, model: "m", tokens: 1 } : null;
    const tool = (toolCallId: string) => result
      ? { type: "tool_result" as const, toolName: "bash", toolCallId, output: "", isError: false }
      : { type: "tool_call" as const, toolName: "bash", toolCallId, input: {}, summary: "" };
    const head = { type: "thinking" as const, text: "earlier work" };
    const keep = source === "matching call" || source === "adjacent blocks";
    const previous = source === "adjacent blocks" ? [head] : [head, tool("old")];
    store.dispatch(page([{ type: "ai", metadata, blocks: previous }], {
      historyStartIndex: 3, historyStartBlockIndex: 1, historyTotalEntries: 4, hasOlderHistory: true,
    }));
    const tail = [tool(keep ? "old" : "new"), { type: "text" as const, text: "reply" }];
    store.dispatch({
      type: "history_updated", convId: "a", entries: [{ type: "ai", metadata, blocks: tail }],
      historyStartIndex: 3, historyStartBlockIndex: 2, historyTotalEntries: 4, hasOlderHistory: true,
      contextTokens: null, toolOutputsIncluded: false,
    });
    expect(store.current.window.startBlockIndex).toBe(keep ? 1 : 2);
    expect(store.current.messages[0]).toMatchObject({ blocks: keep ? [head, ...tail] : tail });
  });
}

test("a reset discards a split prefix even when the entry number is unchanged", () => {
  const store = new TranscriptStore("a");
  store.dispatch(page([original], { historyStartIndex: 1, historyStartBlockIndex: 1, hasOlderHistory: true }));
  const entries: DisplayEntry[] = [{ type: "ai", blocks: [{ type: "text", text: "replacement" }], metadata: null }];
  store.dispatch({
    type: "history_updated", convId: "a", resetHistoryWindow: true, entries,
    historyStartIndex: 1, historyStartBlockIndex: 2, hasOlderHistory: true, contextTokens: null, toolOutputsIncluded: false,
  });
  expect(store.current.window.startBlockIndex).toBe(2);
  expect(store.current.messages[0]).toMatchObject({ blocks: [{ type: "text", text: "replacement" }] });
});

for (const mismatch of ["user", "different run", "short head", "missing head"] as const) {
  test(`an older page whose split cursor now points at a ${mismatch} reloads instead of joining unrelated work`, async () => {
    const { app, daemon, loads } = await setup();
    const ai = (startedAt: number, ...parts: string[]): DisplayEntry => ({
      type: "ai", blocks: parts.map(text => ({ type: "text", text })), metadata: { startedAt, endedAt: startedAt, model: "m", tokens: 0 },
    });
    app.start();
    app.openConversation("a");
    await until(() => loads().length === 1);
    const store = app.transcripts.get("a");
    daemon.reply(loads()[0]!, page([ai(1, "old end")], {
      historyStartIndex: 1, historyStartBlockIndex: 2, historyStartUserIndex: 1, hasOlderHistory: true, historyTotalEntries: 2,
    }));
    await until(() => store.current.loaded);
    app.loadOlder("a");
    await until(() => daemon.types().includes("load_conversation_history"));
    const head = mismatch === "user" ? fresh : mismatch === "different run" ? ai(2, "newer", "middle") : ai(1, "short");
    // The daemon slices the entry currently at the requested offset. A
    // rewind can replace it without moving the end cursor.
    const request = daemon.received.find(c => c.type === "load_conversation_history")!;
    daemon.reply(request, {
      type: "conversation_history_loaded", convId: "a",
      entries: mismatch === "missing head" ? [] : [{ type: "user", text: "u" }, head],
      historyStartIndex: 0, historyStartUserIndex: 0, historyEndIndex: 1, historyEndBlockIndex: 2,
      historyTotalEntries: 2, hasOlderHistory: false,
    });
    await until(() => !store.loadingOlder.peek());
    expect(store.current.messages).toMatchObject([{ blocks: [{ type: "text", text: "old end" }] }]);
    expect(store.current.needsReload).toBe(true);
    await until(() => loads().length === 2);
    daemon.reply(loads()[1]!, page([fresh]));
    await until(() => !store.loading.peek());
    expect(store.current.messages).toMatchObject([{ text: "new question" }]);
    expect(store.current.needsReload).toBe(false);
    expect(loads()).toHaveLength(2);
  });
}

for (const kind of ["start", "followup", "close"] as const) {
  test(`reconnect replays an ambiguous aside ${kind} only on the original daemon`, async () => {
    const { app, bridge, daemon } = await setup();
    app.start();
    await until(() => app.client.status.peek() === "ready");
    const btw = app.ops.btw;
    const fingerprint = bridge.ssh.hostKeyFingerprint;
    if (kind !== "start") app.handleEvent({ type: "btw_snapshot", convId: "a", btw: {
      sessionId: "s", query: "first", provider: "anthropic", model: "m", startedAt: 1, endedAt: 2,
      phase: "complete", text: "answer", status: "Complete",
    } });
    if (kind === "close") expect(btw.close("a")).toBe(true);
    else expect(btw.ask("a", "private question")).toBeNull();
    await app.client.probe();
    const commands = () => daemon.received.filter(c => c.type.startsWith("btw_"));
    const original = commands()[0]!;
    expect(original).toBeDefined();
    for (const hostKeyFingerprint of ["SHA256:other", fingerprint]) {
      bridge.dropSSH();
      await until(() => app.client.status.peek() === "offline");
      bridge.setSSH({ state: "connected", hostKeyFingerprint });
      await until(() => app.client.status.peek() === "ready");
      await app.client.probe();
      expect(commands()).toEqual(hostKeyFingerprint === fingerprint ? [original, original] : [original]);
    }
  });
}
