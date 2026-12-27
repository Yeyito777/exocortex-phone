/** FakeBridge-driven App flows: cold start from cache, send/stream/queue, failures, drafts, updates. */
import { afterEach, describe, expect, test } from "bun:test";
import { FakeBridge } from "../src/bridge/fake";
import type { Event } from "../src/daemon/types";
import { App } from "../src/state/app";
import type { AssistantMsg } from "../src/state/transcript/model";
import { FakeDaemon, summary } from "./fake-daemon";
import { loadFixture, tick, until } from "./helpers";

let app: App | null = null;
afterEach(() => { app?.dispose(); app = null; });

async function boot(seed: (b: FakeBridge) => void = () => {}) {
  const bridge = new FakeBridge();
  seed(bridge);
  await bridge.start();
  const daemon = new FakeDaemon(bridge);
  app = new App(bridge);
  return { bridge, daemon, app };
}

/** Replay a recorded fixture's daemon events for `convId` (skipping our own markers). */
function replay(d: FakeDaemon, name: string, convId: string, startedAt: number, until?: string) {
  const lines = loadFixture(name);
  const send = lines.find((l) => l.type === "__local_send") as { convId: string; startedAt: number };
  for (const l of lines) {
    if (l.type === "__local_send" || l.type === "conversation_created" || l.type === "conversation_loaded") continue;
    const text = JSON.stringify(l).split(send.convId).join(convId).split(String(send.startedAt)).join(String(startedAt));
    d.push(JSON.parse(text) as Event);
    if (until && l.type === until) break;
  }
}

describe("cold start", () => {
  for (const change of ["expand folder", "open hidden chat"] as const) {
    test(`first-paint sidebar follows navigation after the last list update: ${change}`, async () => {
      const { app, daemon, bridge } = await boot();
      await app.hydrate();
      const folder = { id: "f", name: "Folder", parentId: null, pinned: false, sortOrder: 0, createdAt: 1, updatedAt: 1 };
      const chats = ["a", "b"].map((id) => summary(id, { folderId: "f" }));
      daemon.on("ping", (cmd, d) => {
        d.reply(cmd, { type: "pong" });
        d.push({ type: "conversations_list", conversations: chats, folders: [folder] });
      });
      app.start();
      await until(() => app.sidebar.loaded.peek());
      await app.flush();
      expect(JSON.parse(bridge.storage.get("cache/sidebar")!).conversations).toEqual([]);

      if (change === "expand folder") app.sidebar.toggleFolder("f");
      else app.openConversation("a"); // e.g. a search result inside a collapsed folder
      await app.flush();

      const restored = new App(bridge);
      try {
        await restored.hydrate();
        expect(restored.sidebar.loaded.peek()).toBe(false);
        expect(restored.sidebar.expanded.peek().has("f")).toBe(change === "expand folder");
        expect(restored.ui.openConvId.peek()).toBe(change === "expand folder" ? null : "a");
        expect([...restored.sidebar.conversations.peek().keys()]).toEqual(change === "expand folder" ? ["a", "b"] : ["a"]);
      } finally {
        restored.dispose();
      }
      if (change === "expand folder") {
        app.openConversation("a");
        expect(app.persist.isScheduled("cache/sidebar")).toBe(false);
      }
    });
  }

  test("sidebar + open transcript hydrate from storage before any network; then revalidate", async () => {
    const cached = { v: 1, savedAt: Date.now(), conversations: [summary("c1", { streaming: true })], folders: [] };
    const transcript = {
      v: 1, savedAt: Date.now(),
      state: {
        convId: "c1", loaded: true, fromCache: false, pending: null, tail: [], contextTokens: 5, goal: null,
        compactionStartedAt: null, connectionWait: null, retry: null, toolOutputsIncluded: false, needsReload: false,
        window: { startIndex: 0, startBlockIndex: 0, startUserIndex: 0, total: 2, hasOlder: false },
        messages: [
          { kind: "user", key: "u:1", idx: 0, text: "hi", metadata: { startedAt: 1, endedAt: 1, model: "m", tokens: 0 } },
          { kind: "assistant", key: "a:1", idx: 1, blocks: [{ type: "text", text: "cached answer" }], metadata: { startedAt: 1, endedAt: 2, model: "m", tokens: 3 } },
        ],
      },
    };
    const { daemon, app } = await boot((b) => {
      b.storage.set("cache/sidebar", JSON.stringify(cached));
      b.storage.set("ui", JSON.stringify({ page: "chat", openConvId: "c1", anchors: {}, expanded: [] }));
      b.storage.set("cache/conv/c1", JSON.stringify(transcript));
      b.storage.set("cache/convIndex", JSON.stringify(["c1"]));
    });
    await app.hydrate();
    expect(app.ui.page.value).toBe("chat");
    expect(app.sidebar.conversations.value.get("c1")?.title).toBe("chat c1");
    // Live flags from a cache are never shown as current.
    expect(app.sidebar.conversations.value.get("c1")?.streaming).toBe(false);
    const store = app.transcripts.peek("c1")!;
    expect(store.current.fromCache).toBe(true);
    expect((store.current.messages[1] as AssistantMsg).blocks[0]).toEqual({ type: "text", text: "cached answer" });
    expect(daemon.received.length).toBe(0);

    daemon.on("load_conversation", (cmd, d) => d.reply(cmd, {
      type: "conversation_loaded", convId: "c1", provider: "anthropic", model: "m", effort: "low", fastMode: false,
      entries: [
        { type: "user", text: "hi", metadata: { startedAt: 1, endedAt: 1, model: "m", tokens: 0 } },
        { type: "ai", blocks: [{ type: "text", text: "fresh answer" }], metadata: { startedAt: 1, endedAt: 2, model: "m", tokens: 3 } },
      ],
      historyStartIndex: 0, historyTotalEntries: 2, hasOlderHistory: false, contextTokens: 7, toolOutputsIncluded: false,
    }));
    app.start();
    await until(() => !store.current.fromCache);
    // The open chat is caught up before the (large) bootstrap ping.
    expect(daemon.types().slice(0, 3)).toEqual(["client_capabilities", "load_conversation", "ping"]);
    expect((store.current.messages[1] as AssistantMsg).blocks[0]).toEqual({ type: "text", text: "fresh answer" });
    expect(store.current.messages[0]!.key).toBe("u:1");
  });
});

