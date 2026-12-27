/** Backgrounding, user edits and reloads with a delayed native storage bridge. */
import { afterEach, expect, test } from "bun:test";
import { FakeBridge } from "../src/bridge/fake";
import { App } from "../src/state/app";
import { FakeDaemon } from "./fake-daemon";
import { until } from "./helpers";

let app: App;
afterEach(() => app.dispose());

async function boot(locked = false) {
  const bridge = new FakeBridge();
  if (locked) bridge.handlers["storage.list"] = ({ prefix }) => { if (prefix === "drafts/") throw new Error("locked"); };
  await bridge.start();
  const daemon = new FakeDaemon(bridge);
  app = new App(bridge);
  await app.hydrate();
  daemon.on("ping", (cmd, d) => d.reply(cmd, { type: "pong" }));
  app.start();
  await until(() => app.draftStorageState !== "loading" && app.client.status.peek() === "ready");
  return { bridge, daemon };
}

test("one unreadable boot cache cannot hide other settings, but protected reads still fail as a unit", async () => {
  const bridge = new FakeBridge();
  await bridge.start();
  bridge.storage.set("ui", JSON.stringify({ page: "settings" }));
  bridge.storage.set("settings", JSON.stringify({ theme: "tonikawa" }));
  bridge.storage.set("drafts/c1", JSON.stringify({ text: "saved", updatedAt: 1 }));
  bridge.handlers["storage.getMany"] = () => { throw Error("locked"); };
  bridge.handlers["storage.get"] = ({ key }) => { if (key === "cache/daemon") throw Error("locked"); };
  app = new App(bridge);
  await app.hydrate();
  expect(app.ui.page.peek()).toBe("settings");
  expect(app.settings.value.peek().theme).toBe("tonikawa");
  await app.drafts.load();
  expect(app.drafts.loadState.peek()).toBe("failed");
  app.drafts.set("c1", "new");
  await app.flush();
  expect(JSON.parse(bridge.storage.get("drafts/c1")!).text).toBe("saved");
  delete bridge.handlers["storage.getMany"];
  await app.drafts.load();
  expect(app.drafts.get("c1")).toBe("saved\nnew");
});

function holdFirstWrite(bridge: FakeBridge) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let writing = false;
  bridge.handlers["storage.setMany"] = async () => {
    if (writing) return;
    writing = true;
    await gate;
  };
  return { release, writing: () => writing };
}

for (const action of ["apply", "rollback"] as const) {
  test(`manual ${action} preserves deferred text until Retry`, async () => {
    const { bridge } = await boot(true);
    app.drafts.set("c1", "edit");
    const reloaded = () => bridge.calls.some((c) => c.method === "updates." + action);
    await app.updates[action]();
    expect(reloaded()).toBe(false);
    delete bridge.handlers["storage.list"];
    await app.loadDraftStorage();
    await app.updates[action]();
    expect(reloaded()).toBe(true);
    expect(JSON.parse(bridge.storage.get("drafts/c1")!).text).toBe("edit");
  });
}

for (const operation of ["set", "remove"] as const) {
  test(`automatic update retries an unconfirmed draft ${operation} before reload`, async () => {
    const { bridge } = await boot();
    app.drafts.set("c1", "edit");
    if (operation === "remove") {
      await app.flush();
      app.drafts.clear("c1");
    }
    bridge.handlers["storage.setMany"] = ({ entries }) => { if (entries["drafts/c1"]) throw new Error("full"); };
    bridge.handlers["storage.remove"] = ({ key }) => { if (key === "drafts/c1") throw new Error("full"); };
    app.updates.staged.value = { version: "v2", applyImmediately: true };
    await app.updates.apply(true);
    const reloaded = () => bridge.calls.some((c) => c.method === "updates.apply");
    expect(reloaded()).toBe(false);
    delete bridge.handlers["storage.setMany"];
    delete bridge.handlers["storage.remove"];
    await app.updates.apply(true);
    expect(reloaded()).toBe(true);
    if (operation === "remove") expect(bridge.storage.has("drafts/c1")).toBe(false);
    else expect(JSON.parse(bridge.storage.get("drafts/c1")!).text).toBe("edit");
  });
}

