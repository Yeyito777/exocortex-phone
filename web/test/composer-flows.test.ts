/** Submission pipeline, model/effort/speed and daemon-defaults flows on FakeBridge (§9, §10, §13). */
import { afterEach, describe, expect, test } from "bun:test";
import { FakeBridge } from "../src/bridge/fake";
import { submitPrompt } from "../src/commands/submit";
import type { Event } from "../src/daemon/types";
import { App } from "../src/state/app";
import { parseDraftConfig } from "../src/state/generation";
import { PROVIDERS } from "./providers";
import { FakeDaemon, summary } from "./fake-daemon";
import { tick, until } from "./helpers";

let app: App | null = null;
afterEach(() => { app?.dispose(); app = null; });

const DEFAULTS = { defaults: { provider: "anthropic" as const, model: "claude-opus-5-5", effort: "high" as const, fastMode: false }, configured: false };

async function ready(opts: { conversations?: ReturnType<typeof summary>[] } = {}) {
  const bridge = new FakeBridge();
  await bridge.start();
  const daemon = new FakeDaemon(bridge);
  daemon.on("ping", (cmd, d) => {
    d.reply(cmd, { type: "pong" });
    if ((cmd as { updateStatusOnly?: boolean }).updateStatusOnly) return;
    d.push(
      { type: "tools_available", providers: PROVIDERS, tools: [], conversationDefaults: DEFAULTS } as unknown as Event,
      { type: "conversations_list", conversations: opts.conversations ?? [summary("c1")], folders: [] } as Event,
      { type: "queue_updated", messages: [] } as Event,
    );
  });
  daemon.on("load_conversation", (cmd, d) => d.reply(cmd, {
    type: "conversation_loaded", convId: (cmd as { convId: string }).convId, provider: "anthropic", model: "claude-haiku-5-5", effort: "low", fastMode: false,
    entries: [], historyStartIndex: 0, historyTotalEntries: 0, hasOlderHistory: false, contextTokens: 10, toolOutputsIncluded: false,
  } as Event));
  for (const t of ["set_model", "set_effort", "set_fast_mode", "rename_conversation", "set_system_instructions"]) {
    daemon.on(t, (cmd, d) => d.reply(cmd, { type: "ack", convId: (cmd as { convId?: string }).convId } as Event));
  }
  app = new App(bridge);
  await app.hydrate();
  app.start();
  await until(() => app!.client.status.value === "ready" && app!.daemon.providers.value.length > 0 && app!.sidebar.conversations.value.size > 0);
  return { bridge, daemon, app };
}

async function inChat(a: App, convId = "c1") {
  a.openConversation(convId);
  await until(() => !!a.transcripts.peek(convId)?.current.loaded);
}

const sent = (d: FakeDaemon, type: string) => d.received.filter((c) => c.type === type) as unknown as Record<string, unknown>[];
const systemRows = (a: App, convId = "c1") => a.transcripts.peek(convId)!.current.messages.filter((m) => m.kind === "system").map((m) => (m as { text: string }).text);