describe("composing", () => {
  async function ready() {
    const ctx = await boot();
    await ctx.app.hydrate();
    ctx.daemon.on("ping", (cmd, d) => {
      d.reply(cmd, { type: "pong" });
      d.push({ type: "conversations_list", conversations: [summary("c1")], folders: [] });
    });
    ctx.daemon.on("load_conversation", (cmd, d) => d.reply(cmd, {
      type: "conversation_loaded", convId: (cmd as { convId: string }).convId, provider: "anthropic", model: "m", effort: "low", fastMode: false,
      entries: [], historyStartIndex: 0, historyTotalEntries: 0, hasOlderHistory: false, contextTokens: null, toolOutputsIncluded: false,
    }));
    ctx.app.start();
    await until(() => ctx.app.client.status.value === "ready" && ctx.app.sidebar.loaded.value);
    ctx.app.openConversation("c1");
    await until(() => ctx.app.transcripts.peek("c1")!.current.loaded);
    return ctx;
  }

  test("send: optimistic echo, accepted on streaming_started, recorded stream renders, draft cleared", async () => {
    const { app, daemon, bridge } = await ready();
    daemon.on("send_message", (cmd, d) => replay(d, "stream-basic", "c1", (cmd as { startedAt: number }).startedAt));
    app.drafts.set("c1", "hello whales");
    const ok = await app.submit("hello whales");
    expect(ok).toBe(true);
    const store = app.transcripts.peek("c1")!;
    await until(() => store.current.pending === null && store.current.messages.some((m) => m.kind === "assistant"));
    const user = store.current.messages[0]!;
    expect(user).toMatchObject({ kind: "user", text: "hello whales" });
    expect(user).not.toHaveProperty("optimistic");
    const a = store.current.messages.find((m) => m.kind === "assistant") as AssistantMsg;
    expect(a.blocks.map((b) => b.type)).toEqual(["thinking", "text"]);
    expect(app.drafts.get("c1")).toBe("");
    await app.persist.flush();
    expect(bridge.storage.has("drafts/c1")).toBe(false);
  });

  test("send while streaming queues with the chosen timing; queue_updated settles the shadow", async () => {
    const { app, daemon } = await ready();
    daemon.on("send_message", (cmd, d) => replay(d, "stream-basic", "c1", (cmd as { startedAt: number }).startedAt, "block_start"));
    await app.submit("first");
    const store = app.transcripts.peek("c1")!;
    await until(() => !!store.current.pending);
    daemon.on("queue_message", (cmd, d) => {
      const c = cmd as { queueId: string; text: string; timing: "next-turn" };
      d.reply(cmd, { type: "ack", convId: "c1" });
      d.push({ type: "queue_updated", messages: [{ id: c.queueId, convId: "c1", text: c.text, timing: c.timing, source: "daemon", createdAt: 1 }], settledQueueIds: [c.queueId] });
    });
    const ok = await app.submit("second", { timing: "next-turn" });
    expect(ok).toBe(true);
    const q = daemon.received.find((c) => c.type === "queue_message") as { timing: string; text: string };
    expect(q).toMatchObject({ timing: "next-turn", text: "second" });
    await until(() => (app.sidebar.queueByConv.value.get("c1") ?? []).length === 1);
  });

  test("rejected send rolls back the echo and restores the draft", async () => {
    const { app, daemon } = await ready();
    daemon.on("send_message", (cmd, d) => d.reply(cmd, { type: "error", convId: "c1", message: "Already streaming" } as Event));
    const ok = await app.submit("lost words");
    expect(ok).toBe(false);
    const store = app.transcripts.peek("c1")!;
    expect(store.current.messages.some((m) => m.kind === "user")).toBe(false);
    expect(store.current.pending).toBeNull();
    expect(app.drafts.get("c1")).toBe("lost words");
    // The error shows in the originating draft's composer label (PAR-185/186).
    expect(app.composer.error("c1")).toBe("Not sent: Already streaming");
  });

  test("new conversation: optimistic sidebar row + open, daemon confirms with conversation_created", async () => {
    const { app, daemon } = await ready();
    daemon.on("new_conversation", (cmd, d) => {
      const c = cmd as { convId: string };
      d.reply(cmd, { type: "conversation_created", convId: c.convId, provider: "anthropic", model: "claude-haiku-5-5", effort: "low", fastMode: false });
    });
    app.openConversation(null, { folderId: null });
    const ok = await app.submit("brand new");
    expect(ok).toBe(true);
    const id = app.ui.openConvId.value!;
    expect(id).toMatch(/^\d+-[0-9a-f]{6}$/);
    const nc = daemon.received.find((c) => c.type === "new_conversation") as { convId: string; initialMessage: { text: string } };
    expect(nc.convId).toBe(id);
    expect(nc.initialMessage.text).toBe("brand new");
    expect(app.sidebar.conversations.value.get(id)?.model).toBe("claude-haiku-5-5");
  });

  test("a failed new chat returns follow-up edits and attachments to the original draft", async () => {
    const { app, daemon, bridge } = await ready();
    app.openConversation(null, { folderId: "f" });
    app.drafts.set("draft:f", "first");
    const pending = app.submit("first");
    await until(() => daemon.types().includes("new_conversation"));
    const provisional = app.currentDraftId();
    expect(provisional).not.toBe("draft:f");
    app.drafts.set(provisional, "second");
    app.attachments.add(provisional, [
      { id: "n", kind: "file", name: "notes.txt", text: "hi", sizeBytes: 2, truncated: false },
    ]);
    await app.persist.flush();
    daemon.reply(daemon.received.find((c) => c.type === "new_conversation")!, { type: "error", message: "could not create" } as Event);
    expect(await pending).toBe(false);
    expect(app.currentDraftId()).toBe("draft:f");
    expect(app.drafts.get("draft:f")).toBe("first\nsecond");
    expect(app.attachments.get("draft:f").map((a) => a.name)).toEqual(["notes.txt"]);
    await app.persist.flush();
    expect(bridge.storage.has(`drafts/${provisional}`)).toBe(false);
    expect(bridge.storage.has(`attachments/${provisional}`)).toBe(false);
    expect(JSON.parse(bridge.storage.get("ui")!)).toMatchObject({ openConvId: null, newChatFolderId: "f" });
  });

  test("a photo picker finishing after chat creation fails follows the restored draft", async () => {
    const { app, daemon, bridge } = await ready();
    app.openConversation(null, { folderId: "f" });
    const pending = app.submit("first");
    await until(() => daemon.types().includes("new_conversation"));
    const provisional = app.currentDraftId();
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    bridge.handlers["media.pickPhotos"] = async () => { await gate; return undefined; };
    const picker = app.attachments.import(provisional, "photos");
    expect(app.attachments.importingFor(provisional).value).toBe(1);
    daemon.reply(daemon.received.find((c) => c.type === "new_conversation")!, { type: "error", message: "rejected" } as Event);
    expect(await pending).toBe(false);
    expect(app.currentDraftId()).toBe("draft:f");
    const waiting = app.attachments.importingFor("draft:f").value;

    app.openConversation("c1");
    finish();
    expect(await picker).toBe(1);
    expect(app.attachments.get("draft:f").map((a) => a.name)).toEqual(["Photo 1"]);
    expect(waiting).toBe(1);
    expect(app.attachments.importingFor("draft:f").value).toBe(0);
    expect(app.attachments.get("c1")).toEqual([]);
    await app.persist.flush();
    expect(bridge.storage.has(`attachments/${provisional}`)).toBe(false);
    expect(bridge.storage.has("attachments/draft_f")).toBe(true);
  });

  test("abort binds to the visible turn (expectedStartedAt)", async () => {
    const { app, daemon } = await ready();
    daemon.on("send_message", (cmd, d) => replay(d, "stream-basic", "c1", (cmd as { startedAt: number }).startedAt, "block_start"));
    daemon.on("abort", (cmd, d) => d.reply(cmd, { type: "ack", convId: "c1" }));
    await app.submit("go");
    const store = app.transcripts.peek("c1")!;
    await until(() => !!store.current.pending);
    await app.abort("c1");
    const ab = daemon.received.find((c) => c.type === "abort") as { expectedStartedAt: number };
    expect(ab.expectedStartedAt).toBe(store.current.pending!.metadata.startedAt);
  });
});