for (const ack of ["before", "after"] as const) {
  test(`pull back confirmed ${ack} update flush completes cannot lose queued text`, async () => {
    const { bridge, daemon } = await boot();
    daemon.push({ type: "queue_updated", messages: [
      { id: "q1", convId: "c1", source: "daemon", timing: "next-turn", createdAt: 1, text: "pull" },
    ] });
    await until(() => !!app.queueOps.entry("q1"));
    const { release, writing } = holdFirstWrite(bridge);
    app.updates.staged.value = { version: "v2", applyImmediately: true };
    const loading = app.updates.apply(true);
    await until(writing);
    const pulling = app.queueOps.pullBack(app.queueOps.entry("q1")!);
    await until(() => daemon.types().includes("unqueue_message"));
    const confirm = async () => {
      daemon.reply(daemon.received.find((c) => c.type === "unqueue_message")!, { type: "ack" });
      expect(await pulling).toBe(true);
    };
    if (ack === "before") await confirm();
    release();
    await loading;
    const applied = () => bridge.calls.some((c) => c.method === "updates.apply");
    expect(applied() && !bridge.storage.has("drafts/c1")).toBe(false);
    if (ack === "after") await confirm();
    if (!applied()) await app.updates.apply(true);
    expect(applied()).toBe(true);
    expect(JSON.parse(bridge.storage.get("drafts/c1")!).text).toBe("pull");
  });
}

test("an unattended update waits for an aside's receipt and for any private draft", async () => {
  const { bridge, daemon } = await boot();
  const applied = () => bridge.calls.some(c => c.method === "updates.apply");
  const btw = app.ops.btw;
  const query = "private aside";
  expect(btw.ask("c1", query)).toBeNull();
  await app.client.probe();
  app.updates.staged.value = { version: "v2", applyImmediately: true };
  await app.updates.apply(true);
  expect(applied()).toBe(false);
  const cmd = daemon.received.find(c => c.type === "btw_query")!;
  daemon.reply(cmd, { type: "btw_mutation_settled", convId: "c1", mutation: "start", sessionId: cmd.sessionId, refusal: "Declined" });
  await app.client.probe();
  expect(btw.replay.size).toBe(0);
  expect(btw.draft("c1").peek()).toBe(query);
  await app.updates.apply(true);
  expect(applied()).toBe(false);
  expect([...bridge.storage.values()].some(value => value.includes(query))).toBe(false);
  btw.draft("c1").value = "";
  await app.updates.apply(true);
  expect(applied()).toBe(true);
});

test("a second background flush cannot be overwritten by a slow first save", async () => {
  const { bridge } = await boot();
  const { release, writing } = holdFirstWrite(bridge);
  app.drafts.set("c1", "first");
  bridge.emit({ type: "app.state", state: "background" });
  await until(writing);
  bridge.emit({ type: "app.state", state: "active" });
  app.drafts.set("c1", "second");
  bridge.emit({ type: "app.state", state: "background" });
  await app.client.probe();
  release();
  await app.flush();
  await until(() => bridge.storage.has("drafts/c1"));
  expect(JSON.parse(bridge.storage.get("drafts/c1")!).text).toBe("second");
});

test("an in-flight debounce cannot overwrite a newer edit or let reload finish early", async () => {
  const { bridge } = await boot();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let writing = false;
  bridge.handlers["storage.set"] = async ({ key }) => {
    if (key !== "drafts/c1") return;
    writing = true;
    await gate;
  };
  app.drafts.set("c1", "first");
  await until(() => writing);
  app.drafts.set("c1", "second");
  const updating = app.updates.apply();
  await app.client.probe();
  const applied = () => bridge.calls.some((c) => c.method === "updates.apply");
  expect(applied()).toBe(false);
  release();
  await updating;
  expect(applied()).toBe(true);
  expect(JSON.parse(bridge.storage.get("drafts/c1")!).text).toBe("second");
});

