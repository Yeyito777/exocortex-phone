/** Scratchpad (PAR-409–411): the TUI's markdown subset, contents by hash, the bootstrap and live updates, open cards per conversation. */
import { afterEach, describe, expect, test } from "bun:test";
import { FakeBridge } from "../src/bridge/fake";
import type { ConversationSummary, Event } from "../src/daemon/types";
import { App } from "../src/state/app";
import { Persist } from "../src/state/persist";
import { parseScratchpad, scratchpadHeaderCount, ScratchpadStore } from "../src/state/scratchpad";
import { FakeDaemon, summary } from "./fake-daemon";
import { tick, until } from "./helpers";

const MOCK = [
  "# Today",
  "- [ ] CSC: A2 **Fri 23:59**",
  "- [x] ECO Writing 6",
  "",
  "## Notes",
  "Claude main renews Nov 8.",
  "- a bullet",
].join("\n");

describe("markdown subset (as tui/src/scratchpadpanel.ts)", () => {
  test("headings, to-dos, done items, bullets and notes, blank lines dropped, **urgent** runs", () => {
    const lines = parseScratchpad(MOCK);
    expect(lines.map((l) => l.kind)).toEqual(["heading", "open", "done", "heading", "note", "bullet"]);
    expect(lines[0]!.runs).toEqual([{ text: "Today", urgent: false }]);
    expect(lines[1]!.runs).toEqual([{ text: "CSC: A2 ", urgent: false }, { text: "Fri 23:59", urgent: true }]);
  });

  test("nested items take a level per two spaces, an unpaired ** stays, an empty checkbox is still a to-do", () => {
    const lines = parseScratchpad("- [ ] parent\n  - [ ] child\n    * deeper\n\t\t\t\t- deepest\n- [ ]\nhalf **open\n1. numbered");
    expect(lines.map((l) => [l.kind, l.level])).toEqual([["open", 0], ["open", 1], ["bullet", 2], ["bullet", 3], ["open", 0], ["note", 0], ["note", 0]]);
    expect(lines[5]!.runs).toEqual([{ text: "half **open", urgent: false }]);
  });

  test("the header counts open to-dos, and shows nothing without checkboxes", () => {
    expect(scratchpadHeaderCount(parseScratchpad(MOCK))).toBe("1");
    expect(scratchpadHeaderCount(parseScratchpad("- [x] all done"))).toBe("0");
    expect(scratchpadHeaderCount(parseScratchpad("# Notes\njust text\n- a bullet"))).toBe("");
  });
});

describe("contents store", () => {
  test("keeps the most recently used within its bounds and persists them", async () => {
    const bridge = new FakeBridge();
    await bridge.start();
    const store = new ScratchpadStore(new Persist(bridge), { maxEntries: 2, maxBytes: 1024 });
    store.apply({ type: "scratchpads", scratchpads: [{ hash: "a", content: "- [ ] a" }, { hash: "b", content: "- [ ] b" }] } as Event);
    store.apply({ type: "scratchpad_updated", convId: "c1", content: "- [ ] a", hash: "a" } as Event);
    store.apply({ type: "scratchpad_updated", convId: "c2", content: "- [ ] c", hash: "c" } as Event);
    expect(store.hashes()).toEqual(["c", "a"]);
    // A blank file (content null) or an older daemon's event without a hash keeps nothing.
    store.apply({ type: "scratchpad_updated", convId: "c3", content: null, hash: "d" } as Event);
    store.apply({ type: "scratchpad_updated", convId: "c3", content: "x" } as Event);
    expect(store.hashes()).toEqual(["c", "a"]);
    await until(() => bridge.storage.has("cache/scratchpads"), 3000);
    const again = new ScratchpadStore(new Persist(bridge));
    again.hydrate(JSON.parse(bridge.storage.get("cache/scratchpads")!), null);
    expect(again.get("c")).toBe("- [ ] c");
    expect(again.get("b")).toBeUndefined();
    again.hydrate({ v: 9, entries: "junk" }, "junk");
    expect(again.get("c")).toBe("- [ ] c");
  });
});

let app: App | null = null;
afterEach(() => { app?.dispose(); app = null; });