describe("commands run only on Run and are never sent to the model (PAR-199, 204, 205)", () => {
  test("/model p m in a chat sends set_model with an ack, a local notice, no send_message", async () => {
    const { daemon, app } = await ready();
    await inChat(app);
    app.drafts.set("c1", "/model anthropic claude-opus-5-5");
    expect(await app.submit("/model anthropic claude-opus-5-5")).toBe(true);
    expect(sent(daemon, "set_model")).toMatchObject([{ convId: "c1", provider: "anthropic", model: "claude-opus-5-5" }]);
    expect(sent(daemon, "send_message")).toEqual([]);
    expect(systemRows(app).at(-1)).toBe("Model set to anthropic/claude-opus-5-5");
    expect(app.drafts.get("c1")).toBe("");
    // Optimistic until conversation_updated: the header follows at once.
    expect(app.generation.forConversation("c1").model).toBe("claude-opus-5-5");
  });

  test("an unknown command is rejected with the error label and the text is kept", async () => {
    const { daemon, app } = await ready();
    await inChat(app);
    app.drafts.set("c1", "/frobnicate now");
    expect(await app.submit("/frobnicate now")).toBe(false);
    expect(app.composer.error("c1")).toStartWith("/frobnicate isn't supported on phone yet.");
    expect(app.drafts.get("c1")).toBe("/frobnicate now");
    expect(sent(daemon, "send_message")).toEqual([]);
  });

  test("commands cannot carry attachments", async () => {
    const { app } = await ready();
    await inChat(app);
    expect(await submitPrompt(app, "/rename x", { attachmentCount: 1 })).toBe(false);
    expect(app.composer.error("c1")).toContain("cannot carry attachments");
  });

  test("a failing command restores the draft and shows its error", async () => {
    const { daemon, app } = await ready();
    daemon.on("rename_conversation", (cmd, d) => d.reply(cmd, { type: "error", message: "nope" } as Event));
    await inChat(app);
    app.drafts.set("c1", "/rename New");
    expect(await app.submit("/rename New")).toBe(false);
    expect(app.drafts.get("c1")).toBe("/rename New");
    expect(app.composer.error("c1")).toBe("nope");
    expect(app.sidebar.conversations.value.get("c1")?.title).toBe("chat c1"); // optimistic rename rolled back
  });

  test("a single-line shorthand resolves to its first suggestion before running", async () => {
    const { daemon, app } = await ready();
    await inChat(app);
    await app.submit("/mod opus");
    expect(sent(daemon, "set_model")).toMatchObject([{ model: "claude-opus-5-5" }]);
  });
});

describe("messages: escapes, macros, inline modifiers (PAR-203, 207, 209)", () => {
  test("// sends a literal slash without macro expansion", async () => {
    const { daemon, app } = await ready();
    await inChat(app);
    void app.submit("//go now");
    await until(() => sent(daemon, "send_message").length === 1);
    expect(sent(daemon, "send_message")[0]!.text).toBe("/go now");
  });

  test("macros expand anywhere before sending; a failed send restores the typed text", async () => {
    const { daemon, app } = await ready();
    daemon.on("send_message", (cmd, d) => d.reply(cmd, { type: "error", convId: "c1", message: "boom" } as Event));
    await inChat(app);
    expect(await app.submit("please /go")).toBe(false);
    expect(sent(daemon, "send_message")[0]!.text).toBe("please Go ahead and implement that");
    expect(app.drafts.get("c1")).toBe("please /go");
    expect(app.composer.error("c1")).toBe("Not sent: boom");
  });

  test("inline modifiers apply in order (set_effort) and are stripped from the message", async () => {
    const { daemon, app } = await ready();
    await inChat(app);
    void app.submit("summarise /effort medium this");
    await until(() => sent(daemon, "send_message").length === 1);
    const order = daemon.types().filter((t) => t === "set_effort" || t === "send_message");
    expect(order).toEqual(["set_effort", "send_message"]);
    expect(sent(daemon, "set_effort")[0]!.effort).toBe("medium");
    expect(sent(daemon, "send_message")[0]!.text).toBe("summarise this");
  });

  test("one invalid modifier rejects everything and keeps the text", async () => {
    const { daemon, app } = await ready();
    await inChat(app);
    app.drafts.set("c1", "x /effort medium /model anthropic nope");
    expect(await app.submit("x /effort medium /model anthropic nope")).toBe(false);
    expect(sent(daemon, "set_effort")).toEqual([]);
    expect(app.composer.error("c1")).toContain("Unknown model");
    expect(app.drafts.get("c1")).toBe("x /effort medium /model anthropic nope");
  });

  test("modifiers alone change settings without sending", async () => {
    const { daemon, app } = await ready();
    await inChat(app);
    expect(await app.submit("/effort medium /effort low")).toBe(true);
    await tick(20);
    // The simulated selection ends at low, which the chat already has: nothing to send.
    expect(sent(daemon, "set_effort")).toEqual([]);
    expect(sent(daemon, "send_message")).toEqual([]);
  });

  test("/queue modifiers go to the daemon's global-idle queue; /compact /queue queues the command", async () => {
    const { daemon, app } = await ready();
    daemon.on("queue_message", (cmd, d) => d.reply(cmd, { type: "ack", convId: "c1" } as Event));
    await inChat(app);
    const ok = await app.submit("later /queue");
    expect(app.composer.error("c1")).toBeNull();
    expect(ok).toBe(true);
    expect(sent(daemon, "queue_message")[0]).toMatchObject({ text: "later", source: "global-idle", target: "conversation", waitTarget: { type: "global" }, timing: "message-end" });
    expect(await app.submit("/compact /queue 5m")).toBe(true);
    expect(sent(daemon, "queue_message")[1]).toMatchObject({ text: "/compact", command: { name: "/compact" }, waitTarget: { type: "delay", delayMs: 300_000 } });
  });
});