test("automatic reload waits for a photo import after changing drafts", async () => {
  const { bridge } = await boot();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  bridge.handlers["media.pickPhotos"] = () => gate;
  app.openConversation(null, { folderId: "first" });
  const importing = app.attachments.import("draft:first", "photos");
  app.openConversation(null, { folderId: "another" });
  app.updates.staged.value = { version: "v2", applyImmediately: true };
  await app.updates.apply(true);
  const applied = () => bridge.calls.some((c) => c.method === "updates.apply");
  const early = applied();
  release();
  expect(await importing).toBe(1);
  expect(early).toBe(false);
  await app.updates.apply(true);
  expect(applied()).toBe(true);
  expect(JSON.parse(bridge.storage.get("attachments/draft_first")!).items).toHaveLength(1);
});

test("pagehide dispatches new edits synchronously even when the last write is unconfirmed", async () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "window");
  const page = new EventTarget();
  Object.defineProperty(globalThis, "window", { configurable: true, value: page });
  try {
    const { bridge } = await boot();
    const { release, writing } = holdFirstWrite(bridge);
    app.drafts.set("c1", "first");
    const first = app.flush();
    await until(writing);
    app.drafts.set("c1", "last");
    page.dispatchEvent(new Event("pagehide"));
    const writes = bridge.calls.filter((c) => c.method === "storage.setMany")
      .map((c) => (c.params as { entries: Record<string, string> }).entries["drafts/c1"])
      .filter((s) => !!s).map((s) => JSON.parse(s!).text);
    release();
    await first;
    expect(writes).toEqual(["first", "last"]);
  } finally {
    app.dispose();
    if (original) Object.defineProperty(globalThis, "window", original);
    else Reflect.deleteProperty(globalThis, "window");
  }
});

test("a browser paste in another draft blocks reload until its FileReader finishes", async () => {
  const { bridge } = await boot();
  const reading = app.attachments.importingFor("c1");
  reading.value++;
  app.updates.staged.value = { version: "v2", applyImmediately: true };
  await app.updates.apply(true);
  const applied = () => bridge.calls.some((c) => c.method === "updates.apply");
  expect(applied()).toBe(false);
  reading.value--;
  await app.updates.apply(true);
  expect(applied()).toBe(true);
});

test("unqueue dispatches the only copy of text and photos without waiting for a debounce timer", async () => {
  const { bridge, daemon } = await boot();
  const image = { mediaType: "image/png" as const, sizeBytes: 3, base64: "AQID" };
  const q = { id: "q1", convId: "c1", source: "daemon" as const, timing: "next-turn" as const, createdAt: 1, text: "pull", images: [image] };
  app.handleEvent({ type: "queue_updated", messages: [q] });
  daemon.on("unqueue_message", (cmd, d) => d.reply(cmd, { type: "ack" }));
  expect(await app.queueOps.pullBack(q)).toBe(true);
  const restored = new App(bridge);
  try {
    await restored.loadDraftStorage();
    expect(restored.drafts.get("c1")).toBe("pull");
    expect(restored.attachments.get("c1")).toMatchObject([image]);
  } finally {
    restored.dispose();
  }
});

test("unqueue confirmed after backgrounding saves the pulled caption together with its image", async () => {
  const { bridge, daemon } = await boot();
  const image = { mediaType: "image/png" as const, sizeBytes: 3, base64: "AQID" };
  const q = { id: "q1", convId: "c1", source: "daemon" as const, timing: "next-turn" as const, createdAt: 1, text: "pull", images: [image] };
  app.handleEvent({ type: "queue_updated", messages: [q] });
  const pulling = app.queueOps.pullBack(q);
  await until(() => daemon.types().includes("unqueue_message"));
  bridge.emit({ type: "app.state", state: "background" });
  await until(() => app.appState.peek() === "background" && !app.persist.hasPendingDrafts);
  daemon.reply(daemon.received.find(c => c.type === "unqueue_message")!, { type: "ack" });
  expect(await pulling).toBe(true);
  // WKWebView may suspend timers now. Both writes must already be dispatched.
  expect(bridge.storage.has("attachments/c1")).toBe(true);
  expect(bridge.storage.has("drafts/c1")).toBe(true);
  expect(JSON.parse(bridge.storage.get("drafts/c1")!).text).toBe("pull");
});

