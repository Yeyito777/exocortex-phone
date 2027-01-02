/** Chat sends until the daemon has them: this page's, a later page's, and the ones left for him to decide. */
import { afterEach, expect, test } from "bun:test";
import { FakeBridge } from "../src/bridge/fake";
import { App } from "../src/state/app";
import type { Event } from "../src/daemon/types";
import { FakeDaemon, summary } from "./fake-daemon";
import { until } from "./helpers";
import { PROVIDERS } from "./providers";

let running: App | null = null;
afterEach(() => { running?.dispose(); running = null; });
const quote = { id: "original", author: "agent" as const, excerpt: "Which one?", at: 1 };
const image = { kind: "image" as const, id: "photo", name: "plot.png", mediaType: "image/png" as const, sizeBytes: 3, base64: "AQID" };
const file = { kind: "file" as const, id: "doc", name: "note.txt", sizeBytes: 3, truncated: false, text: "abc" };
const rows = [summary("c1", { ownerChat: true }), summary("c2", { ownerChat: true })];

async function phone(saved?: ReadonlyMap<string, string>, fingerprint = "SHA256:fake", setup?: (bridge: FakeBridge) => void) {
  const bridge = new FakeBridge();
  if (saved) for (const [key, value] of saved) bridge.storage.set(key, value);
  bridge.ssh.hostKeyFingerprint = fingerprint;
  setup?.(bridge);
  await bridge.start();
  const daemon = new FakeDaemon(bridge);
  daemon.on("ping", (cmd, d) => {
    d.reply(cmd, { type: "pong", directSendIds: true });
    if (cmd.type === "ping" && cmd.updateStatusOnly) return;
    d.push({ type: "conversations_list", conversations: rows, folders: [] }, { type: "queue_updated", messages: [] },
      { type: "tools_available", providers: [], tools: [{ name: "send_user_message" }] } as unknown as Event);
  });
  daemon.on("load_conversation", (cmd, d) => {
    if (cmd.type === "load_conversation") d.reply(cmd, {
      type: "conversation_loaded", convId: cmd.convId, provider: "anthropic", model: "m", effort: "low", fastMode: false,
      entries: [], contextTokens: 0, toolOutputsIncluded: false,
    });
  });
  const app = running = new App(bridge);
  await app.hydrate();
  app.start();
  await until(() => app.client.status.peek() === "ready" && app.sidebar.conversations.peek().has("c1") && app.draftStorageState !== "loading");
  app.openConversation("c1");
  await until(() => !!app.transcripts.peek("c1")?.current.loaded);
  app.setView("chat");
  async function close() {
    await app.flush("pagehide");
    const saved = new Map(bridge.storage);
    app.dispose();
    running = null;
    return saved;
  }
  return { app, daemon, bridge, close };
}

/** The same phone, opened days later: sends this old wait for him instead of going by themselves. */
function aged(saved: ReadonlyMap<string, string>): Map<string, string> {
  return new Map([...saved].map(([key, value]) => {
    if (!key.startsWith("chat/heldSends/")) return [key, value];
    const row = JSON.parse(value);
    return [key, JSON.stringify(row.at ? { ...row, at: row.at - 2 * 24 * 60 * 60_000 } : row)];
  }));
}

/** What a send command is known by on the daemon. */
const identity = (c: { type: string; queueId?: string; directSendId?: string; startedAt?: number }) =>
  c.type === "queue_message" ? { queueId: c.queueId } : { directSendId: c.directSendId, startedAt: c.startedAt };

const transmissions = (d: FakeDaemon) => d.received.filter(c => c.type === "send_message" || c.type === "queue_message");

async function interruptedCreation(handed: boolean) {
  const first = await phone();
  const { app, bridge, daemon } = first;
  app.openConversation(null, { folderId: "work" });
  const root = app.currentDraftId();
  app.drafts.set(root, "start");
  app.attachments.set(root, [image]);
  await app.flush();
  const gate = Promise.withResolvers<void>();
  if (!handed) {
    let blocked = false;
    bridge.handlers["channel.write"] = async ({ data }) => {
      if (!blocked && JSON.parse(data).type === "ping") { blocked = true; await gate.promise; }
    };
    void app.client.probe().catch(() => {});
    await until(() => blocked);
  }
  const opening = app.submit("start");
  const id = app.currentDraftId();
  expect(id).not.toBe(root);
  if (handed) await until(() => daemon.types().includes("new_conversation"));
  app.drafts.set(id, "follow");
  app.attachments.set(id, [file]);
  const follow = app.submit("follow");
  app.drafts.set(id, "still typing");
  app.attachments.set(id, [{ ...image, id: "latest", base64: "BAUG" }]);
  app.openConversation(null, { folderId: "work" });
  app.drafts.set(root, "different draft");
  const saved = await first.close();
  gate.resolve();
  await Promise.all([opening, follow]);
  expect(daemon.types().includes("new_conversation")).toBe(handed);
  expect(transmissions(daemon)).toEqual([]);
  return { saved, id, root };
}

for (const handed of [false, true]) {
  test(`interrupted new Chat ${handed ? "after" : "before"} handoff preserves every message and the provisional draft`, async () => {
    const { saved, id, root } = await interruptedCreation(handed);
    expect(saved.has("drafts/" + id)).toBe(false);
    expect(saved.has("attachments/" + id)).toBe(false);
    const other = await phone(saved, "SHA256:different");
    expect(other.app.chatRecovery.rows.peek()).toEqual([]);
    const { app, daemon } = await phone(await other.close());
    const rows = app.chatRecovery.rows.peek();
    expect(rows.map(row => row.original ?? row.text)).toEqual(["start", "follow", "still typing"]);
    expect(rows.map(row => row.creation?.draftId)).toEqual([root, root, root]);
    expect(rows.map(row => row.attachments[0]?.id)).toEqual(["photo", "doc", "latest"]);
    expect(rows.map(row => !!row.unconfirmed)).toEqual([true, false, false]);
    app.openConversation(null);
    await app.chatRecovery.returnToDraft(rows[1]!);
    expect(app.drafts.get(app.currentDraftId())).toBe("");
    app.openConversation(null, { folderId: "work" });
    await expect(app.chatRecovery.returnToDraft(rows[1]!)).rejects.toThrow("Finish or clear");
    expect(app.drafts.get(root)).toBe("different draft");
    app.drafts.clear(root);
    await app.chatRecovery.returnToDraft(rows[1]!);
    expect(app.drafts.get(root)).toBe("follow");
    expect(app.attachments.get(root)).toEqual([file]);
    expect(app.chatRecovery.rows.peek().map(row => row.text)).toEqual(["start", "still typing"]);
    expect(daemon.types()).not.toContain("new_conversation");
    expect(transmissions(daemon)).toEqual([]);
  });
}

test("a claimed provisional id alone, a different prompt or incomplete image cannot adopt a new Chat", async () => {
  const { saved, id } = await interruptedCreation(true);
  const { app, daemon, close } = await phone(saved);
  const kept = () => app.chatRecovery.rows.peek();
  const startedAt = kept()[0]!.at;
  app.handleEvent({ type: "conversation_updated", summary: summary(id, { ownerChat: true }) });
  const history = (text: string, base64: string, at = startedAt, offset = 0) => app.handleEvent({
    type: "history_updated", convId: id, historyStartUserIndex: offset, historyStartIndex: offset, contextTokens: 1, toolOutputsIncluded: false,
    entries: [{ type: "user", text, images: [{ ...image, base64 }], metadata: { startedAt: at, endedAt: at, tokens: 0, model: "m" } }],
  });
  history("independent", image.base64);
  history("start", "BAUG");
  history("start", "");
  history("start", image.base64, startedAt + 1);
  history("start", image.base64, startedAt, 1);
  expect(kept()).toHaveLength(3);
  expect(kept().every(row => row.creation)).toBe(true);
  expect(app.drafts.get(id)).toBe("");
  expect(app.attachments.get(id)).toEqual([]);
  history("start", image.base64);
  expect(kept().map(row => row.original ?? row.text)).toEqual(["follow", "still typing"]);
  expect(kept().every(row => row.convId === id && !row.creation)).toBe(true);
  expect(transmissions(daemon)).toEqual([]);
  const cold = await phone(await close());
  expect(cold.app.chatRecovery.rows.peek().map(row => row.convId)).toEqual([id, id]);
  expect(cold.app.chatRecovery.rows.peek().every(row => !row.creation)).toBe(true);
});

for (const refusal of [true, false]) {
  test(`a delayed creation save ${refusal ? "refuses before handoff" : "delivers each accepted prompt once"}`, async () => {
    const { app, daemon, bridge, close } = await phone();
    app.openConversation(null);
    const root = app.currentDraftId();
    app.drafts.set(root, "start");
    app.attachments.set(root, [image]);
    await app.flush();
    let saving = false;
    const gate = Promise.withResolvers<void>();
    bridge.handlers["storage.set"] = async ({ key, value }) => {
      if (key.startsWith("chat/heldSends/") && JSON.parse(value).text === "start" && !saving) {
        saving = true;
        await gate.promise;
        if (refusal) throw Error("locked");
      }
    };
    daemon.on("new_conversation", (cmd, d) => {
      if (cmd.type === "new_conversation") d.reply(cmd, { type: "conversation_created", convId: cmd.convId!,
        provider: "anthropic", model: "m", effort: "low", fastMode: false });
    });
    daemon.on("queue_message", (cmd, d) => d.reply(cmd, { type: "ack" }));
    const first = app.submit("start");
    const id = app.currentDraftId();
    await until(() => saving);
    const next = app.submit("second");
    app.drafts.set(id, "typing");
    await app.client.probe();
    expect(daemon.types()).not.toContain("new_conversation");
    gate.resolve();
    expect(await Promise.all([first, next])).toEqual([!refusal, !refusal]);
    expect(transmissions(daemon).map(c => c.text)).toEqual(refusal ? [] : ["second"]);
    expect(daemon.types().filter(t => t === "new_conversation")).toHaveLength(refusal ? 0 : 1);
    await app.flush();
    const cold = await phone(await close());
    expect(cold.app.chatRecovery.rows.peek()).toEqual([]);
    expect(cold.app.drafts.get(refusal ? root : id)).toBe(refusal ? "start\nsecond\ntyping" : "typing");
    if (refusal) expect(cold.app.attachments.get(root)).toEqual([image]);
    expect(transmissions(cold.daemon)).toEqual([]);
  });
}

const protectedEntries = {
  "drafts/c1": { text: "saved", updatedAt: 1 },
  "draftcfg/draft.first": { schemaVersion: 2, model: "m", effort: "medium" },
  "attachments/c1": { v: 1, draftId: "c1", items: [image] },
  "voice/c1": { v: 1, draftId: "c1", segments: [{ recordingId: "old", sizeBytes: 3, mimeType: "audio/wav", durationMs: 20, createdAt: 1 }] },
  "chat/failedSends": [{ convId: "c2", text: "earlier", id: "a", at: 1, reason: "old", restored: false }],
};
for (const [key, saved] of Object.entries(protectedEntries)) {
  const forms = ["truncated", "invalid"];
  if (key === "chat/failedSends") forms.push("damaged row");
  for (const form of forms) {
    test(`a ${form} read of ${key} cannot authorize overwriting it`, async () => {
      const raw = JSON.stringify(saved);
      const unreadable = form === "truncated" ? raw.slice(0, -1)
        : form === "damaged row" ? '[{"id":"a","at":1,"convId":"c2"}]'
        : JSON.stringify("draftId" in saved ? { ...saved, draftId: "c2" } : null);
      const { app, daemon, bridge } = await phone(new Map([[key, raw]]), "SHA256:fake", b => {
        b.handlers["storage.getMany"] = ({ keys }) => {
          if (keys.includes(key)) return Object.fromEntries(keys.map((name: string) =>
            [name, name === key ? unreadable : b.storage.get(name) ?? null]));
        };
      });
      if (key === "drafts/c1") app.drafts.set("c1", "new");
      if (key === "draftcfg/draft.first") app.generation.patchDraftConfig("draft:first", { effort: "low" });
      if (key === "attachments/c1") app.attachments.set("c1", [file]);
      if (key === "voice/c1") await app.voice.start("c1");
      if (key === "chat/failedSends") {
        daemon.on("send_message", (cmd, d) => d.reply(cmd, { type: "error", message: "refused" }));
        await app.submit("new");
      }
      await app.flush();
      expect(bridge.storage.get(key)).toBe(raw);
      delete bridge.handlers["storage.getMany"];
      if (key === "voice/c1") {
        await app.voice.load();
        expect(app.voice.savedFor("c1")?.segments[0]?.recordingId).toBe("old");
      } else {
        expect(app.draftStorageState).toBe("failed");
        await app.loadDraftStorage();
        expect(app.draftStorageState).toBe("ok");
        if (key === "drafts/c1") expect(app.drafts.get("c1")).toBe("saved\nnew");
        if (key === "attachments/c1") expect(app.attachments.get("c1")).toEqual([image, file]);
        if (key === "draftcfg/draft.first") expect(app.generation.draftConfig("draft:first")).toMatchObject({ model: "m", effort: "low" });
        if (key === "chat/failedSends") expect(app.failedSends.peek().map(f => f.text)).toEqual(["earlier", "new"]);
      }
    });
  }
}

