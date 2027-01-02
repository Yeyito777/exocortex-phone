/** Where the app opens after a while away (state/home.ts). */
import { afterEach, describe, expect, test } from "bun:test";
import { FakeBridge } from "../src/bridge/fake";
import type { Hello } from "../src/bridge/types";
import { App } from "../src/state/app";
import { HOME_AFTER_MS, OPENS_LAST } from "../src/state/home";
import { FakeDaemon, summary } from "./fake-daemon";
import { until } from "./helpers";

let app: App | null = null;
afterEach(() => { app?.dispose(); app = null; });

const chats = [summary("main", { pinned: true }), summary("other", { pinned: true, sortOrder: 1 }), summary("loose")];

function seeded(ui: object, settings: object = {}, launch: Hello["launch"] = {}) {
  const bridge = new FakeBridge({ hello: { launch } });
  bridge.storage.set("cache/sidebar", JSON.stringify({ v: 1, savedAt: Date.now(), conversations: chats, folders: [] }));
  bridge.storage.set("settings", JSON.stringify(settings));
  bridge.storage.set("ui", JSON.stringify({
    page: "sidebar", openConvId: "other", newChatFolderId: null, expanded: [],
    anchors: { main: { key: "u:1", offset: 0 } }, wrote: ["main", "other", "main"], savedAt: Date.now() - HOME_AFTER_MS, ...ui,
  }));
  return bridge;
}

async function launch(bridge: FakeBridge) {
  await bridge.start();
  const daemon = new FakeDaemon(bridge);
  app = new App(bridge);
  await app.hydrate();
  return { app, daemon };
}

const where = (a: App) => [a.ui.page.peek(), a.ui.openConvId.peek()];

describe("cold start", () => {
  test("after half an hour it opens in the chat he writes in, at the newest message", async () => {
    const { app } = await launch(seeded({}));
    expect(where(app)).toEqual(["chat", "main"]);
    expect(app.ui.anchors.has("main")).toBe(false);
  });

  test("before that, everything stands where he left it", async () => {
    const { app } = await launch(seeded({ savedAt: Date.now() - 60_000 }));
    expect(where(app)).toEqual(["sidebar", "other"]);
    expect(app.ui.anchors.has("main")).toBe(true);
  });

  test("a chosen chat wins, and so does staying where he left off", async () => {
    const chosen = await launch(seeded({}, { opensTo: "loose" }));
    expect(where(chosen.app)).toEqual(["chat", "loose"]);
    chosen.app.dispose();
    const last = await launch(seeded({}, { opensTo: OPENS_LAST }));
    expect(where(last.app)).toEqual(["sidebar", "other"]);
  });

  test("with nothing written yet, or a home that is gone, nothing moves", async () => {
    const empty = await launch(seeded({ wrote: [] }));
    expect(where(empty.app)).toEqual(["sidebar", "other"]);
    empty.app.dispose();
    const gone = await launch(seeded({ wrote: ["deleted", "loose"] }, { opensTo: "deleted" }));
    expect(where(gone.app)).toEqual(["sidebar", "other"]);
  });

  test("a tapped notification opens its own chat", async () => {
    const bridge = seeded({}, {}, { notificationTap: { id: "n", data: { convId: "loose" }, threadId: "loose" } });
    const { app } = await launch(bridge);
    expect(where(app)).toEqual(["chat", "loose"]);
    app.start();
    bridge.emit({ type: "app.state", state: "active" });
    expect(where(app)).toEqual(["chat", "loose"]);
  });
});

describe("coming back", () => {
  async function running() {
    const bridge = seeded({ savedAt: Date.now() });
    const { app, daemon } = await launch(bridge);
    daemon.on("ping", (cmd, d) => {
      d.reply(cmd, { type: "pong" });
      d.push({ type: "conversations_list", conversations: chats, folders: [] });
    });
    app.start();
    await until(() => app.sidebar.loaded.peek());
    const away = async (ms: number) => {
      const now = Date.now;
      Date.now = () => now() - ms;
      bridge.emit({ type: "app.state", state: "background" });
      await Promise.resolve();
      Date.now = now;
      bridge.emit({ type: "app.state", state: "inactive" });
      await Promise.resolve();
    };
    return { app, away, bridge };
  }

  test("it is in the home chat before the app is on screen, and only after a while", async () => {
    const { app, away } = await running();
    await away(60_000);
    expect(where(app)).toEqual(["sidebar", "other"]);
    await away(HOME_AFTER_MS);
    expect(where(app)).toEqual(["chat", "main"]);
    expect(app.ui.jump).toBe(true); // no slide: the Pager takes it
  });

  test("a half-written message keeps him in its chat", async () => {
    const { app, away } = await running();
    app.openConversation("other");
    app.drafts.set("other", "half a");
    await away(HOME_AFTER_MS);
    expect(where(app)).toEqual(["chat", "other"]);
  });

  test("his messages move home; a chat that isn't pinned never is", async () => {
    const { app } = await running();
    for (let i = 0; i < 3; i++) app.home.note("other");
    for (let i = 0; i < 9; i++) app.home.note("loose");
    expect(app.home.chat()).toBe("other");
    await app.flush();
  });
});