test("a refusal arriving after the background flush keeps the caption beside its photo", async () => {
  const { bridge, daemon } = await boot();
  app.openConversation("c1");
  app.drafts.set("c1", "bus");
  app.attachments.set("c1", [{ id: "a", kind: "image", name: "a.png", mediaType: "image/png", sizeBytes: 3, base64: "AQID" }]);
  const sending = app.submit("bus");
  await until(() => daemon.types().includes("send_message"));
  bridge.emit({ type: "app.state", state: "background" });
  await until(() => app.appState.peek() === "background" && !app.persist.hasPendingDrafts);
  daemon.reply(daemon.received.find(c => c.type === "send_message")!, { type: "error", message: "no" });
  expect(await sending).toBe(false);
  expect(bridge.storage.has("attachments/c1")).toBe(true);
  expect(bridge.storage.has("drafts/c1")).toBe(true);
  expect(JSON.parse(bridge.storage.get("drafts/c1")!).text).toBe("bus");
});

test("a background new-chat acknowledgement removes only the consumed draft options before suspension", async () => {
  const { bridge, daemon } = await boot();
  app.openConversation(null);
  app.generation.setDraftConfig(app.currentDraftId(), { effort: "low" });
  const sending = app.submit("bus /queue 5m");
  await until(() => daemon.types().includes("queue_message"));
  bridge.emit({ type: "app.state", state: "background" });
  await until(() => app.appState.peek() === "background" && !app.persist.hasPendingDrafts);
  expect(bridge.storage.has("draftcfg/draft.root")).toBe(true);
  daemon.reply(daemon.received.find(c => c.type === "queue_message")!, { type: "ack" });
  expect(await sending).toBe(true);
  expect(bridge.storage.has("draftcfg/draft.root")).toBe(false);
});

test("a slow rollback cannot be overtaken by an Update ready tap", async () => {
  const { bridge } = await boot();
  app.ui.composerFocused.value = true;
  app.updates.staged.value = { version: "next" };
  const { release, writing } = holdFirstWrite(bridge);
  const rollback = app.updates.rollback();
  await until(writing);
  const offered = app.updates.chipVisible.peek();
  // A tap from a still-mounted chip might also arrive before the repaint.
  const apply = app.updates.apply();
  release();
  await Promise.all([rollback, apply]);
  const reloads = bridge.calls.map(c => c.method).filter(m => m === "updates.rollback" || m === "updates.apply");
  expect({ offered, reloads }).toEqual({ offered: false, reloads: ["updates.rollback"] });
});

test("a late check cannot clear an in-flight reload and let a second tap through", async () => {
  const { bridge } = await boot();
  app.ui.composerFocused.value = true;
  app.updates.staged.value = { version: "next" };
  let reply!: () => void;
  bridge.handlers["updates.check"] = () => new Promise<void>(resolve => { reply = resolve; });
  const checking = app.updates.check();
  await until(() => !!reply);
  const offered = app.updates.chipVisible.peek();
  await app.updates.apply();
  reply();
  await checking;
  await app.updates.apply();
  expect(bridge.calls.filter(c => c.method === "updates.apply")).toHaveLength(1);
  expect(offered).toBe(false);
});

test("a stale rollback confirmation cannot start a second reload during Apply", async () => {
  const { bridge } = await boot();
  const { release, writing } = holdFirstWrite(bridge);
  const applying = app.updates.apply();
  await until(writing);
  const rollback = app.updates.rollback();
  release();
  await Promise.all([applying, rollback]);
  expect(bridge.calls.filter(c => c.method === "updates.rollback")).toHaveLength(0);
  expect(bridge.calls.filter(c => c.method === "updates.apply")).toHaveLength(1);
});