async function ready(convs: ConversationSummary[], seed?: (b: FakeBridge) => void) {
  const bridge = new FakeBridge();
  seed?.(bridge);
  await bridge.start();
  const daemon = new FakeDaemon(bridge);
  app = new App(bridge);
  await app.hydrate();
  daemon.on("ping", (cmd, d) => {
    d.reply(cmd, { type: "pong" });
    d.push({ type: "scratchpads", scratchpads: [{ hash: "h1", content: MOCK }] } as Event);
    d.push({ type: "conversations_list", conversations: convs, folders: [] } as Event);
  });
  app.start();
  await until(() => app!.client.status.value === "ready" && app!.sidebar.loaded.value);
  return { bridge, daemon, app };
}

const hashOf = (a: App, id: string) => a.sidebar.conversations.value.get(id)?.scratchpad;

describe("app flows", () => {
  test("declares the capability with the hashes it already holds, before the bootstrap", async () => {
    const { daemon } = await ready([summary("c1")], (b) => {
      b.storage.set("cache/scratchpads", JSON.stringify({ v: 1, entries: [["old", "- [ ] cached"]] }));
    });
    const caps = daemon.received.find((c) => c.type === "client_capabilities") as { capabilities: string[]; scratchpadHashes?: string[] };
    expect(caps.capabilities).toContain("scratchpad");
    expect(caps.scratchpadHashes).toEqual(["old"]);
  });

  test("a cached scratchpad paints with the cached sidebar, before any connection", async () => {
    const bridge = new FakeBridge();
    bridge.storage.set("cache/scratchpads", JSON.stringify({ v: 1, entries: [["h0", "- [ ] from cache"]] }));
    bridge.storage.set("cache/sidebar", JSON.stringify({ v: 1, savedAt: 1, conversations: [summary("c1", { scratchpad: "h0" })], folders: [] }));
    await bridge.start();
    app = new App(bridge);
    await app.hydrate();
    expect(app.scratchpads.lines(hashOf(app, "c1")).map((l) => l.runs[0]?.text)).toEqual(["from cache"]);
  });

  test("bootstrap contents show with the summary naming them; a live edit replaces them, a blank file removes them", async () => {
    const { daemon, app } = await ready([summary("c1", { scratchpad: "h1" }), summary("c2")]);
    expect(app.scratchpads.lines(hashOf(app, "c1")).length).toBe(6);
    expect(app.scratchpads.lines(hashOf(app, "c2"))).toEqual([]);
    // Contents first, then the summary carrying the new hash (the daemon's order).
    daemon.push({ type: "scratchpad_updated", convId: "c1", content: "- [x] done now", hash: "h2" } as Event);
    await tick(20);
    expect(app.scratchpads.lines(hashOf(app, "c1")).length).toBe(6); // still the version the summary names
    daemon.push({ type: "conversation_updated", summary: summary("c1", { scratchpad: "h2" }) } as Event);
    await until(() => hashOf(app, "c1") === "h2");
    expect(app.scratchpads.lines(hashOf(app, "c1")).map((l) => l.kind)).toEqual(["done"]);
    daemon.push({ type: "conversation_updated", summary: summary("c1") } as Event);
    await until(() => hashOf(app, "c1") === undefined);
    expect(app.scratchpads.lines(hashOf(app, "c1"))).toEqual([]);
  });

  test("a summary naming contents not yet here shows nothing, never another version", async () => {
    const { app } = await ready([summary("c1", { scratchpad: "missing" })]);
    expect(app.scratchpads.lines(hashOf(app, "c1"))).toEqual([]);
  });

  test("the card is closed by default and each conversation remembers it open", async () => {
    const { app, bridge } = await ready([summary("c1", { scratchpad: "h1" }), summary("c2", { scratchpad: "h1" })]);
    expect(app.scratchpads.isOpen("c1")).toBe(false);
    app.scratchpads.setOpen("c1", true);
    expect(app.scratchpads.isOpen("c1")).toBe(true);
    expect(app.scratchpads.isOpen("c2")).toBe(false);
    await until(() => bridge.storage.has("ui/scratchpad-open"));
    const next = new ScratchpadStore(new Persist(bridge));
    next.hydrate(null, JSON.parse(bridge.storage.get("ui/scratchpad-open")!));
    expect(next.isOpen("c1")).toBe(true);
    app.scratchpads.setOpen("c1", false);
    await until(() => !JSON.parse(bridge.storage.get("ui/scratchpad-open")!).ids.includes("c1"));
  });
});
