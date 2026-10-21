/** Next-message suggestions (PAR-401) and always-on inline images (PAR-400) on FakeBridge + scripted daemon. */
import { afterEach, describe, expect, test } from "bun:test";
import { FakeBridge } from "../src/bridge/fake";
import type { Event } from "../src/daemon/types";
import { App } from "../src/state/app";
import { SuggestionStore } from "../src/state/suggestions";
import { visibleSuggestion } from "../src/ui/chat/composer/suggestion";
import { FakeDaemon, summary } from "./fake-daemon";
import { until } from "./helpers";

let app: App | null = null;
afterEach(() => { app?.dispose(); app = null; });

async function ready() {
  const bridge = new FakeBridge();
  await bridge.start();
  const daemon = new FakeDaemon(bridge);
  daemon.on("ping", (cmd, d) => {
    d.reply(cmd, { type: "pong" });
    if (!(cmd as { updateStatusOnly?: boolean }).updateStatusOnly) d.push({ type: "conversations_list", conversations: [summary("c1"), summary("c2")], folders: [] } as Event);
  });
  daemon.on("load_conversation", (cmd, d) => {
    const convId = (cmd as { convId: string }).convId;
    d.reply(cmd, {
      type: "conversation_loaded", convId, provider: "anthropic", model: "m", effort: "low", fastMode: false,
      entries: [], historyStartIndex: 0, historyTotalEntries: 0, hasOlderHistory: false, contextTokens: null, toolOutputsIncluded: false,
    } as Event);
    // The daemon replays the current suggestion right after the load.
    d.push({ type: "next_message_suggestion", convId, text: convId === "c1" ? "commit and push it" : null } as Event);
  });
  app = new App(bridge);
  await app.hydrate();
  app.start();
  await until(() => app!.client.status.value === "ready" && app!.sidebar.loaded.value);
  return { daemon, app };
}

describe("SuggestionStore", () => {
  test("keeps one suggestion per conversation; null, a new turn or a user message clears it", () => {
    const s = new SuggestionStore();
    expect(s.observe({ type: "next_message_suggestion", convId: "c1", text: "yes" } as Event)).toBe(true);
    s.observe({ type: "next_message_suggestion", convId: "c2", text: "run the tests" } as Event);
    expect(s.for("c1")).toBe("yes");
    expect(s.observe({ type: "streaming_started", convId: "c1" } as Event)).toBe(false);
    expect(s.for("c1")).toBeNull();
    s.observe({ type: "user_message", convId: "c2" } as Event);
    expect(s.for("c2")).toBeNull();
    s.observe({ type: "next_message_suggestion", convId: "c1", text: "yes" } as Event);
    s.observe({ type: "next_message_suggestion", convId: "c1", text: null } as Event);
    expect(s.for("c1")).toBeNull();
  });
});

describe("next-message suggestion chip (PAR-401)", () => {
  test("shows for the open idle chat with an empty draft; tapping fills the draft; typing hides it", async () => {
    const { app, daemon } = await ready();
    app.openConversation("c1");
    await until(() => app.suggestions.for("c1") === "commit and push it");
    expect(visibleSuggestion(app, "c1", "c1")).toBe("commit and push it");
    expect(visibleSuggestion(app, "draft:root", null)).toBeNull();

    app.drafts.set("c1", "n");
    expect(visibleSuggestion(app, "c1", "c1")).toBeNull();
    app.drafts.set("c1", "");
    expect(visibleSuggestion(app, "c1", "c1")).toBe("commit and push it");

    daemon.push({ type: "conversation_updated", summary: summary("c1", { streaming: true }) } as Event);
    await until(() => app.isStreaming("c1"));
    expect(visibleSuggestion(app, "c1", "c1")).toBeNull();
    daemon.push({ type: "streaming_started", convId: "c1", provider: "anthropic", model: "m", startedAt: 1 } as Event);
    await until(() => app.suggestions.for("c1") === null);
  });

  test("a load replays the daemon's current value, including none", async () => {
    const { app } = await ready();
    app.openConversation("c2");
    await until(() => app.transcripts.peek("c2")?.current.loaded === true);
    expect(app.suggestions.for("c2")).toBeNull();
  });
});

describe("inline images (PAR-400)", () => {
  test("no daemon flag gates them: the bootstrap snapshot no longer carries one", async () => {
    const { app } = await ready();
    expect("images" in app.daemon.snapshot()).toBe(false);
    expect("imagesEnabled" in app.daemon).toBe(false);
  });
});