for (const prefix of ["voice", "attachments"] as const) {
  test(`a malformed ${prefix} item cannot prevent other drafts from loading`, async () => {
    const bridge = new FakeBridge();
    await bridge.start();
    const key = prefix + "/c1";
    const field = prefix === "voice" ? "segments" : "items";
    bridge.storage.set(key, JSON.stringify({ v: 1, draftId: "c1", [field]: [null] }));
    bridge.storage.set(prefix + "/c2", JSON.stringify({ v: 1, draftId: "c2",
      [field]: [prefix === "voice" ? { recordingId: "saved" } : image] }));
    const app = running = new App(bridge);
    await app[prefix].load();
    if (prefix === "voice") expect(app.voice.savedFor("c2")?.segments[0]?.recordingId).toBe("saved");
    else expect(app.attachments.get("c2")).toEqual([image]);
  });
}

for (const prefix of ["drafts/", "attachments/"]) {
  test(`a broken ${prefix} file blocks only its own pullback, with a narrow retry`, async () => {
    const saved = new Map([
      [prefix + "c1", "{"],
      ["drafts/c2", JSON.stringify({ text: "ordinary", updatedAt: 1 })],
      ["attachments/c2", JSON.stringify({ v: 1, draftId: "c2", items: [image] })],
    ]);
    const { app, daemon, bridge } = await phone(saved);
    expect(app.drafts.get("c2")).toBe("ordinary");
    expect(app.attachments.get("c2")).toEqual([image]);
    app.drafts.clear("c2");
    app.attachments.clear("c2");
    await app.loadDraftStorage();
    expect(app.drafts.get("c2")).toBe("");
    expect(app.attachments.get("c2")).toEqual([]);
    const items = ["c1", "c2"].map(convId => ({
      id: "queue-" + convId, convId, text: "queued", createdAt: 1, timing: "next-turn" as const, source: "daemon" as const,
    }));
    app.handleEvent({ type: "queue_updated", messages: items });
    daemon.on("unqueue_message", (cmd, d) => d.reply(cmd, { type: "ack" }));
    expect(await app.queueOps.pullBack(items[1]!)).toBe(true);
    expect(await app.queueOps.pullBack(items[0]!)).toBe(false);
    expect(daemon.types().filter(t => t === "unqueue_message")).toHaveLength(1);
    await app.flush();
    expect(JSON.parse(bridge.storage.get("drafts/c2")!).text).toBe("queued");
    expect(bridge.storage.get(prefix + "c1")).toBe("{");
    expect(bridge.storage.has("attachments/c2")).toBe(false);
    bridge.storage.delete(prefix + "c1");
    await app.loadDraftStorage();
    expect(app.draftStorageState).toBe("ok");
    expect(await app.queueOps.pullBack(items[0]!)).toBe(true);
  });
}

test("an unreadable voice manifest and draft settings leave another chat usable", async () => {
  const { app, bridge, daemon } = await phone(new Map([["voice/c1", "{"], ["draftcfg/draft.first", "{"]]));
  app.generation.patchDraftConfig("draft:first", { effort: "low" });
  app.generation.patchDraftConfig("draft:second", { effort: "medium" });
  await app.voice.start("c1");
  expect(app.voice.busy).toBe(false);
  daemon.on("transcribe_audio", (cmd, d) => d.reply(cmd, { type: "transcription_result", text: "spoken" }));
  app.openConversation("c2");
  await until(() => !!app.transcripts.peek("c2")?.current.loaded);
  await app.voice.start("c2");
  await app.voice.finish("c2");
  await app.flush();
  expect(bridge.storage.get("voice/c1")).toBe("{");
  expect(JSON.parse(bridge.storage.get("drafts/c2")!).text).toBe("spoken");
  expect(bridge.storage.get("draftcfg/draft.first")).toBe("{");
  expect(JSON.parse(bridge.storage.get("draftcfg/draft.second")!).effort).toBe("medium");
  bridge.storage.set("draftcfg/draft.first", JSON.stringify({ schemaVersion: 2, model: "m", effort: "medium" }));
  await app.loadDraftStorage();
  expect(app.generation.draftConfig("draft:first")).toMatchObject({ model: "m", effort: "low" });
});

const copies = (b: FakeBridge) => [...b.storage.keys()].filter(k => k.startsWith("chat/heldSends/"));

async function readyChat(queued: boolean) {
  const first = await phone();
  const { app } = first;
  app.sidebar.upsert(summary("c1", { ownerChat: true, streaming: queued }));
  app.drafts.set("c1", "dictated");
  app.attachments.set("c1", [image, file]);
  app.chatReplies.value = new Map([["c1", quote]]);
  await app.flush();
  return first;
}

const modified = "dictated /effort medium";

async function submittingModifier() {
  const first = await readyChat(false);
  const { app, daemon } = first;
  app.daemon.providers.value = PROVIDERS;
  app.drafts.set("c1", modified);
  await app.flush();
  const submit = app.submit(modified);
  await until(() => daemon.types().includes("set_effort"));
  return { ...first, submit, setting: daemon.received.find(cmd => cmd.type === "set_effort")! };
}

for (const newer of ["photo", "quote", "voice"] as const) {
  test(`a newer ${newer} owns the composer before any text when a modifier is refused`, async () => {
    const { app, daemon, setting, submit } = await submittingModifier();
    const next = { ...image, id: "new" };
    if (newer === "photo") app.attachments.set("c1", [next]);
    if (newer === "quote") app.restoreReply("c1", { ...quote, id: "new" });
    if (newer === "voice") await app.voice.start("c1");
    daemon.reply(setting, { type: "error", message: "refused" });
    expect(await submit).toBe(false);
    expect(app.drafts.get("c1")).toBe("");
    expect(app.chatReplies.peek().get("c1")?.id).toBe(newer === "quote" ? "new" : undefined);
    expect(app.attachments.get("c1")).toEqual(newer === "photo" ? [next] : []);
    const kept = app.chatRecovery.rows.peek()[0]!;
    expect(kept.original).toBe(modified);
    expect(kept.unconfirmed).toBeUndefined();
    if (newer === "voice") await app.voice.cancel("c1");
    if (newer === "quote") app.clearReply("c1");
    if (newer === "photo") app.attachments.clear("c1");
    await app.chatRecovery.returnToDraft(kept);
    expect(app.drafts.get("c1")).toBe(modified);
    expect(app.chatReplies.peek().get("c1")).toEqual(quote);
    expect(app.attachments.get("c1")).toEqual([image, file]);
    expect(transmissions(daemon)).toEqual([]);
    expect(daemon.types().filter(t => t === "set_effort")).toHaveLength(1);
  });
}

test("a refused modifier preserves a newer unrelated quote, caption and photo", async () => {
  const { app, daemon, setting, submit, close } = await submittingModifier();
  app.drafts.set("c1", "next");
  const newer = { ...image, id: "newer", base64: "BAUG" };
  app.attachments.set("c1", [newer]);
  const target = { ...quote, id: "another" };
  app.restoreReply("c1", target);
  daemon.reply(setting, { type: "error", message: "refused" });
  expect(await submit).toBe(false);
  expect(app.chatReplies.peek().get("c1")).toEqual(target);
  expect(app.drafts.get("c1")).toBe("next");
  expect(app.attachments.get("c1")).toEqual([newer]);
  expect(transmissions(daemon)).toEqual([]);
  expect(app.chatRecovery.rows.peek()).toHaveLength(1);
  expect(app.chatRecovery.rows.peek()[0]?.unconfirmed).toBeUndefined();
  const cold = await phone(await close());
  expect(cold.app.chatRecovery.rows.peek()).toMatchObject([{ original: modified, attachments: [image, file], replyTo: quote }]);
  expect(cold.app.chatRecovery.rows.peek()[0]?.unconfirmed).toBeUndefined();
  expect(cold.app.drafts.get("c1")).toBe("next");
  expect(cold.app.attachments.get("c1")).toEqual([newer]);
});

test("a prepared Chat held after sign-out follows later reconnect once and does not repeat settings", async () => {
  const { app, bridge, daemon, setting, submit } = await submittingModifier();
  app.daemon.authByProvider.value = { anthropic: false };
  daemon.reply(setting, { type: "ack" });
  expect(await submit).toBe(true);
  expect(transmissions(daemon)).toEqual([]);
  bridge.dropSSH();
  await until(() => app.client.status.peek() === "offline");
  daemon.on("send_message", (cmd, d) => d.reply(cmd, { type: "ack" }));
  bridge.setSSH({ state: "connected" });
  await until(() => app.client.status.peek() === "ready");
  app.daemon.authByProvider.value = { anthropic: true };
  await until(() => app.heldSends.peek().length === 0);
  await app.client.probe();
  expect(transmissions(daemon)).toMatchObject([{ convId: "c1", replyTo: quote.id }]);
  expect(daemon.types().filter(t => t === "set_effort")).toHaveLength(1);
  expect(app.failedSends.peek()).toEqual([]);
});

test("a refused backup behind a modifier cannot let the next tap overtake it", async () => {
  const { app, bridge, daemon, setting, submit } = await submittingModifier();
  for (const method of ["send_message", "queue_message"]) daemon.on(method, (cmd, d) => d.reply(cmd, { type: "ack" }));
  let refused = false;
  bridge.handlers["storage.set"] = ({ key, value }) => {
    if (key.startsWith("chat/heldSends/") && JSON.parse(value).text === "second") {
      refused = true;
      throw Error("locked");
    }
  };
  const second = app.submit("second");
  const third = app.submit("third");
  await until(() => refused);
  await app.client.probe();
  expect(transmissions(daemon)).toEqual([]);
  daemon.reply(setting, { type: "ack" });
  expect(await Promise.all([submit, second, third])).toEqual([true, false, true]);
  expect(transmissions(daemon).map(c => c.text.split("\n")[0])).toEqual(["dictated", "third"]);
  expect(app.drafts.get("c1")).toBe("second");
});

test("relaunch during a modifier keeps both the original Chat and newer work without applying or sending either", async () => {
  const { app, daemon, close, submit } = await submittingModifier();
  app.drafts.set("c1", "newer");
  app.attachments.set("c1", [{ ...image, id: "new" }]);
  const saved = await close();
  await submit;
  expect(transmissions(daemon)).toEqual([]);
  const cold = await phone(saved);
  expect(cold.app.chatRecovery.rows.peek()).toMatchObject([{ original: modified, replyTo: quote, attachments: [image, file] }]);
  expect(cold.app.drafts.get("c1")).toBe("newer");
  expect(cold.app.attachments.get("c1").map(a => a.id)).toEqual(["new"]);
  expect(transmissions(cold.daemon)).toEqual([]);
  expect(cold.daemon.types()).not.toContain("set_effort");
});

test("a pending modifier holds only later taps in that same Chat", async () => {
  const { app, daemon, submit, setting } = await submittingModifier();
  for (const method of ["send_message", "queue_message"]) daemon.on(method, (cmd, d) => d.reply(cmd, { type: "ack" }));
  const second = app.submit("second");
  app.openConversation("c2");
  app.setView("chat");
  expect(await app.submit("other")).toBe(true);
  expect(transmissions(daemon)).toMatchObject([{ convId: "c2", text: "other" }]);
  daemon.reply(setting, { type: "ack" });
  expect(await Promise.all([submit, second])).toEqual([true, true]);
  expect(transmissions(daemon).map(c => c.text.split("\n")[0])).toEqual(["other", "dictated", "second"]);
  expect(transmissions(daemon)[1]).toMatchObject({ convId: "c1", type: "send_message", replyTo: quote.id });
  expect(transmissions(daemon)[2]).toMatchObject({ convId: "c1", type: "queue_message" });
});

for (const queued of [false, true]) {
  test(`one saved Chat copy covers a modifier followed by a ${queued ? "queue" : "direct"} receipt`, async () => {
    const { app, bridge, daemon, submit, setting, close } = await submittingModifier();
    expect(copies(bridge)).toHaveLength(1);
    const stored = bridge.storage.get(copies(bridge)[0]!);
    app.sidebar.upsert(summary("c1", { ownerChat: true, streaming: queued }));
    daemon.reply(setting, { type: "ack" });
    await until(() => transmissions(daemon).length > 0);
    const cmd = transmissions(daemon)[0]!;
    expect(cmd.type).toBe(queued ? "queue_message" : "send_message");
    expect(bridge.storage.get(copies(bridge)[0]!)).toBe(stored);
    const saved = await close();
    await submit;
    const cold = await phone(saved);
    const proof = cmd.type === "queue_message" ? { queueId: cmd.queueId } : { directSendId: cmd.directSendId };
    const at = cmd.type === "send_message" ? cmd.startedAt! : 10;
    cold.app.handleEvent({ type: "user_message", convId: "c2", startedAt: at, text: cmd.text, ...proof });
    expect(cold.app.chatRecovery.rows.peek()).toHaveLength(1);
    cold.app.handleEvent({ type: "user_message", convId: "c1", startedAt: at, text: cmd.text, ...proof });
    expect(cold.app.chatRecovery.rows.peek()).toEqual([]);
    expect(transmissions(cold.daemon)).toEqual([]);
    expect(cold.daemon.types()).not.toContain("set_effort");
  });
}

