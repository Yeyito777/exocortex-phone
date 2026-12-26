import { afterEach, expect, test } from "bun:test";
import { FakeBridge } from "../src/bridge/fake";
import type { Event } from "../src/daemon/types";
import { App } from "../src/state/app";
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