describe("drafts", () => {
  test("retry reads only failed draft stores and applies patches once, including removals", async () => {
    const id = "draft:root", key = "draftcfg/draft.root";
    const saved = JSON.stringify({ schemaVersion: 2, model: "old", effort: "high", delegation: true });
    const { app, bridge } = await boot((b) => {
      b.storage.set(key, saved);
      b.storage.set("drafts/c1", JSON.stringify({ text: "old" }));
      b.handlers["storage.list"] = ({ prefix }) => { if (prefix === "draftcfg/") throw new Error("locked"); };
    });
    await app.loadDraftStorage();
    expect(app.draftStorageState).toBe("failed");
    app.generation.patchDraftConfig(id, { effort: "low", delegation: false });
    app.generation.patchDraftConfig(id, { fastMode: true });
    await app.flush();
    expect(bridge.storage.get(key)).toBe(saved);
    app.drafts.clear("c1");
    delete bridge.handlers["storage.list"];
    await app.loadDraftStorage();
    expect(app.draftStorageState).toBe("ok");
    expect(app.drafts.get("c1")).toBe("");
    await app.flush();
    expect(JSON.parse(bridge.storage.get(key)!)).toEqual({ schemaVersion: 2, model: "old", effort: "low", fastMode: true });
  });

  for (const change of ["reset", "patch", "replace"] as const) {
    test(`cold start draft model ${change} survives a deferred config read and background flush`, async () => {
      const id = "draft:root", key = "draftcfg/draft.root";
      const saved = { schemaVersion: 2, model: "old", effort: "high" };
      const { app, bridge, daemon } = await boot((b) => b.storage.set(key, JSON.stringify(saved)));
      await app.hydrate();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      bridge.handlers["storage.getMany"] = async ({ keys }) => {
        if (keys.includes(key)) {
          await gate;
          return { [key]: JSON.stringify(saved) };
        }
      };
      daemon.on("ping", (cmd, d) => d.reply(cmd, { type: "pong" }));
      app.start();
      await until(() => app.client.status.peek() === "ready");
      if (change === "patch") app.generation.patchDraftConfig(id, { effort: "low" });
      else if (change === "replace") app.generation.setDraftConfig(id, { model: "new" });
      else app.generation.inheritDefaults(id);
      bridge.emit({ type: "app.state", state: "background" });
      await app.flush();
      release();
      bridge.emit({ type: "app.state", state: "active" });
      await until(() => app.draftStorageState === "ok");
      const expected = change === "reset" ? {} : change === "replace" ? { model: "new" } : { model: "old", effort: "low" as const };
      expect(app.generation.wireOverrides(id)).toEqual(expected);
      await app.flush();
      expect(bridge.storage.get(key) && JSON.parse(bridge.storage.get(key)!)).toEqual(change === "reset" ? undefined : { schemaVersion: 2, ...expected });
    });
  }

  test("debounced persistence; empty draft removes the key", async () => {
    const { app, bridge } = await boot();
    await app.hydrate();
    await app.drafts.load();
    app.drafts.set("c9", "typing");
    expect(bridge.storage.has("drafts/c9")).toBe(false);
    await tick(560);
    expect(JSON.parse(bridge.storage.get("drafts/c9")!).text).toBe("typing");
    app.drafts.set("c9", "");
    await app.persist.flush();
    expect(bridge.storage.has("drafts/c9")).toBe(false);
  });

  test("saved drafts load without clobbering text typed before the load finished", async () => {
    const { app } = await boot((b) => b.storage.set("drafts/c2", JSON.stringify({ text: "saved", updatedAt: 1 })));
    app.drafts.set("c2", "new");
    await app.drafts.load();
    expect(app.drafts.get("c2")).toBe("saved\nnew");
  });

  test("unreadable saved drafts are never overwritten; edits merge after a successful retry (PAR-188)", async () => {
    const { app, bridge } = await boot((b) => b.storage.set("drafts/c3", JSON.stringify({ text: "precious", updatedAt: 1 })));
    let fail = true;
    bridge.handlers["storage.list"] = () => { if (fail) throw "unavailable: protected data"; return undefined; };
    await app.drafts.load();
    expect(app.drafts.loadState.value).toBe("failed");
    app.drafts.set("c3", "typed while locked");
    await app.persist.flush();
    await tick(560);
    expect(JSON.parse(bridge.storage.get("drafts/c3")!).text).toBe("precious");
    fail = false;
    await app.drafts.load();
    expect(app.drafts.get("c3")).toBe("precious\ntyped while locked");
    await app.persist.flush();
    expect(JSON.parse(bridge.storage.get("drafts/c3")!).text).toBe("precious\ntyped while locked");
  });

  test("a listed draft or model returning null stays intact until Retry", async () => {
    const oldText = JSON.stringify({ text: "original", updatedAt: 1 });
    const oldConfig = JSON.stringify({ schemaVersion: 2, model: "old", effort: "high" });
    const { app, bridge } = await boot(b => {
      b.storage.set("drafts/c3", oldText);
      b.storage.set("draftcfg/draft.root", oldConfig);
      b.handlers["storage.getMany"] = ({ keys }) => Object.fromEntries(keys.map((key: string) => [key, null]));
    });
    await app.loadDraftStorage();
    app.drafts.set("c3", "new");
    app.generation.patchDraftConfig("draft:root", { effort: "low" });
    await app.flush();
    expect([bridge.storage.get("drafts/c3"), bridge.storage.get("draftcfg/draft.root")]).toEqual([oldText, oldConfig]);
    expect(app.draftStorageState).toBe("failed");
    delete bridge.handlers["storage.getMany"];
    await app.loadDraftStorage();
    expect(app.drafts.get("c3")).toBe("original\nnew");
    expect(app.generation.draftConfig("draft:root")).toEqual({ model: "old", effort: "low" });
  });

  test("new-chat drafts round-trip through storage keys", async () => {
    const { app, bridge } = await boot();
    await app.drafts.load();
    app.drafts.set("draft:folder-1", "idea");
    await app.persist.flush();
    expect(bridge.storage.has("drafts/draft.folder-1")).toBe(true);
    const again = new App(bridge);
    await again.drafts.load();
    expect(again.drafts.get("draft:folder-1")).toBe("idea");
  });
});