for (const change of ["refused", "lost", "different daemon", "sign-out"] as const) {
  test(`a modifier with ${change} cannot deliver Chat across a changed scope`, async () => {
    const { app, bridge, daemon, setting, submit, close } = await submittingModifier();
    if (change === "refused") daemon.reply(setting, { type: "error", message: "refused" });
    else if (change === "sign-out") {
      app.daemon.authByProvider.value = { anthropic: false };
      daemon.reply(setting, { type: "ack" });
    } else {
      bridge.dropSSH();
      if (change === "different daemon") bridge.setSSH({ state: "connected", hostKeyFingerprint: "SHA256:other" });
    }
    expect(await submit).toBe(change === "sign-out");
    expect(transmissions(daemon)).toEqual([]);
    if (change === "sign-out") expect(app.heldSends.peek()).toMatchObject([{ waitingFor: "sign-in", text: expect.stringContaining("dictated") }]);
    else if (change === "different daemon") {
      expect(app.drafts.get("c1")).toBe("");
      expect(app.attachments.get("c1")).toEqual([]);
      expect(app.chatReplies.peek().get("c1")).toBeUndefined();
      expect(app.chatRecovery.rows.peek()).toEqual([]);
    } else {
      expect(app.drafts.get("c1")).toBe(modified);
      expect(app.attachments.get("c1")).toEqual([image, file]);
      expect(app.chatReplies.peek().get("c1")).toEqual(quote);
    }
    await app.flush();
    const cold = await phone(await close());
    if (change === "sign-out" || change === "different daemon") {
      expect(cold.app.chatRecovery.rows.peek()).toMatchObject([{ original: modified, replyTo: quote, attachments: [image, file] }]);
    } else {
      expect(cold.app.chatRecovery.rows.peek()).toEqual([]);
      expect(cold.app.drafts.get("c1")).toBe(modified);
    }
    expect(transmissions(cold.daemon)).toEqual([]);
    expect(cold.daemon.types()).not.toContain("set_effort");
  });
}

for (const queued of [false, true]) {
  const kind = queued ? "queue" : "direct";
  for (const handoff of [false, true]) {
    test(`ready Chat ${kind} survives relaunch ${handoff ? "after" : "before"} handoff with newer work`, async () => {
      const first = await readyChat(queued);
      const { app, bridge, daemon } = first;
      const gate = Promise.withResolvers<void>();
      if (!handoff) {
        let blocked = false;
        bridge.handlers["channel.write"] = async ({ data }) => {
          if (!blocked && JSON.parse(data).type === "ping") { blocked = true; await gate.promise; }
        };
        void app.client.probe().catch(() => {});
        await until(() => blocked);
      }
      const pending = app.submit("dictated");
      app.drafts.set("c1", "newer");
      app.attachments.set("c1", [{ ...image, id: "newer", base64: "BAUG" }]);
      if (handoff) await until(() => transmissions(daemon).length === 1);
      const saved = await first.close();
      gate.resolve();
      await pending;
      expect(transmissions(daemon)).toHaveLength(handoff ? 1 : 0);
      const cold = await phone(saved);
      // It goes by itself, under the identity the daemon may already know.
      await until(() => transmissions(cold.daemon).length === 1);
      const again = transmissions(cold.daemon)[0]!;
      expect(again).toMatchObject({ convId: "c1", replyTo: quote.id, images: [{ base64: image.base64 }] });
      expect(again.text).toContain("dictated");
      if (handoff) expect(identity(again)).toEqual(identity(transmissions(daemon)[0]!));
      cold.daemon.reply(again, { type: "ack" });
      await until(() => !copies(cold.bridge).length);
      expect(cold.app.chatRecovery.rows.peek()).toEqual([]);
      expect(cold.app.heldSends.peek()).toEqual([]);
      expect(cold.app.drafts.get("c1")).toBe("newer");
      expect(cold.app.attachments.get("c1").map(a => a.id)).toEqual(["newer"]);
      expect(transmissions(cold.daemon)).toHaveLength(1);
    });
  }

  test(`ready Chat ${kind} paints now, then waits for one protected save before handoff`, async () => {
    const first = await readyChat(queued);
    const { app, daemon, bridge } = first;
    let writes = 0;
    const gate = Promise.withResolvers<void>();
    bridge.handlers["storage.set"] = async ({ key }) => {
      if (key.startsWith("chat/heldSends/")) { writes++; await gate.promise; }
    };
    const kind = queued ? "queue_message" : "send_message";
    daemon.on(kind, (cmd, d) => d.reply(cmd, { type: "ack" }));
    const pending = app.submit("dictated");
    try {
      if (queued) expect(app.sidebar.queue.peek()).toHaveLength(1);
      else expect(app.transcripts.get("c1").current.messages.some(m => m.kind === "user" && m.text.includes("dictated"))).toBe(true);
      await app.client.probe();
      expect(transmissions(daemon)).toHaveLength(0);
      expect(writes).toBe(1);
    } finally {
      gate.resolve();
    }
    expect(await pending).toBe(true);
    expect(transmissions(daemon)).toHaveLength(1);
  });

  for (const cleanup of ["pending", "rejected"]) {
    test(`ready Chat ${kind} ack stays final with ${cleanup} native unlink`, async () => {
      const first = await readyChat(queued);
      const { app, bridge, daemon } = first;
      const gate = Promise.withResolvers<void>();
      let tried = false;
      bridge.handlers["storage.remove"] = async ({ key }) => {
        if (key.startsWith("chat/heldSends/")) {
          tried = true;
          if (cleanup === "rejected") throw Error("locked");
          await gate.promise;
        }
      };
      daemon.on(queued ? "queue_message" : "send_message", (cmd, d) => d.reply(cmd, { type: "ack" }));
      const sent = await app.submit("dictated");
      expect(sent).toBe(true);
      let saved: Map<string, string>;
      try {
        await until(() => tried);
        saved = new Map(bridge.storage);
        expect(copies(bridge)).toHaveLength(1);
        expect(bridge.storage.get(copies(bridge)[0]!)).not.toContain("dictated");
      } finally {
        gate.resolve();
      }
      await first.close();
      const cold = await phone(saved);
      expect(cold.app.chatRecovery.rows.peek()).toEqual([]);
      expect(cold.app.draftStorageState).toBe("ok");
      expect(transmissions(cold.daemon)).toHaveLength(0);
    });
  }
}

for (const block of ["unlink", "mark", "both"] as const) {
  test(`an exact Chat receipt wins if protected cleanup refuses ${block}`, async () => {
    const first = await readyChat(false);
    const { app, bridge, daemon } = first;
    let tried = false;
    bridge.handlers["storage.set"] = ({ key, value }) => {
      if (key.startsWith("chat/heldSends/") && JSON.parse(value).retired && block !== "unlink") throw Error("locked");
    };
    bridge.handlers["storage.remove"] = ({ key }) => {
      if (key.startsWith("chat/heldSends/")) {
        tried = true;
        if (block !== "mark") throw Error("locked");
      }
    };
    daemon.on("send_message", (cmd, d) => d.reply(cmd, { type: "ack" }));
    expect(await app.submit("dictated")).toBe(true);
    await until(() => tried);
    await app.flush();
    const cmd = transmissions(daemon)[0]!;
    if (cmd.type !== "send_message") throw Error("missing direct send");
    expect(app.chatRecovery.rows.peek()).toEqual([]);
    if (block !== "both") expect(app.persist.hasPendingDrafts).toBe(false);
    const cold = await phone(await first.close());
    // The one the phone could not write down as done asks again, as itself.
    await cold.app.client.probe();
    expect(transmissions(cold.daemon).map(identity)).toEqual(block === "both" ? [identity(cmd)] : []);
    cold.daemon.push({ type: "user_message", convId: "c1", startedAt: cmd.startedAt!, directSendId: cmd.directSendId, text: cmd.text });
    await until(() => !cold.app.heldSends.peek().length && !copies(cold.bridge).length);
    expect(cold.app.chatRecovery.rows.peek()).toHaveLength(0);
  });
}

test("a delayed ready copy orders later Chat sends there while a different chat can progress", async () => {
  const { app, bridge, daemon } = await readyChat(false);
  const gate = Promise.withResolvers<void>();
  let saving = false;
  bridge.handlers["storage.set"] = async ({ key, value }) => {
    if (key.startsWith("chat/heldSends/") && JSON.parse(value).original === "dictated") {
      saving = true;
      await gate.promise;
    }
  };
  for (const method of ["queue_message", "send_message"]) daemon.on(method, (cmd, d) => d.reply(cmd, { type: "ack" }));
  const first = app.submit("dictated");
  await until(() => saving);
  const second = app.submit("same chat");
  app.openConversation("c2");
  app.setView("chat");
  const other = app.submit("other chat");
  try {
    await until(() => transmissions(daemon).length > 0);
    expect(transmissions(daemon)).toMatchObject([{ convId: "c2", text: "other chat" }]);
  } finally {
    gate.resolve();
  }
  expect(await Promise.all([first, second, other])).toEqual([true, true, true]);
  expect(transmissions(daemon).map(c => c.text.split("\n")[0])).toEqual(["other chat", "dictated", "same chat"]);
});

for (const change of ["refuse", "daemon", "sign-out", "reconnect"] as const) {
  test(`a ready Chat send rejects ${change} during protected admission without consuming newer work`, async () => {
    const first = await readyChat(false);
    const { app, bridge, daemon } = first;
    const gate = Promise.withResolvers<void>();
    let saving = false;
    bridge.handlers["storage.set"] = async ({ key, value }) => {
      if (key.startsWith("chat/heldSends/") && JSON.parse(value).attempt) {
        saving = true;
        await gate.promise;
        if (change === "refuse") throw Error("locked");
      }
    };
    const pending = app.submit("dictated");
    await until(() => saving);
    app.drafts.set("c1", "replacement");
    app.attachments.set("c1", [{ ...image, id: "replacement", base64: "BAUG" }]);
    app.restoreReply("c1", { ...quote, id: "other" });
    if (change === "sign-out") app.daemon.authByProvider.value = { anthropic: false };
    if (change === "daemon" || change === "reconnect") {
      bridge.dropSSH();
      bridge.setSSH({ state: "connected", ...(change === "daemon" && { hostKeyFingerprint: "SHA256:other" }) });
      await until(() => app.client.status.peek() === "ready");
    }
    gate.resolve();
    expect(await pending).toBe(false);
    expect(transmissions(daemon)).toEqual([]);
    expect(app.drafts.get("c1")).toBe("replacement");
    expect(app.attachments.get("c1").map(a => a.id)).toEqual(["replacement"]);
    expect(app.chatReplies.peek().get("c1")?.id).toBe("other");
    delete bridge.handlers["storage.set"];
    await app.flush();
    if (change === "daemon") {
      expect(app.failedSends.peek()).toEqual([]);
      expect(app.chatRecovery.rows.peek()).toEqual([]);
      const original = await phone(await first.close());
      expect(original.app.chatRecovery.rows.peek()).toMatchObject([{ original: "dictated", attachments: [image, file] }]);
      expect(transmissions(original.daemon)).toEqual([]);
    } else {
      expect(app.failedSends.peek()).toMatchObject([{ replyTo: quote, restored: false }]);
      const cold = await phone(await first.close());
      expect(cold.app.failedSends.peek()[0]?.images?.[0]?.base64).toBe(image.base64);
      expect(cold.app.drafts.get("c1")).toBe("replacement");
      expect(transmissions(cold.daemon)).toEqual([]);
    }
  });
}

async function waiting(why: "link" | "sign-in", multi = false) {
  const p = await phone();
  const { app, bridge } = p;
  if (why === "link") {
    bridge.dropSSH();
    await until(() => app.client.status.peek() === "offline");
  } else app.daemon.authByProvider.value = { anthropic: false };
  app.drafts.set("c1", "dictated");
  app.attachments.set("c1", [image, file]);
  app.chatReplies.value = new Map([["c1", quote]]);
  await app.flush();
  expect(await app.submit("dictated")).toBe(true);
  if (multi) {
    expect(await app.submit("second")).toBe(true);
    app.drafts.set("c1", "new typing");
    app.attachments.set("c1", [{ ...image, id: "later", base64: "BAUG" }]);
    app.openConversation("c2");
    app.setView("chat");
    app.attachments.set("c2", [{ ...image, id: "third", base64: "BwgJ" }]);
    expect(await app.submit("third")).toBe(true);
  }
  expect(app.heldSends.peek()).toHaveLength(multi ? 3 : 1);
  return p;
}