describe("drafts keep only explicit overrides (PAR-277, 280, 192)", () => {
  test("a blank draft sends no selection; /model in a draft is local and sent sparsely on create", async () => {
    const { daemon, app } = await ready();
    daemon.on("new_conversation", (cmd, d) => d.reply(cmd, { type: "conversation_created", convId: (cmd as { convId: string }).convId, provider: "anthropic", model: "claude-haiku-5-5", effort: "low", fastMode: false } as Event));
    app.openConversation(null, { folderId: null });
    await app.submit("/model anthropic claude-haiku-5-5");
    expect(daemon.received.filter((c) => c.type.startsWith("set_"))).toEqual([]);
    expect(app.generation.draftConfig("new")).toEqual({ provider: "anthropic", model: "claude-haiku-5-5" });
    expect(app.generation.forDraft("new")).toMatchObject({ model: "claude-haiku-5-5", effort: "low", inherited: false });
    expect(app.composer.notices.value.get("new")?.[0]?.text).toBe("Model set to anthropic/claude-haiku-5-5 (effort low)");
    await app.submit("hello");
    const nc = sent(daemon, "new_conversation")[0]!;
    expect(nc).toMatchObject({ provider: "anthropic", model: "claude-haiku-5-5" });
    expect("effort" in nc || "fastMode" in nc).toBe(false);
    // Consumed: the next new chat inherits again.
    expect(app.generation.draftConfig("new")).toEqual({});

    app.openConversation(null, { folderId: null });
    void app.submit("again");
    await until(() => sent(daemon, "new_conversation").length === 2);
    const blank = sent(daemon, "new_conversation")[1]!;
    expect(["provider", "model", "effort", "fastMode"].some((k) => k in blank)).toBe(false);
  });

  test("draft configs persist sparsely with schemaVersion 2; legacy forced Astra migrates to inherit", async () => {
    const { bridge, app } = await ready();
    app.generation.setDraftConfig("new.f1", { effort: "max" });
    await app.flush();
    expect(JSON.parse(bridge.storage.get("draftcfg/new.f1")!)).toEqual({ schemaVersion: 2, effort: "max" });
    expect(parseDraftConfig({ provider: "openai", model: "gpt-6-astra", effort: "high", fastMode: false })).toEqual({});
    expect(parseDraftConfig({ schemaVersion: 2, provider: "openai", model: "gpt-6-astra", effort: "high", fastMode: false })).toMatchObject({ model: "gpt-6-astra" });
  });
});

