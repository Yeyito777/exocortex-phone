import { afterEach, expect, test } from "bun:test";
import { FakeBridge } from "../src/bridge/fake";
import { App } from "../src/state/app";
import { TranscriptStore } from "../src/state/transcripts";
import { FakeDaemon, summary } from "./fake-daemon";
import { until } from "./helpers";

let running: App | undefined;
afterEach(() => { running?.dispose(); running = undefined; });

function load(store: TranscriptStore) {
  store.dispatch({
    type: "conversation_loaded", convId: store.convId, provider: "anthropic", model: "m", effort: "low",
    fastMode: false, contextTokens: 42, toolOutputsIncluded: false,
    entries: [{ type: "user", text: "synthetic".repeat(400) }],
  });
}

async function setup() {
  const bridge = new FakeBridge({ sync: true });
  await bridge.start();
  const daemon = new FakeDaemon(bridge);
  const app = running = new App(bridge);
  await app.hydrate();
  daemon.on("ping", (cmd, d) => {
    d.reply(cmd, { type: "pong" });
    d.push({ type: "conversations_list", conversations: ["a", "b", "c"].map((id) => summary(id)), folders: [] });
  });
  app.start();
  await until(() => app.client.status.peek() === "ready");
  return { bridge, daemon, app };
}

test("a warning releases warm transcripts but keeps the selected chat, unconfirmed sends and disk cache", async () => {
  const { app, bridge } = await setup();
  const a = app.transcripts.get("a");
  load(a);
  app.transcripts.saveSoon("a");
  const b = app.transcripts.get("b");
  b.dispatch({ type: "local_send", text: "example", startedAt: 1 });
  app.openConversation("c");
  const c = app.transcripts.get("c");
  load(c);
  await app.flush();
  await until(() => !!a.historyBase);
  bridge.emit({ type: "memory.warning" });
  expect(!!app.transcripts.peek("a")).toBe(false);
  expect(a.historyBase).toBeNull();
  expect(app.transcripts.peek("b") === b).toBe(true);
  expect(app.transcripts.peek("c") === c).toBe(true);
  expect(bridge.storage.has("cache/conv/a")).toBe(true);
  app.openConversation("a");
  await until(() => !!app.transcripts.peek("a")?.current.fromCache);
  expect(app.transcripts.peek("a")?.current.messages).toHaveLength(1);
});

test("a disk prefetch already in flight cannot refill the warm tier after a warning", async () => {
  const { app, bridge } = await setup();
  const cached = new TranscriptStore("a");
  load(cached);
  bridge.storage.set("cache/conv/a", JSON.stringify(cached.toCache()));
  app.transcripts.setCacheIndex(["a"]);
  const reading = app.transcripts.hydrateFromCache(["a"], true);
  bridge.emit({ type: "memory.warning" });
  await reading;
  expect(!!app.transcripts.peek("a")).toBe(false);
  await app.transcripts.hydrateFromCache(["a"]);
  expect(app.transcripts.peek("a")?.current.fromCache).toBe(true);
});

test("backgrounding while a switched chat is still syncing preserves its last offline transcript", async () => {
  const { app, bridge } = await setup();
  const cached = new TranscriptStore("a");
  load(cached);
  const saved = JSON.stringify(cached.toCache());
  bridge.storage.set("cache/conv/a", saved);
  app.openConversation("a");
  await until(() => !!app.transcripts.peek("a")?.current.fromCache);
  await app.flush();
  expect(bridge.storage.get("cache/conv/a") === saved).toBe(true);
});

test("switching into a cold chat observes its local turn before the next sidebar summary", async () => {
  const { app } = await setup();
  app.openConversation("a");
  const a = app.transcripts.get("a");
  a.dispatch({ type: "local_send", text: "test", startedAt: 100 });
  expect(app.sidebar.localStreaming.peek()).toBe("a");
  app.openConversation("b");
  expect(app.sidebar.localStreaming.peek()).toBeNull();
  app.openConversation("a");
  expect(app.sidebar.localStreaming.peek()).toBe("a");
});
