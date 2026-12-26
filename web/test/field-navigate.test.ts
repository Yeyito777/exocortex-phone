import { afterEach, expect, test } from "bun:test";
import { FakeBridge } from "../src/bridge/fake";
import type { Event } from "../src/daemon/types";
import { App } from "../src/state/app";
import { FakeDaemon, summary } from "./fake-daemon";
import { until } from "./helpers";

let running: App | null = null;
afterEach(() => { running?.dispose(); running = null; });

async function setup(bridge = new FakeBridge()) {
  await bridge.start();
  const daemon = new FakeDaemon(bridge);
  daemon.on("get_history_revisions", (cmd, d) => d.reply(cmd, { type: "history_revisions", revs: {} }));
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