describe("daemon defaults: confirmed only by a correlated reply, never queued (PAR-278)", () => {
  test("broadcasts and acks never confirm; the reqId-correlated conversation_defaults does", async () => {
    const { daemon, app } = await ready();
    daemon.on("set_conversation_defaults", (cmd, d) => {
      const defaults = (cmd as { defaults: unknown }).defaults;
      d.push({ type: "conversation_defaults", defaults, configured: true } as Event); // broadcast
      d.reply(cmd, { type: "ack" } as Event); // generic ack with our reqId
      setTimeout(() => d.reply(cmd, { type: "conversation_defaults", defaults, configured: true, message: "Default model saved" } as Event), 30);
    });
    let settled = false;
    const p = app.generation.setDefaults({ provider: "anthropic", model: "claude-haiku-5-5", effort: "low", fastMode: false }).then((m) => { settled = true; return m; });
    await tick(15);
    expect(settled).toBe(false);
    expect(await p).toBe("Default model saved");
    expect(app.daemon.defaults.value).toMatchObject({ configured: true, defaults: { model: "claude-haiku-5-5" } });
  });

  test("never sent while disconnected", async () => {
    const { daemon, app } = await ready();
    (app.client.status as unknown as { value: string }).value = "connecting";
    await expect(app.generation.resetDefaults()).rejects.toThrow("Not connected");
    expect(sent(daemon, "reset_conversation_defaults")).toEqual([]);
  });

  test("matching draft overrides clear only if the draft did not change meanwhile", async () => {
    const { daemon, app } = await ready();
    let release: (() => void) | null = null;
    daemon.on("set_conversation_defaults", (cmd, d) => {
      const defaults = (cmd as { defaults: unknown }).defaults;
      release = () => d.reply(cmd, { type: "conversation_defaults", defaults, configured: true } as Event);
    });
    const sel = { provider: "anthropic" as const, model: "claude-haiku-5-5", effort: "low" as const, fastMode: false };
    app.generation.setDraftConfig("new", sel);
    let p = app.generation.setDefaults(sel, { draftId: "new" });
    await until(() => !!release);
    release!();
    await p;
    expect(app.generation.draftConfig("new")).toEqual({});

    app.generation.setDraftConfig("new", sel);
    release = null;
    p = app.generation.setDefaults(sel, { draftId: "new" });
    await until(() => !!release);
    app.generation.patchDraftConfig("new", { effort: "medium" }); // edited while saving
    release!();
    await p;
    expect(app.generation.draftConfig("new")).toMatchObject({ model: "claude-haiku-5-5", effort: "medium" });
  });

  test("/default-model shows the snapshot; /default-model current validates against the catalog", async () => {
    const { daemon, app } = await ready();
    daemon.on("set_conversation_defaults", (cmd, d) => d.reply(cmd, { type: "conversation_defaults", defaults: (cmd as { defaults: unknown }).defaults, configured: true, message: "Default model saved" } as Event));
    await inChat(app);
    await app.submit("/default-model");
    expect(systemRows(app).at(-1)).toStartWith("App default:\nProvider: anthropic");
    await app.submit("/default-model anthropic claude-haiku-5-5 max off");
    expect(app.composer.error("c1")).toContain("Invalid effort for anthropic/claude-haiku-5-5: max");
    await app.submit("/default-model anthropic claude-haiku-5-5 medium");
    expect(sent(daemon, "set_conversation_defaults")[0]!.defaults).toEqual({ provider: "anthropic", model: "claude-haiku-5-5", effort: "medium", fastMode: false });
  });
});

