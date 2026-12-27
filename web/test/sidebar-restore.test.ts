/** The open chat can receive live sidebar events before the digest's storage read finishes. */
import { afterEach, expect, test } from "bun:test";
import { FakeBridge } from "../src/bridge/fake";
import { encodeRows } from "../src/daemon/sidebar-cache";
import type { Event } from "../src/daemon/types";
import { App } from "../src/state/app";
import { FakeDaemon, summary } from "./fake-daemon";
import { until } from "./helpers";

let app: App;
afterEach(() => app.dispose());

async function duringRestore(events: Event[], broken = false) {
  const bridge = new FakeBridge();
  const rows = new Map(["open", "other", "removed"].map((id) => [id, JSON.stringify(summary(id))]));
  if (broken) rows.set("other", '{"id":"other",broken}');
  bridge.storage.set("cache/sidebar-rows", encodeRows("fake|SHA256:fake", rows, "[]"));
  bridge.storage.set("ui", JSON.stringify({ page: "chat", openConvId: "open" }));
  await bridge.start();
  const daemon = new FakeDaemon(bridge);
  app = new App(bridge);
  await app.hydrate();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  bridge.handlers["storage.getMany"] = ({ keys }) => keys.includes("cache/sidebar-rows") ? gate : undefined;
  daemon.on("ping", (cmd, d) => d.reply(cmd, { type: "pong" }));
  app.start();
  await until(() => daemon.types().includes("load_conversation"));
  expect(daemon.types()).not.toContain("ping");
  const seen = new Promise<void>((resolve) => {
    const stop = app.client.onEvents(() => { stop(); resolve(); });
  });
  daemon.push(...events);
  await seen;
  release();
  await until(() => app.client.status.peek() === "ready");
  const offered = daemon.received.some((c) => c.type === "client_capabilities" && !!c.sidebarDigest);
  return { daemon, offered };
}

test("an early summary keeps other stored rows available for digest sync", async () => {
  const { daemon, offered } = await duringRestore([{ type: "conversation_updated", summary: summary("open", { title: "live" }) }]);
  expect(app.client.sidebarCache.size).toBe(3);
  expect(offered).toBe(true);
  daemon.push({ type: "conversations_list", sidebarBuckets: [], conversations: [] });
  await until(() => app.sidebar.loaded.peek());
  expect(app.sidebar.conversations.peek().size).toBe(3);
  expect(app.sidebar.conversations.peek().get("open")?.title).toBe("live");
  expect(daemon.types()).not.toContain("list_conversations");
});

test("late storage cannot undo early deletes and patches", async () => {
  const { offered } = await duringRestore([
    { type: "conversation_deleted", convId: "removed" },
    { type: "conversation_marked", convId: "other", marked: true },
  ]);
  expect(offered).toBe(true);
  expect(app.client.sidebarCache.parsed()?.conversations).toEqual([summary("open"), summary("other", { marked: true })]);
});

for (const ids of [[], ["confirmed"]]) {
  test(`an early authoritative list of ${ids.length} wins over delayed storage`, async () => {
    await duringRestore([{ type: "conversations_list", conversations: ids.map((id) => summary(id)), folders: [] }]);
    expect(app.client.sidebarCache.size).toBe(ids.length);
    expect([...app.sidebar.authConversations.peek().keys()]).toEqual(ids);
  });
}


test("a damaged cached row touched by a live patch cannot prevent bootstrap", async () => {
  const { offered } = await duringRestore([{ type: "conversation_marked", convId: "other", marked: true }], true);
  expect(offered).toBe(false);
});

test("a final digest reply on a closing channel is not an empty sidebar", async () => {
  const { daemon, offered } = await duringRestore([{ type: "conversation_updated", summary: summary("open") }]);
  expect(offered).toBe(true);
  // Native SSH state and the last buffered channel lines arrive separately.
  daemon.bridge.setSSH({ state: "connecting" });
  daemon.push({ type: "conversations_list", sidebarBuckets: [], conversations: [] });
  await until(() => app.sidebar.loaded.peek());
  expect([...app.sidebar.conversations.peek().keys()]).toEqual(["open", "other", "removed"]);
});