describe("hot updates", () => {
  test("a staged update waits for typed draft edits behind a slow storage read", async () => {
    const { app, bridge, daemon } = await boot();
    await app.hydrate();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    bridge.handlers["storage.list"] = ({ prefix }) => prefix === "drafts/" ? gate : undefined;
    daemon.on("ping", (cmd, d) => d.reply(cmd, { type: "pong" }));
    app.start();
    await until(() => app.client.status.peek() === "ready");
    app.drafts.set("c1", "offline");
    app.lastTypedAt = 0;
    bridge.emit({ type: "updates.staged", version: "v2", applyImmediately: true });
    await app.client.probe();
    await app.flush();
    const applied = () => bridge.calls.some((c) => c.method === "updates.apply");
    expect(applied()).toBe(false);
    release();
    await until(() => app.drafts.isLoaded);
    app.updates.maybeApply();
    await until(applied);
    expect(JSON.parse(bridge.storage.get("drafts/c1")!).text).toBe("offline");
  });

  test("staged bundle applies at once when idle, otherwise waits behind the chip", async () => {
    const { app, bridge } = await boot();
    await app.hydrate();
    app.start();
    app.drafts.set("draft:root", "unsent thought");
    bridge.emit({ type: "updates.staged", version: "v2" });
    await tick(20);
    expect(app.updates.chipVisible.value).toBe(true);
    expect(bridge.calls.some((c) => c.method === "updates.apply")).toBe(false);
    app.drafts.set("draft:root", "");
    app.lastTypedAt = 0;
    app.updates.maybeApply();
    await until(() => bridge.calls.some((c) => c.method === "updates.apply"));
    // Persisted before reloading.
    expect(bridge.calls.findIndex((c) => c.method === "storage.setMany")).toBeLessThan(bridge.calls.findIndex((c) => c.method === "updates.apply"));
  });
});