describe("guards and small commands (PAR-211, 212, 216, 217, 232)", () => {
  test("/fast refused when unsupported; /effort lists choices for an invalid level", async () => {
    const { daemon, app } = await ready();
    await inChat(app);
    await app.submit("/fast");
    expect(app.composer.error("c1")).toBe("Fast mode is only available for anthropic conversations that support it.");
    await app.submit("/effort bogus");
    expect(systemRows(app).at(-1)).toStartWith("Current: low. Available: low (current, default), medium");
    expect(sent(daemon, "set_effort")).toEqual([]);
  });

  test("conversation commands in a draft: 'needs an existing conversation'", async () => {
    const { app } = await ready();
    app.openConversation(null, { folderId: null });
    await app.submit("/trim messages 3");
    expect(app.composer.error("new")).toBe("/trim needs an existing conversation.");
  });

  test("/theme sets the phone theme; /help is local", async () => {
    const { daemon, app } = await ready();
    app.openConversation(null, { folderId: null });
    const before = daemon.received.length;
    await app.submit("/theme cerberus");
    expect(app.settings.value.value.theme).toBe("cerberus");
    await app.submit("/help");
    expect(daemon.received.length).toBe(before);
    expect(app.composer.notices.value.get("new")?.[0]?.text).toContain("PHONE COMMANDS");
  });
});

describe("protected drafts (PAR-188)", () => {
  test("a failed load never overwrites stored drafts; Retry merges and saves", async () => {
    const bridge = new FakeBridge();
    bridge.storage.set("drafts/c1", JSON.stringify({ text: "saved earlier", updatedAt: 1 }));
    await bridge.start();
    app = new App(bridge);
    const list = app.persist.list.bind(app.persist);
    app.persist.list = async () => { throw new Error("locked"); };
    await app.drafts.load();
    expect(app.drafts.loadError.value).toContain("Saved drafts could not be read");
    app.drafts.set("c1", "typed while locked");
    await app.persist.flush();
    expect(JSON.parse(bridge.storage.get("drafts/c1")!).text).toBe("saved earlier");
    app.persist.list = list;
    await app.drafts.load();
    expect(app.drafts.loadError.value).toBeNull();
    expect(app.drafts.get("c1")).toBe("saved earlier\ntyped while locked");
    await app.persist.flush();
    expect(JSON.parse(bridge.storage.get("drafts/c1")!).text).toBe("saved earlier\ntyped while locked");
  });
});

describe("vision check (PAR-193)", () => {
  test("images on a model without vision are refused before sending", async () => {
    const { daemon, app } = await ready({ conversations: [summary("c1", { provider: "openai", model: "gpt-6-luna" })] });
    app.daemon.providers.value = app.daemon.providers.value.map((p) => p.id !== "openai" ? p : { ...p, models: p.models.map((m) => (m.id === "gpt-6-luna" ? { ...m, supportsImages: false } : m)) });
    await inChat(app);
    expect(await submitPrompt(app, "look", { imageCount: 1 })).toBe(false);
    expect(app.composer.error("c1")).toBe("Image inputs are not supported by openai/gpt-6-luna. Remove the attachment or switch to a vision-capable model.");
    expect(sent(daemon, "send_message")).toEqual([]);
  });
});

describe("OpenAI prewarm (PAR-195)", () => {
  test("once per 30 s per conversation/model/effort/speed; a draft's reserved id is used on create", async () => {
    const { Prewarmer } = await import("../src/state/prewarm");
    const calls: [string, boolean][] = [];
    let now = 0;
    const p = new Prewarmer((id, draft) => calls.push([id, draft]), () => now, () => "draft-id-1");
    const ctx = { convId: "c1", draftId: "c1", provider: "openai", model: "gpt-6-sol", effort: "low", fastMode: false, eligible: true };
    p.observe(ctx);
    p.observe(ctx);
    now = 10_000;
    p.observe({ ...ctx, effort: "medium" });
    now = 45_000;
    p.observe({ ...ctx, effort: "medium" });
    p.observe({ ...ctx, provider: "anthropic" });
    p.observe({ ...ctx, eligible: false, effort: "xhigh" });
    expect(calls).toEqual([["c1", false], ["c1", false], ["c1", false]]);
    p.observe({ ...ctx, convId: null, draftId: "new" });
    expect(calls.at(-1)).toEqual(["draft-id-1", true]);
    expect(p.takeDraftId("new")).toBe("draft-id-1");
    expect(p.takeDraftId("new")).toBeNull();
  });
});