for (const why of ["link", "sign-in"] as const) {
  test(`relaunch while waiting for ${why} sends all three, in order, and leaves the draft alone`, async () => {
    const first = await waiting(why, true);
    const { app, daemon, bridge, close } = await phone(await first.close());
    await until(() => transmissions(daemon).length === 2);
    const sent = (convId: string) => transmissions(daemon).filter(c => c.convId === convId);
    expect(sent("c1")).toMatchObject([{ replyTo: quote.id, images: [{ base64: image.base64 }] }]);
    expect(sent("c1")[0]!.text).toContain("dictated");
    expect(sent("c2")).toMatchObject([{ text: "third", images: [{ base64: "BwgJ" }] }]);
    daemon.reply(sent("c1")[0]!, { type: "ack" });
    daemon.reply(sent("c2")[0]!, { type: "ack" });
    await until(() => sent("c1").length === 2);
    expect(sent("c1")[1]!.text).toBe("second");
    daemon.reply(sent("c1")[1]!, { type: "ack" });
    await until(() => !copies(bridge).length);
    expect(app.heldSends.peek()).toHaveLength(0);
    expect(app.drafts.get("c1")).toBe("new typing");
    expect(app.attachments.get("c1")).toMatchObject([{ id: "later", base64: "BAUG" }]);
    const cold = await phone(await close());
    await cold.app.client.probe();
    expect(cold.app.chatRecovery.rows.peek()).toEqual([]);
    expect(transmissions(cold.daemon)).toEqual([]);
  });

  test(`days after waiting for ${why}, all three show without being sent`, async () => {
    const first = await waiting(why, true);
    const { app, daemon, close } = await phone(aged(await first.close()));
    await app.client.probe();
    expect(app.heldSends.peek()).toHaveLength(0);
    expect(transmissions(daemon)).toEqual([]);
    const recovered = app.chatRecovery.rows.peek();
    expect(recovered).toHaveLength(3);
    expect(recovered[0]).toMatchObject({ convId: "c1", original: "dictated", replyTo: quote, attachments: [image, file] });
    expect(recovered[1]).toMatchObject({ convId: "c1", text: "second" });
    expect(recovered[2]).toMatchObject({ convId: "c2", text: "third", images: [{ base64: "BwgJ" }] });
    expect(app.drafts.get("c1")).toBe("new typing");
    expect(app.attachments.get("c1")).toMatchObject([{ id: "later", base64: "BAUG" }]);
    daemon.on("send_message", (cmd, d) => d.reply(cmd, { type: "ack" }));
    expect(await app.submit("new typing")).toBe(true);
    expect(transmissions(daemon)).toMatchObject([{ convId: "c1", text: "new typing" }]);
    const cold = await phone(await close());
    expect(cold.app.chatRecovery.rows.peek()).toEqual(recovered);
    expect(transmissions(cold.daemon)).toEqual([]);
  });
}

for (const queued of [false, true]) {
  test(`relaunch during a held ${queued ? "queue" : "direct"} handoff asks again as itself until its exact receipt`, async () => {
    const first = await waiting("sign-in", true);
    first.app.sidebar.upsert(summary("c1", { ownerChat: true, streaming: queued }));
    first.app.daemon.authByProvider.value = { anthropic: true };
    await until(() => transmissions(first.daemon).length === 2);
    const cmd = transmissions(first.daemon).find(c => c.convId === "c1")!;
    expect(cmd.type).toBe(queued ? "queue_message" : "send_message");
    const { app, daemon, bridge } = await phone(await first.close());
    await until(() => transmissions(daemon).length === 2);
    const again = transmissions(daemon).find(c => c.convId === "c1")!;
    expect(again.type).toBe(cmd.type);
    expect(identity(again)).toEqual(identity(cmd));
    const proof = cmd.type === "queue_message" ? { queueId: cmd.queueId } : { directSendId: cmd.directSendId };
    const at = cmd.type === "send_message" ? cmd.startedAt! : 10;
    const copiesFor = () => copies(bridge).filter(key => bridge.storage.get(key)!.includes("dictated"));
    app.handleEvent({ type: "user_message", convId: "c2", startedAt: at, text: cmd.text, ...proof });
    app.handleEvent({ type: "user_message", convId: "c1", startedAt: at + 1, text: cmd.text, ...(queued ? { queueId: "peer" } : proof) });
    await app.client.probe();
    expect(copiesFor()).toHaveLength(1);
    daemon.push({ type: "user_message", convId: "c1", startedAt: at, text: cmd.text, ...proof });
    await until(() => !copiesFor().length);
    await until(() => transmissions(daemon).some(c => c.text === "second"));
    expect(app.drafts.get("c1")).toBe("new typing");
  });
}

test("a dropped link sends the unanswered message again, once, and it never looks failed", async () => {
  const { app, daemon, bridge } = await phone();
  const sending = app.submit("bus");
  await until(() => transmissions(daemon).length === 1);
  bridge.dropSSH();
  expect(await sending).toBe(true);
  expect(app.heldSends.peek()).toMatchObject([{ text: "bus" }]);
  expect(app.failedSends.peek()).toEqual([]);
  expect(app.drafts.get("c1")).toBe("");
  expect(await app.submit("next")).toBe(true);
  daemon.on("send_message", (cmd, d) => d.reply(cmd, { type: "ack" }));
  daemon.on("queue_message", (cmd, d) => d.reply(cmd, { type: "ack" }));
  bridge.setSSH({ state: "connected" });
  await until(() => transmissions(daemon).length === 3);
  const [lost, again, next] = transmissions(daemon);
  expect(identity(again!)).toEqual(identity(lost!));
  expect(next!.text).toBe("next");
  await until(() => !copies(bridge).length);
  expect(app.heldSends.peek()).toEqual([]);
});

test("a chat that turned out to be busy takes the message into its queue", async () => {
  const { app, daemon, bridge } = await phone();
  daemon.on("send_message", (cmd, d) => {
    d.push({ type: "conversation_updated", summary: summary("c1", { ownerChat: true, streaming: true }) });
    d.reply(cmd, { type: "error", message: "Already streaming" });
  });
  daemon.on("queue_message", (cmd, d) => d.reply(cmd, { type: "ack" }));
  expect(await app.submit("bus")).toBe(true);
  await until(() => transmissions(daemon).some(c => c.type === "queue_message"));
  await until(() => !copies(bridge).length);
  expect(app.failedSends.peek()).toEqual([]);
  expect(app.heldSends.peek()).toEqual([]);
});

test("a different daemon with the same chat id cannot see, deliver or erase held work", async () => {
  const { app, daemon, bridge, close } = await waiting("link");
  bridge.setSSH({ state: "connected", hostKeyFingerprint: "SHA256:other" });
  await until(() => app.client.status.peek() === "ready");
  await app.client.probe();
  expect(transmissions(daemon)).toEqual([]);
  expect(app.heldSends.peek()).toHaveLength(0);
  const foreign = await phone(await close(), "SHA256:other");
  await foreign.app.client.probe();
  expect(foreign.app.heldSends.peek()).toHaveLength(0);
  expect(foreign.app.chatRecovery.rows.peek()).toHaveLength(0);
  expect(transmissions(foreign.daemon)).toEqual([]);
  const original = await phone(await foreign.close());
  await until(() => transmissions(original.daemon).length === 1);
  expect(transmissions(original.daemon)).toMatchObject([{ convId: "c1", replyTo: quote.id, images: [{ base64: image.base64 }] }]);
});

test("successful live drain retires its copy, refusal leaves one ordinary failure", async () => {
  const { app, daemon, close } = await waiting("sign-in", true);
  for (const type of ["queue_message", "send_message"]) daemon.on(type, (cmd, d) => {
    if (cmd.type === "queue_message" || cmd.type === "send_message") {
      d.reply(cmd, cmd.text === "second" ? { type: "error", message: "refused" } : { type: "ack" });
    }
  });
  app.daemon.authByProvider.value = { anthropic: true };
  await until(() => transmissions(daemon).length === 3);
  await app.client.probe();
  expect(app.failedSends.peek()).toMatchObject([{ text: "second" }]);
  const cold = await phone(await close());
  expect(cold.app.chatRecovery.rows.peek()).toEqual([]);
  expect(cold.app.failedSends.peek()).toMatchObject([{ text: "second" }]);
  expect(transmissions(cold.daemon)).toEqual([]);
});

test("return to draft protects the exact text, files and quote before retiring just that copy", async () => {
  const cold = await phone(aged(await (await waiting("link", true)).close()));
  const { app, daemon, close } = cold;
  const original = app.chatRecovery.rows.peek()[0]!;
  await expect(app.chatRecovery.returnToDraft(original)).rejects.toThrow(/draft/i);
  expect(app.drafts.get("c1")).toBe("new typing");
  app.drafts.clear("c1");
  await expect(app.chatRecovery.returnToDraft(original)).rejects.toThrow(/draft/i);
  expect(app.attachments.get("c1")).toMatchObject([{ id: "later" }]);
  app.attachments.clear("c1");
  app.chatReplies.value = new Map([["c1", { ...quote, id: "new" }]]);
  await expect(app.chatRecovery.returnToDraft(original)).rejects.toThrow(/draft/i);
  expect(app.chatReplies.peek().get("c1")?.id).toBe("new");
  app.clearReply("c1");
  await app.chatRecovery.returnToDraft(original);
  expect(app.drafts.get("c1")).toBe("dictated");
  expect(app.attachments.get("c1")).toEqual([image, file]);
  expect(app.chatReplies.peek().get("c1")).toEqual(quote);
  expect(app.chatRecovery.rows.peek().map(row => row.text)).toEqual(["second", "third"]);
  expect(transmissions(daemon)).toEqual([]);
  const again = await phone(await close());
  expect(again.app.drafts.get("c1")).toBe("dictated");
  expect(again.app.attachments.get("c1")).toEqual([image, file]);
  expect(again.app.chatReplies.peek().get("c1")).toEqual(quote);
  expect(again.app.chatRecovery.rows.peek().map(row => row.text)).toEqual(["second", "third"]);
  again.app.clearReply("c1");
  again.app.chatRecovery.dismiss(again.app.chatRecovery.rows.peek()[0]!);
  const after = await phone(await again.close());
  expect(after.app.chatReplies.peek().has("c1")).toBe(false);
  expect(after.app.chatRecovery.rows.peek().map(row => row.text)).toEqual(["third"]);
  expect(transmissions(after.daemon)).toEqual([]);
});

test("a protected storage failure cannot consume a held copy or its attachments", async () => {
  const { app, daemon, bridge } = await phone(aged(await (await waiting("link")).close()));
  const original = app.chatRecovery.rows.peek()[0]!;
  bridge.handlers["storage.setMany"] = ({ entries }) => {
    if ("attachments/c1" in entries) throw Error("locked");
  };
  await expect(app.chatRecovery.returnToDraft(original)).rejects.toThrow(/sav/i);
  expect(app.chatRecovery.rows.peek()).toEqual([original]);
  expect(app.drafts.get("c1")).toBe("");
  expect(app.attachments.get("c1")).toEqual([]);
  expect(app.chatReplies.peek().has("c1")).toBe(false);
  delete bridge.handlers["storage.setMany"];
  await app.chatRecovery.returnToDraft(original);
  expect(app.chatRecovery.rows.peek()).toEqual([]);
  expect(app.attachments.get("c1")).toEqual([image, file]);
  expect(transmissions(daemon)).toEqual([]);
});

test("a refused hold still has its original when the ordinary failure index cannot be saved", async () => {
  const { app, daemon, bridge, close } = await waiting("sign-in");
  await app.flush();
  app.drafts.set("c1", "newer");
  await app.flush();
  bridge.handlers["storage.set"] = ({ key }) => { if (key === "chat/failedSends") throw Error("locked"); };
  bridge.handlers["storage.setMany"] = ({ entries }) => { if ("chat/failedSends" in entries) throw Error("locked"); };
  daemon.on("send_message", (cmd, d) => d.reply(cmd, { type: "error", message: "refused" }));
  app.daemon.authByProvider.value = { anthropic: true };
  await until(() => app.failedSends.peek().length === 1);
  await app.flush();
  // Refused, and nothing on disk says so: it asks once more, as itself.
  const next = await phone(await close());
  expect(next.app.drafts.get("c1")).toBe("newer");
  await until(() => transmissions(next.daemon).length === 1);
  expect(identity(transmissions(next.daemon)[0]!)).toEqual(identity(transmissions(daemon)[0]!));
});

