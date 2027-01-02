/** Real push (state/ops/push.ts): registration on whale, no doubles, and the fetch a push wakes the app for. */
import { afterEach, expect, test } from "bun:test";
import { FakeBridge } from "../src/bridge/fake";
import type { Event } from "../src/daemon/types";
import { App } from "../src/state/app";
import { pushPayload } from "../src/state/ops/push";
import { FakeDaemon, summary } from "./fake-daemon";
import { until } from "./helpers";

let running: App | null = null;
afterEach(() => { running?.dispose(); running = null; });

const TOKEN = "ab".repeat(32);
const sent = { type: "system", text: "**Done**, all of it", metadata: { startedAt: 3, endedAt: 3, model: "m", tokens: 0, kind: "sent_message", sent: { route: "phone" } } };
const loaded = (convId: string, entries: unknown[] = []) => ({
  type: "conversation_loaded", convId, provider: "anthropic", model: "m", effort: "low", fastMode: false,
  entries, historyStartIndex: 0, historyTotalEntries: entries.length, hasOlderHistory: false, contextTokens: null, toolOutputsIncluded: false,
}) as Event;
const aps = (convId: string) => ({ aps: { alert: { title: "Paramount", body: "Done, all of it" } }, convId, ownerChat: true });

async function setup(opts: { authorization?: string; build?: number; on?: boolean; storage?: Record<string, unknown> } = {}) {
  const bridge = new FakeBridge({ hello: { shell: { version: "1", build: opts.build ?? 103 } } });
  bridge.handlers["notifications.status"] = () => ({ authorization: opts.authorization ?? "authorized" });
  for (const [k, v] of Object.entries(opts.storage ?? {})) bridge.storage.set(k, JSON.stringify(v));
  await bridge.start();
  const daemon = new FakeDaemon(bridge);
  daemon.on("get_history_revisions", (cmd, d) => d.reply(cmd, { type: "history_revisions", revs: {} }));
  daemon.on("load_conversation", (cmd, d) => { if (cmd.type === "load_conversation") d.reply(cmd, loaded(cmd.convId, [sent])); });
  const http: string[] = [];
  bridge.handlers["channel.open"] = (p: { port: number }) => (p.port === 46283 ? { channelId: `u${http.length}` } : undefined);
  bridge.handlers["channel.write"] = (p: { channelId: string; data: string }) => {
    if (!p.channelId.startsWith("u")) return undefined;
    http.push(p.data);
    bridge.emit({ type: "channel.data", channelId: p.channelId, base64: btoa("HTTP/1.1 200 OK\r\n\r\n{}") }, { type: "channel.closed", channelId: p.channelId });
    return null;
  };
  const app = running = new App(bridge);
  await app.hydrate();
  if (opts.on !== false) app.settings.update({ notifyOnComplete: true });
  app.start();
  await until(() => app.client.status.peek() === "ready" && app.sidebar.loaded.peek());
  const calls = (method: string) => bridge.calls.filter((c) => c.method === method).map((c) => c.params as Record<string, unknown>);
  return { app, daemon, bridge, http, calls };
}

const device = (http: string[]) => http.filter((r) => r.includes("/v1/push/device"));

test("the token is registered on whale once per launch, and taken back with notifications off", async () => {
  const { app, bridge, http } = await setup();
  bridge.emit({ type: "push.token", token: TOKEN, environment: "development" });
  await until(() => app.ops.notify.push.live.peek());
  expect(device(http)).toHaveLength(1);
  const body = JSON.parse(device(http)[0]!.split("\r\n\r\n")[1]!);
  expect(body).toMatchObject({ token: TOKEN, environment: "development" });
  expect(device(http)[0]).toStartWith("PUT ");

  await app.ops.notify.setEnabled(false);
  await until(() => !app.ops.notify.push.live.peek());
  expect(device(http)[1]).toStartWith(`DELETE /v1/push/device?device=${body.device} `);
});

test("a phone that iOS no longer lets notify is forgotten, one that never registered asks nothing", async () => {
  const gone = await setup({ authorization: "denied", storage: { "push/token": { token: TOKEN, environment: "development", at: 1 }, "push/device": { id: "phone", told: TOKEN } } });
  await until(() => device(gone.http).length === 1);
  expect(device(gone.http)[0]).toStartWith("DELETE /v1/push/device?device=phone ");
  gone.app.dispose();
  const never = await setup({ authorization: "denied" });
  await never.app.client.probe();
  expect(device(never.http)).toHaveLength(0);
});

