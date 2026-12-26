import { afterEach, expect, test } from "bun:test";
import { FakeBridge } from "../src/bridge/fake";
import { App } from "../src/state/app";
import { SEND_USER_MESSAGE_TOOL, type Event } from "../src/daemon/types";
import { FakeDaemon, summary } from "./fake-daemon";
import { until } from "./helpers";

let running: App | undefined;
afterEach(() => { running?.dispose(); running = undefined; });

async function phone(launch: "active" | "inactive" | "background" = "active", transition?: "background" | "active") {
  const bridge = new FakeBridge({ hello: { appState: launch } });
  await bridge.start();
  const daemon = new FakeDaemon(bridge);
  daemon.on("ping", (cmd, d) => {
    d.reply(cmd, { type: "pong" });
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