test("typing or changing replies while recovery is saving keeps the edit and the protected original", async () => {
  const { app, bridge, close } = await phone(aged(await (await waiting("link")).close()));
  const original = app.chatRecovery.rows.peek()[0]!;
  let release: (() => void) | undefined;
  bridge.handlers["storage.setMany"] = async ({ entries }) => {
    if ("attachments/c1" in entries) await new Promise<void>(done => { release = done; });
  };
  const pending = app.chatRecovery.returnToDraft(original);
  await until(() => release !== undefined);
  app.drafts.set("c1", "replacement");
  app.clearReply("c1");
  app.restoreReply("c1", { ...quote, id: "new" });
  release!();
  await expect(pending).rejects.toThrow(/save/i);
  expect(app.chatRecovery.rows.peek()).toEqual([original]);
  expect(app.drafts.get("c1")).toBe("replacement");
  expect(app.chatReplies.peek().get("c1")?.id).toBe("new");
  delete bridge.handlers["storage.setMany"];
  const again = await phone(await close());
  expect(again.app.chatRecovery.rows.peek()).toEqual([original]);
  expect(again.app.drafts.get("c1")).toBe("replacement");
  expect(again.app.chatReplies.peek().has("c1")).toBe(false);
});

test("one unreadable held record survives retry while the other copies stay independent", async () => {
  const saved = aged(await (await waiting("link", true)).close());
  const key = [...saved.keys()].find(k => k.startsWith("chat/heldSends/") && saved.get(k)!.includes("dictated"))!;
  const { app, daemon, bridge, close } = await phone(saved, undefined, b => {
    b.handlers["storage.get"] = p => { if (p.key === key) throw Error("locked"); };
  });
  expect(app.draftStorageState).toBe("failed");
  expect(app.chatRecovery.rows.peek().map(row => row.text)).toEqual(["second", "third"]);
  app.chatRecovery.dismiss(app.chatRecovery.rows.peek()[0]!);
  delete bridge.handlers["storage.get"];
  await app.loadDraftStorage();
  expect(app.draftStorageState).toBe("ok");
  expect(app.chatRecovery.rows.peek()).toMatchObject([{ original: "dictated" }, { text: "third" }]);
  expect(transmissions(daemon)).toEqual([]);
  const next = await phone(await close());
  expect(next.app.chatRecovery.rows.peek()).toMatchObject([{ original: "dictated" }, { text: "third" }]);
});

test("a receipt that beats a protected read removes just its waiting handoff on Retry", async () => {
  const first = await waiting("sign-in", true);
  first.app.daemon.authByProvider.value = { anthropic: true };
  await until(() => transmissions(first.daemon).length === 2);
  const cmd = transmissions(first.daemon).find(c => c.convId === "c1")!;
  if (cmd.type !== "send_message" || !cmd.directSendId) throw Error("expected a direct send");
  const saved = aged(await first.close());
  const { app, bridge, close } = await phone(saved, undefined, b => {
    b.handlers["storage.get"] = p => { if (p.key.startsWith("chat/heldSends/")) throw Error("locked"); };
  });
  expect(app.draftStorageState).toBe("failed");
  app.handleEvent({ type: "user_message", convId: "c1", startedAt: cmd.startedAt, text: cmd.text, directSendId: cmd.directSendId });
  delete bridge.handlers["storage.get"];
  await app.loadDraftStorage();
  expect(app.chatRecovery.rows.peek().map(row => row.text)).toEqual(["second", "third"]);
  const next = await phone(await close());
  expect(next.app.chatRecovery.rows.peek().map(row => row.text)).toEqual(["second", "third"]);
});

test("a waiting copy from this session is never imported by a protected retry", async () => {
  const saved = aged(await (await waiting("link")).close());
  const { app, bridge } = await phone(saved, undefined, b => {
    b.handlers["storage.list"] = ({ prefix }) => { if (prefix === "chat/heldSends/") throw Error("locked"); };
  });
  app.daemon.authByProvider.value = { anthropic: false };
  expect(await app.submit("second")).toBe(true);
  await app.flush();
  delete bridge.handlers["storage.list"];
  await Promise.all([app.loadDraftStorage(), app.loadDraftStorage()]);
  expect(app.heldSends.peek().map(row => row.text)).toEqual(["second"]);
  expect(app.chatRecovery.rows.peek()).toMatchObject([{ original: "dictated" }]);
});

test("a quote on a returned photo-only hold survives relaunch, then Cancel reply drops it", async () => {
  const first = await phone();
  first.app.daemon.authByProvider.value = { anthropic: false };
  first.app.attachments.set("c1", [image]);
  first.app.chatReplies.value = new Map([["c1", quote]]);
  expect(await first.app.submit("")).toBe(true);
  const cold = await phone(aged(await first.close()));
  await cold.app.chatRecovery.returnToDraft(cold.app.chatRecovery.rows.peek()[0]!);
  const next = await phone(await cold.close());
  expect(next.app.drafts.get("c1")).toBe("");
  expect(next.app.attachments.get("c1")).toEqual([image]);
  expect(next.app.chatReplies.peek().get("c1")).toEqual(quote);
  next.app.clearReply("c1");
  const cancelled = await phone(await next.close());
  expect(cancelled.app.chatReplies.peek().size).toBe(0);
  expect(cancelled.app.attachments.get("c1")).toEqual([image]);
});

test("a tunnel replacement during a handoff cannot restore into the new daemon's same-named chat", async () => {
  const { app, daemon, bridge, close } = await waiting("sign-in");
  app.daemon.authByProvider.value = { anthropic: true };
  await until(() => transmissions(daemon).length === 1);
  bridge.dropSSH();
  bridge.setSSH({ state: "waiting", hostKeyFingerprint: "SHA256:other" });
  await until(() => app.client.status.peek() === "offline");
  bridge.setSSH({ state: "connected" });
  await until(() => app.client.status.peek() === "ready");
  await app.client.probe();
  expect(app.drafts.get("c1")).toBe("");
  expect(app.attachments.get("c1")).toHaveLength(0);
  expect(app.failedSends.peek()).toHaveLength(0);
  expect(app.chatRecovery.rows.peek()).toHaveLength(0);
  const original = await phone(await close());
  await until(() => transmissions(original.daemon).length === 1);
  expect(identity(transmissions(original.daemon)[0]!)).toEqual(identity(transmissions(daemon)[0]!));
});

for (const queued of [false, true]) {
  for (const storage of ["blocked", "refused"] as const) {
    test(`a held ${queued ? "queue" : "direct"} write waits for its ${storage} receipt record before native handoff`, async () => {
      const { app, daemon, bridge, close } = await waiting("sign-in");
      await app.flush();
      const key = [...bridge.storage.keys()].find(key => key.startsWith("chat/heldSends/"))!;
      const baseline = bridge.storage.get(key)!;
      expect(JSON.parse(baseline).attempt).toBeUndefined();
      app.sidebar.upsert(summary("c1", { ownerChat: true, streaming: queued }));
      let release: (() => void) | undefined;
      let writes = 0;
      bridge.handlers["storage.set"] = async p => {
        if (p.key !== key || !JSON.parse(p.value).attempt) return;
        writes++;
        if (storage === "refused") throw Error("locked");
        await new Promise<void>(done => { release = done; });
      };
      let diskAtHandoff: Map<string, string> | undefined;
      daemon.on(queued ? "queue_message" : "send_message", (cmd, d) => {
        diskAtHandoff = new Map(bridge.storage);
        d.reply(cmd, { type: "ack" });
      });
      app.daemon.authByProvider.value = { anthropic: true };
      await until(() => !!writes);
      await app.client.probe();
      expect(bridge.storage.get(key)).toBe(baseline);
      expect(transmissions(daemon)).toEqual([]);
      expect(app.heldSends.peek()).toHaveLength(1);
      delete bridge.handlers["storage.set"];
      if (storage === "refused") {
        expect(app.draftStorageState).toBe("failed");
        await app.loadDraftStorage();
      } else release!();
      await until(() => transmissions(daemon).length === 1);
      const cmd = transmissions(daemon)[0]!;
      if (cmd.type !== "queue_message" && cmd.type !== "send_message") throw Error("expected send");
      const attempt = cmd.type === "queue_message" ? { id: cmd.queueId } : { id: cmd.directSendId, startedAt: cmd.startedAt };
      expect(cmd.type).toBe(queued ? "queue_message" : "send_message");
      expect(JSON.parse(diskAtHandoff!.get(key)!).attempt).toEqual(attempt);
      await app.client.probe();
      expect(app.heldSends.peek()).toHaveLength(0);
      expect(app.failedSends.peek()).toHaveLength(0);
      const afterAck = await close();
      expect(afterAck.has(key)).toBe(false);
      // Simulate termination after the daemon received the write, before
      // the phone could save the acknowledgement.
      const cold = await phone(diskAtHandoff);
      await until(() => transmissions(cold.daemon).length === 1);
      expect(identity(transmissions(cold.daemon)[0]!)).toEqual(identity(cmd));
      cold.daemon.reply(transmissions(cold.daemon)[0]!, { type: "ack" });
      await until(() => !copies(cold.bridge).length);
    });
  }
}

test("a scoped hold rechecks the daemon after its storage write unblocks", async () => {
  const { app, daemon, bridge, close } = await waiting("sign-in");
  await app.flush();
  let release: (() => void) | undefined;
  bridge.handlers["storage.set"] = async p => {
    if (p.key.startsWith("chat/heldSends/") && JSON.parse(p.value).attempt) {
      await new Promise<void>(done => { release = done; });
    }
  };
  app.daemon.authByProvider.value = { anthropic: true };
  await until(() => !!release);
  bridge.dropSSH();
  bridge.setSSH({ state: "connected", hostKeyFingerprint: "SHA256:other" });
  delete bridge.handlers["storage.set"];
  release!();
  await until(() => app.client.status.peek() === "ready");
  await app.client.probe();
  await app.flush();
  expect(transmissions(daemon)).toHaveLength(0);
  expect(app.chatRecovery.rows.peek()).toHaveLength(0);
  const original = await phone(await close());
  await until(() => transmissions(original.daemon).length === 1);
  expect(transmissions(original.daemon)[0]!.text).toContain("dictated");
});

test("a refused receipt write pauses that chat in order while another chat can drain", async () => {
  const { app, daemon, bridge } = await waiting("sign-in", true);
  await app.flush();
  bridge.handlers["storage.set"] = p => {
    if (!p.key.startsWith("chat/heldSends/")) return;
    const record = JSON.parse(p.value);
    if (record.attempt && record.original === "dictated") throw Error("locked");
  };
  for (const type of ["queue_message", "send_message"]) daemon.on(type, (cmd, d) => d.reply(cmd, { type: "ack" }));
  app.daemon.authByProvider.value = { anthropic: true };
  await until(() => app.draftStorageState === "failed");
  await app.client.probe();
  await until(() => transmissions(daemon).length === 1);
  expect(transmissions(daemon)).toMatchObject([{ convId: "c2", text: "third" }]);
  expect(app.heldSends.peek().map(h => h.convId)).toEqual(["c1", "c1"]);
  delete bridge.handlers["storage.set"];
  bridge.emit({ type: "app.state", state: "active" });
  await until(() => transmissions(daemon).length === 3);
  expect(transmissions(daemon).slice(1)).toMatchObject([{ convId: "c1" }, { convId: "c1", text: "second" }]);
  expect(app.draftStorageState).toBe("ok");
});

test("a peer turn during the save replaces the direct proof with the queue id actually handed off", async () => {
  const { app, daemon, bridge } = await waiting("sign-in");
  await app.flush();
  let release: (() => void) | undefined;
  let direct: string | undefined;
  bridge.handlers["storage.set"] = async p => {
    if (!p.key.startsWith("chat/heldSends/") || !JSON.parse(p.value).attempt?.startedAt) return;
    direct = JSON.parse(p.value).attempt.id;
    await new Promise<void>(done => { release = done; });
  };
  app.daemon.authByProvider.value = { anthropic: true };
  await until(() => !!release);
  app.sidebar.upsert(summary("c1", { ownerChat: true, streaming: true }));
  release!();
  await until(() => transmissions(daemon).length === 1);
  const sent = transmissions(daemon)[0]!;
  if (sent.type !== "queue_message") throw Error("expected queue");
  const key = [...bridge.storage.keys()].find(k => k.startsWith("chat/heldSends/"))!;
  expect(JSON.parse(bridge.storage.get(key)!).attempt).toEqual({ id: sent.queueId });
  expect(sent.queueId).not.toBe(direct);
});

const quotedQueueEntry = { id: "q", text: "queued", convId: "c1", timing: "message-end" as const, source: "daemon" as const, createdAt: 1, replyTo: quote.id };