test("the first launch of a shell that can push turns notifications on, once", async () => {
  const first = await setup({ on: false });
  await until(() => first.app.settings.value.peek().notifyOnComplete);
  expect(first.calls("push.register")).toHaveLength(1);
  first.app.dispose();
  const later = await setup({ on: false, storage: { "push/offered": true } });
  await later.app.client.probe();
  expect(later.app.settings.value.peek().notifyOnComplete).toBe(false);
  later.app.dispose();
  const old = await setup({ on: false, build: 102 });
  await old.app.client.probe();
  expect(old.calls("notifications.request")).toHaveLength(0);
});

test("away, a sent message is iOS's own notification and only counts for the badge", async () => {
  const { app, daemon, bridge, calls } = await setup();
  app.openConversation("a");
  bridge.emit({ type: "push.token", token: TOKEN, environment: "development" });
  await until(() => app.ops.notify.push.live.peek());
  bridge.emit({ type: "app.state", state: "background" });
  daemon.push({ type: "conversation_updated", summary: summary("a", { ownerChat: true }), ownerMessage: true });
  await until(() => calls("notifications.setBadge").at(-1)?.count === 1);
  expect(calls("notifications.post")).toHaveLength(0);
});

test("a push with the app in front of him shows once, and not for the chat he is reading", async () => {
  const { app, daemon, bridge, calls } = await setup();
  app.openConversation("a");
  bridge.emit({ type: "push.received", data: aps("a") }, { type: "push.received", data: aps("b") });
  await until(() => calls("notifications.post").length === 1);
  expect(calls("notifications.post")[0]).toMatchObject({ title: "Paramount", body: "Done, all of it", threadId: "b", category: "message" });
  daemon.push({ type: "conversation_updated", summary: summary("b", { ownerChat: true }), ownerMessage: true });
  await app.client.probe();
  expect(calls("notifications.post")).toHaveLength(1);
});

test("away for a while the open chat is no longer being read, and coming back opens it again", async () => {
  const { app, daemon, bridge, calls } = await setup();
  app.openConversation("a");
  await until(() => !!app.transcripts.peek("a")?.current.loaded);
  const loads = () => daemon.received.filter((c) => c.type === "load_conversation") as { convId: string; peek?: boolean }[];
  const before = loads().length;
  bridge.emit({ type: "app.state", state: "background" });
  await until(() => calls("shell.setBackgroundWork").at(-1)?.active === true);
  (app as unknown as { goAway(): void }).goAway(); // its timer, without the wait
  await until(() => daemon.received.some((c) => c.type === "unsubscribe" && c.convId === "a"));
  expect(calls("shell.setBackgroundWork").at(-1)?.active).toBe(false);
  // A link that comes up meanwhile only looks at the chat.
  app.client.reconnect("test");
  await until(() => loads().length === before + 1);
  expect(loads().at(-1)).toMatchObject({ convId: "a", peek: true });
  bridge.emit({ type: "push.received", data: aps("a") });
  bridge.emit({ type: "app.state", state: "inactive" }, { type: "app.state", state: "active" });
  await until(() => loads().length === before + 2);
  expect(loads().at(-1)?.peek).toBeUndefined();
  expect(calls("notifications.post")).toHaveLength(0);
});

test("the shell checks the link on the way back: the page only takes the next one", async () => {
  const { app, bridge, calls, daemon } = await setup();
  bridge.emit({ type: "app.state", state: "background" }, { type: "app.state", state: "inactive" }, { type: "app.state", state: "active" });
  await app.client.probe();
  expect(calls("ssh.disconnect")).toHaveLength(0);
  const opens = daemon.opens;
  daemon.channel!.close("dead");
  await until(() => daemon.opens === opens + 1 && app.client.status.peek() === "ready");
  expect(app.client.resumed?.fresh).toBe(true);
});

test("only a push about a conversation counts", () => {
  expect(pushPayload({ aps: {} })).toBeNull();
  expect(pushPayload(null)).toBeNull();
  expect(pushPayload({ convId: "a" })).toEqual({ convId: "a", title: "", body: "" });
});