for (const present of [true, false]) {
  test(`Edit in composer keeps a ${present ? "picked" : "paged-out"} quote across relaunch`, async () => {
    const { app, daemon, close } = await phone();
    const q = quotedQueueEntry;
    app.handleEvent({ type: "queue_updated", messages: [q] });
    if (present) app.queuedReplies.set(q.id, quote);
    daemon.on("unqueue_message", (cmd, d) => d.reply(cmd, { type: "ack", removedQueueId: q.id }));
    expect(await app.queueOps.pullBack(q)).toBe(true);
    const returned = app.chatReplies.peek().get("c1");
    expect(returned?.id).toBe(quote.id);
    const cold = await phone(await close());
    expect(transmissions(cold.daemon)).toEqual([]);
    expect(cold.app.drafts.get("c1")).toBe(q.text);
    expect(cold.app.chatReplies.peek().get("c1")).toEqual(returned);
    cold.daemon.on("send_message", (cmd, d) => d.reply(cmd, { type: "ack" }));
    expect(await cold.app.submit("edited")).toBe(true);
    expect(transmissions(cold.daemon)).toMatchObject([{ text: "edited", replyTo: quote.id }]);
    expect((await phone(await cold.close())).app.chatReplies.peek().has("c1")).toBe(false);
  });
}

test("a selection cancelled while Edit in composer waits never returns with the pulled quote", async () => {
  const { app, daemon, close } = await phone();
  const q = quotedQueueEntry;
  app.handleEvent({ type: "queue_updated", messages: [q] });
  const pulling = app.queueOps.pullBack(q);
  await until(() => daemon.types().includes("unqueue_message"));
  app.restoreReply("c1", { ...quote, id: "new" });
  app.clearReply("c1");
  daemon.reply(daemon.received.find(c => c.type === "unqueue_message")!, { type: "ack", removedQueueId: q.id });
  expect(await pulling).toBe(true);
  expect(app.chatReplies.peek().has("c1")).toBe(false);
  const cold = await phone(await close());
  expect(cold.app.drafts.get("c1")).toBe(q.text);
  expect(cold.app.chatReplies.peek().has("c1")).toBe(false);
});

for (const replace of [true, false]) {
  test(`${replace ? "Replacing" : "Cancelling"} a returned queue quote wins over an in-flight draft write`, async () => {
    const { app, daemon, bridge, close } = await phone();
    const q = quotedQueueEntry;
    app.handleEvent({ type: "queue_updated", messages: [q] });
    daemon.on("unqueue_message", (cmd, d) => d.reply(cmd, { type: "ack", removedQueueId: q.id }));
    let release: (() => void) | undefined;
    bridge.handlers["storage.setMany"] = ({ entries }) => {
      if (entries["drafts/c1"]) return new Promise<void>(done => { release = done; });
    };
    expect(await app.queueOps.pullBack(q)).toBe(true);
    await until(() => !!release);
    expect(app.chatReplies.peek().get("c1")?.id).toBe(quote.id);
    app.clearReply("c1");
    if (replace) app.restoreReply("c1", { ...quote, id: "new" });
    delete bridge.handlers["storage.setMany"];
    release!();
    await app.flush();
    expect(app.chatReplies.peek().get("c1")?.id).toBe(replace ? "new" : undefined);
    const cold = await phone(await close());
    expect(cold.app.drafts.get("c1")).toBe(q.text);
    expect(cold.app.chatReplies.peek().has("c1")).toBe(false);
  });
}

for (const change of ["sign-in", "reconnect"] as const) {
  test(`a pending initial hold keeps its place across ${change} and newer taps`, async () => {
    const { app, daemon, bridge } = await phone();
    if (change === "sign-in") app.daemon.authByProvider.value = { anthropic: false };
    else {
      bridge.dropSSH();
      await until(() => app.client.status.peek() === "offline");
    }
    const gate = Promise.withResolvers<void>();
    let saving = false;
    bridge.handlers["storage.set"] = async ({ key, value }) => {
      if (!saving && key.startsWith("chat/heldSends/") && JSON.parse(value).text === "first") {
        saving = true;
        await gate.promise;
      }
    };
    for (const method of ["send_message", "queue_message"]) daemon.on(method, (cmd, d) => d.reply(cmd, { type: "ack" }));
    const first = app.submit("first");
    await until(() => saving);
    if (change === "sign-in") app.daemon.authByProvider.value = { anthropic: true };
    else {
      bridge.setSSH({ state: "connected" });
      await until(() => app.client.status.peek() === "ready");
    }
    const second = app.submit("second");
    const third = app.submit("third");
    try {
      await app.client.probe();
      expect(transmissions(daemon)).toHaveLength(0);
    } finally {
      gate.resolve();
    }
    expect(await Promise.all([first, second, third])).toEqual([true, true, true]);
    await until(() => transmissions(daemon).length === 3);
    expect(transmissions(daemon).map(c => c.text)).toEqual(["first", "second", "third"]);
  });
}

async function unsavedHold() {
  const p = await phone();
  p.app.daemon.authByProvider.value = { anthropic: false };
  p.app.drafts.set("c1", "first");
  p.app.attachments.set("c1", [image, file]);
  p.app.chatReplies.value = new Map([["c1", quote]]);
  await p.app.flush();
  const { storage, handlers } = p.bridge;
  const caption = storage.get("drafts/c1");
  const attachments = storage.get("attachments/c1");
  expect(caption).toBeDefined();
  expect(attachments).toBeDefined();
  const originals = () => {
    expect(storage.get("drafts/c1")).toBe(caption);
    expect(storage.get("attachments/c1")).toBe(attachments);
  };
  let resolve!: () => void, deny!: (e: Error) => void;
  handlers["storage.set"] = ({ key, value }) => {
    if (key.startsWith("chat/heldSends/") && JSON.parse(value).convId === "c1") return new Promise<void>((ok, no) => { resolve = ok; deny = no; });
  };
  const submission = p.app.submit("first");
  await until(() => !!resolve);
  return { ...p, submission, originals, release: () => resolve(), refuse: () => deny(Error("disk full")) };
}

test("a refused initial hold leaves the saved draft and photos intact even if deletes succeed", async () => {
  const { app, bridge, daemon, close, submission, originals, refuse } = await unsavedHold();
  bridge.handlers["storage.set"] = bridge.handlers["storage.setMany"] = () => { throw Error("disk full"); };
  await app.flush("pagehide");
  originals();
  refuse();
  expect(await submission).toBe(false);
  app.daemon.authByProvider.value = { anthropic: true };
  await app.client.probe();
  expect(transmissions(daemon)).toEqual([]);
  expect(app.heldSends.peek()).toEqual([]);
  expect(app.drafts.get("c1")).toBe("first");
  expect(app.chatReplies.peek().get("c1")).toEqual(quote);
  expect(app.attachments.get("c1")).toEqual([image, file]);
  const cold = await phone(await close());
  expect(cold.app.drafts.get("c1")).toBe("first");
  expect(cold.app.attachments.get("c1")).toEqual([image, file]);
  expect(cold.app.chatRecovery.rows.peek()).toEqual([]);
  expect(transmissions(cold.daemon)).toEqual([]);
});

for (const newer of ["typing", "photo", "quote"] as const) {
  test(`a refused initial hold keeps newer ${newer} separate from the original caption, files and quote`, async () => {
    const { app, bridge, daemon, close, submission, refuse } = await unsavedHold();
    const body = newer === "typing" ? "next" : "";
    const files = newer === "photo" ? [{ ...image, id: "new", base64: "BAUG" }] : [];
    const reply = newer === "quote" ? { ...quote, id: "new" } : undefined;
    app.drafts.set("c1", body);
    app.attachments.set("c1", files);
    if (reply) app.restoreReply("c1", reply);
    refuse();
    expect(await submission).toBe(false);
    await app.flush();
    expect(app.drafts.get("c1")).toBe(body);
    expect(app.attachments.get("c1")).toEqual(files);
    expect(app.chatReplies.peek().get("c1")).toEqual(reply);
    expect(app.heldSends.peek()).toEqual([]);
    expect(app.failedSends.peek()).toMatchObject([{ convId: "c1", replyTo: quote, images: [{ base64: "AQID" }], restored: false }]);
    expect(app.failedSends.peek()[0]!.text).toContain("abc");
    expect(transmissions(daemon)).toEqual([]);
    expect([...bridge.storage.keys()].some(k => k.startsWith("chat/heldSends/"))).toBe(false);
    const cold = await phone(await close());
    expect(cold.app.drafts.get("c1")).toBe(body);
    expect(cold.app.attachments.get("c1")).toEqual(files);
    expect(cold.app.failedSends.peek()).toMatchObject([{ convId: "c1", replyTo: quote, images: [{ base64: "AQID" }] }]);
    expect(cold.app.chatRecovery.rows.peek()).toEqual([]);
    expect(transmissions(cold.daemon)).toEqual([]);
  });
}

test("an initial hold delays only its own handoff and rechecks the live route after reconnect", async () => {
  const { app, bridge, daemon, close, submission, originals, release } = await unsavedHold();
  daemon.on("send_message", (cmd, d) => d.reply(cmd, { type: "ack" }));
  daemon.on("queue_message", (cmd, d) => d.reply(cmd, { type: "ack" }));
  app.daemon.authByProvider.value = { anthropic: true };
  app.openConversation("c2");
  app.setView("chat");
  expect(await app.submit("other")).toBe(true);
  expect(transmissions(daemon)).toMatchObject([{ convId: "c2", text: "other" }]);
  app.sidebar.upsert(summary("c1", { ownerChat: true, streaming: true }));
  originals();
  delete bridge.handlers["storage.set"];
  release();
  expect(await submission).toBe(true);
  await until(() => transmissions(daemon).length === 2);
  await app.client.probe();
  expect(transmissions(daemon).at(-1)).toMatchObject({ type: "queue_message", convId: "c1", replyTo: quote.id });
  const cold = await phone(await close());
  expect(cold.app.chatRecovery.rows.peek()).toEqual([]);
  expect(cold.app.drafts.get("c1")).toBe("");
  expect(cold.app.attachments.get("c1")).toEqual([]);
  expect(transmissions(cold.daemon)).toEqual([]);
});

test("a blocked refusal archive keeps the earlier durable draft through pagehide until storage recovers", async () => {
  const { app, bridge, daemon, close, submission, originals, refuse } = await unsavedHold();
  const newer = { ...quote, id: "newer" };
  app.restoreReply("c1", newer);
  bridge.handlers["storage.set"] = bridge.handlers["storage.setMany"] = () => { throw Error("full"); };
  refuse();
  expect(await submission).toBe(false);
  await app.flush("pagehide");
  originals();
  expect(app.failedSends.peek()).toMatchObject([{ replyTo: quote }]);
  expect(app.chatReplies.peek().get("c1")).toBe(newer);
  expect(transmissions(daemon)).toEqual([]);
  delete bridge.handlers["storage.set"];
  delete bridge.handlers["storage.setMany"];
  await app.flush();
  const saved = await close();
  const cold = await phone(saved);
  expect(cold.app.failedSends.peek()).toMatchObject([{ replyTo: quote, images: [{ base64: "AQID" }] }]);
  expect(cold.app.chatRecovery.rows.peek()).toEqual([]);
  expect(cold.app.drafts.get("c1")).toBe("");
  expect(cold.app.attachments.get("c1")).toEqual([]);
  expect(transmissions(cold.daemon)).toEqual([]);
});

test("a cold offline send protects the on-disk composer while the native host is unresolved", async () => {
  const bridge = new FakeBridge();
  await bridge.start();
  const app = running = new App(bridge);
  await app.loadDraftStorage();
  app.ui.openConvId.value = "c1";
  app.sidebar.upsert(rows[0]!);
  app.setView("chat");
  app.drafts.set("c1", "sent early");
  app.attachments.set("c1", [image]);
  await app.flush();
  let refuse!: () => void;
  bridge.handlers["ssh.status"] = () => new Promise((_ok, deny) => { refuse = () => deny(Error("waiting")); });
  const submitting = app.submit("sent early");
  await until(() => !!refuse);
  await app.flush("pagehide");
  expect(bridge.storage.has("drafts/c1")).toBe(true);
  expect(bridge.storage.has("attachments/c1")).toBe(true);
  refuse();
  expect(await submitting).toBe(false);
  expect(app.drafts.get("c1")).toBe("sent early");
  expect(app.attachments.get("c1")).toEqual([image]);
});

test("an unstored hold retains explicit images as well as the composer's files", async () => {
  const { app, daemon, bridge, close } = await phone();
  app.daemon.authByProvider.value = { anthropic: false };
  app.attachments.set("c1", [file]);
  app.chatReplies.value = new Map([["c1", quote]]);
  bridge.handlers["storage.set"] = ({ key }) => { if (key.startsWith("chat/heldSends/")) throw Error("full"); };
  const { mediaType, sizeBytes, base64 } = image;
  expect(await app.submit("look", { images: [{ mediaType, sizeBytes, base64 }] })).toBe(false);
  expect(app.attachments.get("c1")).toMatchObject([{ mediaType, base64 }, file]);
  expect(transmissions(daemon)).toEqual([]);
  const cold = await phone(await close());
  expect(cold.app.drafts.get("c1")).toBe("look");
  expect(cold.app.attachments.get("c1")).toMatchObject([{ mediaType, base64 }, file]);
  expect(cold.app.chatReplies.peek().get("c1")).toEqual(quote);
  expect(cold.app.chatRecovery.rows.peek()).toEqual([]);
});

for (const queued of [false, true]) {
  test(`an explicit image stays with the refused ${queued ? "queue" : "direct"} draft`, async () => {
    const { app, daemon, close } = await phone();
    app.sidebar.upsert(summary("c1", { ownerChat: true, streaming: queued }));
    daemon.on(queued ? "queue_message" : "send_message", (cmd, d) => d.reply(cmd, { type: "error", message: "refused" }));
    const { mediaType, sizeBytes, base64 } = image;
    app.attachments.set("c1", [file]);
    expect(await app.submit("draft", { images: [{ mediaType, sizeBytes, base64 }] })).toBe(false);
    expect(app.attachments.get("c1")).toMatchObject([{ mediaType, base64 }, file]);
    const cold = await phone(await close());
    expect(cold.app.attachments.get("c1")).toMatchObject([{ mediaType, base64 }, file]);
  });
}

/** The Messages view hands an unanswered prompt back to the composer (a chat sends it again itself). */
async function lostReceipt(text: string, opts: { quoted?: boolean; photo?: boolean } = {}) {
  const { app, daemon, bridge, close } = await phone();
  app.setView("messages");
  if (opts.quoted) app.chatReplies.value = new Map([["c1", quote]]);
  if (opts.photo) app.attachments.set("c1", [image]);
  const pending = app.submit(text);
  await until(() => transmissions(daemon).length === 1);
  const command = transmissions(daemon)[0]!;
  if (command.type !== "send_message" || !command.directSendId) throw Error("expected direct id");
  bridge.dropSSH();
  expect(await pending).toBe(false);
  expect(app.drafts.get("c1")).toBe(text);
  expect(app.drafts.restoredFrom("c1")).toBeDefined();
  const echo: Event = { type: "user_message", convId: "c1", text: command.text,
    directSendId: command.directSendId, startedAt: command.startedAt };
  return { ...(await phone(await close())), echo };
}

test("an older receipt cannot erase identical text from a different returned queue entry", async () => {
  const { app, daemon, close, echo } = await lostReceipt("same");
  const q = { id: "other", text: "same", convId: "c1", timing: "message-end" as const, source: "daemon" as const, createdAt: 10 };
  app.handleEvent({ type: "queue_updated", messages: [q] });
  daemon.on("unqueue_message", (cmd, d) => d.reply(cmd, { type: "ack", removedQueueId: q.id }));
  expect(await app.queueOps.pullBack(q)).toBe(true);
  expect(app.drafts.get("c1")).toBe("same");
  app.handleEvent(echo);
  expect(app.drafts.get("c1")).toBe("same");
  expect(app.drafts.restoredFrom("c1")).toBeUndefined();
  const cold = await phone(await close());
  expect(cold.app.drafts.get("c1")).toBe("same");
  expect(transmissions(cold.daemon)).toEqual([]);
});

test("an older receipt cannot erase the edited rewind draft with the same caption", async () => {
  const { app, daemon, close, echo } = await lostReceipt("same");
  app.handleEvent({ type: "history_updated", convId: "c1", entries: [{
    type: "user", text: "first", unwindFingerprint: "one",
    metadata: { startedAt: 10, endedAt: 10, model: "m", tokens: 0 },
  }], historyTotalEntries: 1 } as Event);
  const row = app.transcripts.peek("c1")!.current.messages[0];
  if (row?.kind !== "user") throw new Error("missing prompt");
  daemon.on("unwind_conversation", (cmd, d) => d.reply(cmd, {
    type: "conversation_loaded", convId: "c1", provider: "anthropic", model: "m", effort: "low",
    fastMode: false, entries: [], contextTokens: 0, toolOutputsIncluded: false,
  }));
  await app.turns.rewind("c1", row, "same");
  const cold = await phone(await close());
  cold.app.handleEvent(echo);
  expect(cold.app.drafts.get("c1")).toBe("same");
  expect(cold.app.drafts.restoredFrom("c1")).toBeUndefined();
  expect(transmissions(cold.daemon)).toEqual([]);
});

test("an independent photo-only pullback leaves the older text receipt effective", async () => {
  const { app, daemon, echo } = await lostReceipt("older");
  const q = { id: "photo", text: "", convId: "c1", timing: "message-end" as const, source: "daemon" as const,
    createdAt: 10, images: [{ mediaType: image.mediaType, sizeBytes: image.sizeBytes, base64: image.base64 }] };
  app.handleEvent({ type: "queue_updated", messages: [q] });
  daemon.on("unqueue_message", (cmd, d) => d.reply(cmd, { type: "ack", removedQueueId: q.id }));
  expect(await app.queueOps.pullBack(q)).toBe(true);
  app.handleEvent(echo);
  expect(app.drafts.get("c1")).toBe("");
  expect(app.attachments.get("c1")).toMatchObject([{ base64: image.base64 }]);
});

for (const action of ["direct", "queue"] as const) {
  test(`a refused reply keeps its original target after relaunch for ${action}`, async () => {
    const { app, daemon, close } = await phone();
    app.sidebar.upsert(summary("c1", { ownerChat: true, streaming: action === "queue" }));
    app.chatReplies.value = new Map([["c1", quote]]);
    daemon.on(action === "queue" ? "queue_message" : "send_message", (cmd, d) => d.reply(cmd, { type: "error", message: "refused" }));
    expect(await app.submit("edited")).toBe(false);
    expect(app.chatReplies.peek().get("c1")).toEqual(quote);
    const cold = await phone(await close());
    expect(cold.app.drafts.get("c1")).toBe("edited");
    expect(cold.app.chatReplies.peek().get("c1")).toEqual(quote);
    expect(transmissions(cold.daemon)).toEqual([]);
  });
}

for (const select of ["original", "cancelled", "same target"] as const) {
  test(`a late receipt after reload only drops its own reply (${select})`, async () => {
    const { app, close, echo, daemon } = await lostReceipt("missed", { quoted: true });
    expect(app.chatReplies.peek().get("c1")).toEqual(quote);
    if (select !== "original") app.clearReply("c1");
    const fresh = { ...quote };
    if (select === "same target") app.restoreReply("c1", fresh);
    app.handleEvent(echo);
    expect(app.drafts.get("c1")).toBe("");
    expect(app.chatReplies.peek().get("c1")).toBe(select === "same target" ? fresh : undefined);
    expect(transmissions(daemon)).toEqual([]);
    expect((await phone(await close())).app.chatReplies.peek().has("c1")).toBe(false);
  });
}

for (const chat of [true, false]) {
  test(`a deliberate cancellation before a ${chat ? "Chat" : "Messages"} refusal wins over restoring an old reply`, async () => {
    const { app, daemon, close } = await phone();
    if (!chat) app.setView("messages");
    app.chatReplies.value = new Map([["c1", quote]]);
    const pending = app.submit("keep");
    await until(() => transmissions(daemon).length === 1);
    app.restoreReply("c1", { ...quote, id: "other" });
    app.clearReply("c1");
    daemon.reply(transmissions(daemon)[0]!, { type: "error", message: "refused" });
    expect(await pending).toBe(false);
    expect(app.drafts.get("c1")).toBe("keep");
    expect(app.chatReplies.peek().has("c1")).toBe(false);
    const cold = await phone(await close());
    expect(cold.app.drafts.get("c1")).toBe("keep");
    expect(cold.app.chatReplies.peek().has("c1")).toBe(false);
  });
}

for (const attached of [true, false]) {
  test(`a late scheduled receipt after relaunch respects ${attached ? "a new photo using the reply" : "an empty composer"}`, async () => {
    const { app, bridge, daemon, close } = await phone();
    app.restoreReply("c1", quote);
    const pending = app.submit("/queue answer");
    await until(() => transmissions(daemon).length === 1);
    const cmd = transmissions(daemon)[0]!;
    if (cmd.type !== "queue_message" || !cmd.queueId) throw Error("expected a queue id");
    bridge.dropSSH();
    expect(await pending).toBe(false);
    const cold = await phone(await close());
    expect(cold.app.chatReplies.peek().get("c1")).toEqual(quote);
    if (attached) cold.app.attachments.set("c1", [image]);
    cold.app.handleEvent({ type: "user_message", convId: "c1", text: "answer", queueId: cmd.queueId, startedAt: 9 });
    expect(cold.app.drafts.get("c1")).toBe("");
    expect(cold.app.chatReplies.peek().get("c1")).toEqual(attached ? quote : undefined);
    expect(cold.app.attachments.get("c1")).toEqual(attached ? [image] : []);
    expect(transmissions(cold.daemon)).toEqual([]);
  });
}

async function quotedEdit() {
  const p = await phone();
  const { app, daemon } = p;
  app.handleEvent({ type: "history_updated", convId: "c1", entries: [{
    type: "user", text: "first", unwindFingerprint: "one",
    metadata: { startedAt: 10, endedAt: 10, model: "m", tokens: 0, replyTo: quote },
  }], historyTotalEntries: 1 } as Event);
  const row = app.transcripts.peek("c1")!.current.messages[0];
  if (row?.kind !== "user") throw new Error("missing prompt");
  expect(row.metadata?.replyTo).toEqual(quote);
  daemon.on("unwind_conversation", (cmd, d) => d.reply(cmd, {
    type: "conversation_loaded", convId: "c1", provider: "anthropic", model: "m", effort: "low",
    fastMode: false, entries: [], contextTokens: 0, toolOutputsIncluded: false,
  }));
  const review = app.turns.reviewRewind("c1");
  return { ...p, edit: () => app.turns.rewind("c1", row, "edited", review) };
}

test("rewind saves the original reply with the edit before handoff, including after a storage retry", async () => {
  const { app, daemon, bridge, close, edit } = await quotedEdit();
  bridge.handlers["storage.setMany"] = ({ entries }) => {
    if (entries["drafts/c1"]) throw Error("locked");
  };
  await expect(edit()).rejects.toThrow(/draft/i);
  expect(daemon.types()).not.toContain("unwind_conversation");
  expect(app.drafts.get("c1")).toBe("");
  expect(app.chatReplies.peek().has("c1")).toBe(false);
  delete bridge.handlers["storage.setMany"];
  let atHandoff: string | undefined;
  bridge.handlers["channel.write"] = ({ data }) => {
    if (data.includes("unwind_conversation")) atHandoff = bridge.storage.get("drafts/c1");
  };
  await edit();
  expect(JSON.parse(atHandoff!)).toMatchObject({ text: "edited", returnedReply: { quote } });
  expect(app.chatReplies.peek().get("c1")).toEqual(quote);
  const cold = await phone(await close());
  expect(cold.app.drafts.get("c1")).toBe("edited");
  expect(cold.app.chatReplies.peek().get("c1")).toEqual(quote);
  expect(transmissions(cold.daemon)).toEqual([]);
});

for (const choice of ["cancel", "replace", "typed", "cancel at handoff"] as const) {
  test(`rewind leaves a changed reply selection or existing unquoted draft alone (${choice})`, async () => {
    const { app, bridge, close, edit } = await quotedEdit();
    const next = { ...quote, id: "other" };
    if (choice === "typed") app.drafts.set("c1", "newer");
    if (choice === "cancel" || choice === "replace") app.restoreReply("c1", next);
    if (choice === "cancel") app.clearReply("c1");
    if (choice === "cancel at handoff") {
      let release!: () => void;
      bridge.handlers["channel.write"] = ({ data }) => {
        if (data.includes("list_tasks")) return new Promise<void>(done => { release = done; });
      };
      app.client.send({ type: "list_tasks" });
      await until(() => !!release);
      const pending = edit();
      await until(() => bridge.storage.has("drafts/c1") && !app.persist.isScheduled("drafts/c1"));
      const recovered = app.chatReplies.peek().get("c1");
      app.clearReply("c1");
      release();
      await pending;
      expect(recovered).toEqual(quote);
    } else await edit();
    expect(app.chatReplies.peek().get("c1")).toBe(choice === "replace" ? next : undefined);
    const cold = await phone(await close());
    expect(cold.app.chatReplies.peek().has("c1")).toBe(false);
    expect(cold.app.drafts.get("c1")).toBe(choice === "typed" ? "edited\nnewer" : "edited");
  });
}

test("cancelling a returned quote during the rewind save never revives it on retry", async () => {
  const { app, bridge, daemon, close, edit } = await quotedEdit();
  let release!: () => void;
  bridge.handlers["storage.setMany"] = ({ entries }) => {
    if (entries["drafts/c1"]) return new Promise<void>(done => { release = done; });
  };
  const pending = edit();
  await until(() => !!release);
  app.clearReply("c1");
  delete bridge.handlers["storage.setMany"];
  release();
  await expect(pending).rejects.toThrow(/draft/i);
  expect(daemon.types()).not.toContain("unwind_conversation");
  await edit();
  expect(app.chatReplies.peek().has("c1")).toBe(false);
  const cold = await phone(await close());
  expect(cold.app.chatReplies.peek().has("c1")).toBe(false);
  expect(cold.app.drafts.get("c1")).toBe("edited");
});

for (const action of ["cancel", "save failed", "saved", "different receipt"] as const) {
  test(`a receipt during a provisional dictation affects only rolled-back text (${action})`, async () => {
    const { app, bridge, daemon, echo, close } = await lostReceipt("earlier", { quoted: true, photo: true });
    daemon.on("transcribe_audio", (cmd, d) => d.reply(cmd, { type: "transcription_result", text: "spoken" }));
    await app.voice.start("c1");
    let release!: () => void;
    bridge.handlers["storage.set"] = ({ key }) => {
      if (key === "drafts/c1") return new Promise<void>((ok, no) => {
        release = () => action === "save failed" ? no(Error("full")) : ok();
      });
    };
    const saving = app.voice.finish("c1");
    await until(() => !!release);
    expect(app.drafts.get("c1")).toBe("earlier spoken");
    app.handleEvent(action === "different receipt" ? { ...echo, directSendId: "other" } as Event : echo);
    if (action === "cancel" || action === "different receipt") await app.voice.cancel("c1");
    delete bridge.handlers["storage.set"];
    release();
    await saving;
    const expected = action === "saved" ? "earlier spoken" : action === "different receipt" ? "earlier" : "";
    expect(!!app.voice.savedFor("c1")).toBe(action !== "saved");
    expect(app.drafts.get("c1")).toBe(expected);
    expect(app.chatReplies.peek().has("c1")).toBe(!!expected);
    expect(app.attachments.get("c1")).toEqual(expected ? [image] : []);
    const cold = await phone(await close());
    expect(cold.app.drafts.get("c1")).toBe(expected);
    expect(cold.app.chatReplies.peek().has("c1")).toBe(!!expected);
    expect(cold.app.attachments.get("c1")).toEqual(expected ? [image] : []);
    expect(transmissions(cold.daemon)).toEqual([]);
  });
}

test("a new chat confirmed while a dictation is saving cannot return as a second prompt on cancel", async () => {
  const { app, bridge, daemon, close } = await phone();
  app.openConversation(null);
  const root = app.currentDraftId();
  app.drafts.set(root, "original");
  app.attachments.set(root, [image]);
  const sending = app.submit("original");
  await until(() => daemon.types().includes("new_conversation"));
  const id = app.currentDraftId();
  bridge.dropSSH();
  expect(await sending).toBe(false);
  bridge.setSSH({ state: "connected" });
  await until(() => app.client.status.peek() === "ready");
  await app.flush();
  daemon.on("transcribe_audio", (cmd, d) => d.reply(cmd, { type: "transcription_result", text: "extra" }));
  await app.voice.start(root);
  let release!: () => void;
  bridge.handlers["storage.set"] = ({ key }) => {
    if (key === "drafts/draft.root") return new Promise<void>(done => { release = done; });
  };
  const saving = app.voice.finish(root);
  await until(() => !!release);
  app.handleEvent({ type: "conversation_updated", summary: summary(id, { messageCount: 1 }) });
  await app.voice.cancel(root);
  delete bridge.handlers["storage.set"];
  release();
  await saving;
  expect(app.voice.savedFor(root)).toBeDefined();
  expect(app.drafts.get(root)).toBe("");
  expect(app.attachments.get(root)).toEqual([]);
  expect(app.composer.error(root)).toBeNull();
  expect(daemon.types().filter(t => t === "new_conversation")).toHaveLength(1);
  const saved = await close();
  expect(saved.has("drafts/draft.root")).toBe(false);
});

for (const locked of ["start", "follow"] as const) {
  test(`Retry remembers a verified first prompt while the ${locked} copy is locked`, async () => {
    const { saved, id } = await interruptedCreation(true);
    const records = [...saved].filter(([k]) => k.startsWith("chat/heldSends/")).map(([key, value]) => ({ key, ...JSON.parse(value) }));
    const first = records.find(row => row.text === "start");
    const lockedKey = records.find(row => (row.original ?? row.text) === locked).key;
    const { app, bridge, daemon, close } = await phone(saved, undefined, b => {
      b.handlers["storage.get"] = p => { if (p.key === lockedKey) throw Error("locked"); };
    });
    expect(app.draftStorageState).toBe("failed");
    app.handleEvent({
      type: "history_updated", convId: id, historyStartUserIndex: 0, historyStartIndex: 0, contextTokens: 1, toolOutputsIncluded: false,
      entries: [{ type: "user", text: "start", images: [image], metadata: { startedAt: first.at, endedAt: first.at, tokens: 0, model: "m" } }],
    });
    await app.loadDraftStorage(); // still locked, and the daemon need not send the same history again
    delete bridge.handlers["storage.get"];
    await app.loadDraftStorage();
    expect(app.draftStorageState).toBe("ok");
    expect(app.chatRecovery.rows.peek().map(row => row.original ?? row.text)).toEqual(["follow", "still typing"]);
    expect(app.chatRecovery.rows.peek().every(row => row.convId === id && !row.creation)).toBe(true);
    expect(transmissions(daemon)).toEqual([]);
    const cold = await phone(await close());
    expect(cold.app.chatRecovery.rows.peek()).toHaveLength(2);
    expect(cold.app.chatRecovery.rows.peek().every(row => !row.creation)).toBe(true);
  });
}

for (const replaced of [false, true]) {
  test(`an offline Chat modifier survives pagehide and checks its daemon on reconnect (replaced: ${replaced})`, async () => {
    const { app, bridge, daemon, close } = await readyChat(false);
    app.daemon.providers.value = PROVIDERS;
    app.drafts.set("c1", modified);
    await app.flush();
    bridge.dropSSH();
    await until(() => app.client.status.peek() === "offline");
    const submitted = app.submit(modified);
    app.drafts.set("c1", "later");
    await app.flush("pagehide");
    const interrupted = new Map(bridge.storage);
    expect(daemon.types()).not.toContain("set_effort");
    daemon.on("set_effort", (cmd, d) => d.reply(cmd, { type: "ack" }));
    daemon.on("send_message", (cmd, d) => d.reply(cmd, { type: "ack" }));
    bridge.setSSH({ state: "connected", ...(replaced ? { hostKeyFingerprint: "SHA256:other" } : {}) });
    expect(await submitted).toBe(!replaced);
    expect(daemon.types().filter(t => t === "set_effort")).toHaveLength(replaced ? 0 : 1);
    if (replaced) expect(transmissions(daemon)).toEqual([]);
    else expect(transmissions(daemon)).toMatchObject([{ type: "send_message", convId: "c1", directSendId: expect.any(String), replyTo: quote.id }]);
    expect(app.drafts.get("c1")).toBe("later");
    await close();
    const cold = await phone(interrupted);
    expect(cold.app.chatRecovery.rows.peek()).toMatchObject([{ original: modified, attachments: [image, file], replyTo: quote }]);
    expect(cold.app.drafts.get("c1")).toBe("later");
    expect(transmissions(cold.daemon)).toEqual([]);
    expect(cold.daemon.types()).not.toContain("set_effort");
  });
}

test("a cold Chat modifier preserves the saved composer while the SSH host is unresolved", async () => {
  const bridge = new FakeBridge();
  await bridge.start();
  const app = running = new App(bridge);
  await app.loadDraftStorage();
  app.ui.openConvId.value = "c1";
  app.sidebar.upsert(rows[0]!);
  app.setView("chat");
  app.drafts.set("c1", modified);
  app.attachments.set("c1", [image]);
  await app.flush();
  const gate = Promise.withResolvers<never>();
  bridge.handlers["ssh.status"] = () => gate.promise;
  let applied = false;
  const submit = app.deliver({ convId: "c1", body: "dictated", origin: { restoreText: modified } },
    async () => { applied = true; return false; });
  await app.flush("pagehide");
  expect(applied).toBe(false);
  expect(bridge.storage.has("drafts/c1")).toBe(true);
  expect(bridge.storage.has("attachments/c1")).toBe(true);
  gate.reject(Error("waiting"));
  expect(await submit).toBe(false);
  expect(app.drafts.get("c1")).toBe(modified);
  expect(app.attachments.get("c1")).toEqual([image]);
});

for (const delay of ["storage", "upload"] as const) {
  for (const action of ["remove", "edit"] as const) {
    test(`${action} withdraws a Chat queue entry still waiting on ${delay} before native handoff`, async () => {
      const { app, daemon, bridge, close } = await readyChat(true);
      const gate = Promise.withResolvers<void>();
      let blocked = false;
      if (delay === "storage") {
        bridge.handlers["storage.set"] = async ({ key }) => {
          if (key.startsWith("chat/heldSends/")) { blocked = true; await gate.promise; }
        };
      } else {
        bridge.handlers["channel.write"] = async ({ data }) => {
          if (JSON.parse(data).type === "list_tasks") { blocked = true; await gate.promise; }
        };
        app.client.send({ type: "list_tasks" });
        await until(() => blocked);
      }
      for (const method of ["queue_message", "unqueue_message"]) daemon.on(method, (cmd, d) => d.reply(cmd, { type: "ack" }));
      const submitted = app.submit("dictated");
      await until(() => blocked && app.sidebar.queue.peek().length === 1);
      if (delay === "upload") await app.flush();
      const row = app.sidebar.queue.peek()[0]!;
      app.drafts.set("c1", "newer");
      const cancelled = action === "edit" ? app.queueOps.pullBack(row) : app.queueOps.remove(row);
      gate.resolve();
      expect(await cancelled).toBe(true);
      await submitted;
      await app.client.probe();
      expect(transmissions(daemon)).toEqual([]);
      expect(daemon.types()).not.toContain("unqueue_message");
      expect(app.sidebar.queue.peek()).toEqual([]);
      expect(app.failedSends.peek()).toEqual([]);
      const cold = await phone(await close());
      expect(cold.app.chatRecovery.rows.peek()).toEqual([]);
      expect(cold.app.drafts.get("c1")).toBe(action === "edit" ? "dictated\nnewer" : "newer");
      expect(cold.app.attachments.get("c1").map(a => a.kind)).toEqual(action === "edit" ? ["file", "image"] : []);
      expect(cold.app.chatReplies.peek().get("c1")).toEqual(action === "edit" ? quote : undefined);
    });
  }
}

test("after native handoff a Chat queue entry still requires confirmed removal", async () => {
  const { app, daemon } = await readyChat(true);
  const submitted = app.submit("dictated");
  await until(() => transmissions(daemon).length === 1);
  const row = app.sidebar.queue.peek()[0]!;
  daemon.on("unqueue_message", (cmd, d) => d.reply(cmd, { type: "error", message: "already delivered" }));
  expect(await app.queueOps.pullBack(row)).toBe(false);
  expect(daemon.types()).toContain("unqueue_message");
  daemon.reply(transmissions(daemon)[0]!, { type: "ack" });
  expect(await submitted).toBe(true);
  expect(app.drafts.get("c1")).toBe("");
  expect(app.attachments.get("c1")).toEqual([]);
});

for (const delay of ["save", "receipt"] as const) {
  test(`a stalled reconnect ${delay} holds later taps only in its own chat`, async () => {
    const { app, bridge, daemon } = await waiting("link", true);
    const gate = Promise.withResolvers<void>();
    let blocked = false;
    bridge.handlers["storage.set"] = async ({ key, value }) => {
      if (delay === "save" && key.startsWith("chat/heldSends/") && JSON.parse(value).convId === "c1" && JSON.parse(value).attempt) {
        blocked = true;
        await gate.promise;
      }
    };
    for (const method of ["send_message", "queue_message"]) daemon.on(method, (cmd, d) => {
      if (cmd.type !== "send_message" && cmd.type !== "queue_message") return;
      if (cmd.convId === "c1" && delay === "receipt") {
        blocked = true;
        void gate.promise.then(() => d.reply(cmd, { type: "ack" }));
      } else d.reply(cmd, { type: "ack" });
    });
    bridge.setSSH({ state: "connected" });
    await until(() => blocked);
    try {
      await app.client.probe();
      expect(transmissions(daemon).filter(c => c.convId === "c2").map(c => c.text)).toEqual(["third"]);
      expect(transmissions(daemon).some(c => c.text === "second")).toBe(false);
    } finally {
      gate.resolve();
    }
    await until(() => transmissions(daemon).length === 3);
    expect(transmissions(daemon).filter(c => c.convId === "c1").map(c => c.text.split("\n")[0])).toEqual(["dictated", "second"]);
  });
}
