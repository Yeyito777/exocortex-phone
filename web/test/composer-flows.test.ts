/** Submission pipeline, model/effort/speed and daemon-defaults flows on FakeBridge (§9, §10, §13). */
import { afterEach, describe, expect, test } from "bun:test";
import { FakeBridge } from "../src/bridge/fake";
import { setReaderPresenter } from "../src/commands/run";
import "../src/ui/ops/commands";
import { submitPrompt } from "../src/commands/submit";
import { openReader } from "../src/ui/reader";
import type { Event } from "../src/daemon/types";
import { App } from "../src/state/app";
import { ATTACH_ERRORS, MAX_MESSAGE_BYTES } from "../src/state/attachments";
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
  for (const reason of ["busy", "offline"]) {
    test(`a /btw command while ${reason} retains its question and is never replayed`, async () => {
      const { app, daemon, bridge } = await ready();
      await inChat(app);
      if (reason === "busy") {
        app.handleEvent({ type: "btw_started", convId: "c1", sessionId: "other", query: "first", provider: "anthropic", model: "m", startedAt: 1 });
      } else {
        bridge.dropSSH();
        await until(() => app.client.status.peek() !== "ready");
      }
      const question = "/btw how about\nline two?";
      app.drafts.set("c1", question);
      expect(await app.submit(question)).toBe(false);
      expect(app.composer.error("c1")).toContain(reason === "busy" ? "Wait for" : "connect");
      expect(app.drafts.get("c1")).toBe(question);
      expect(app.ops.btw.replay.size).toBe(0);
      expect(app.ops.btw.peek("c1")?.sessionId).toBe(reason === "busy" ? "other" : undefined);
      expect(daemon.types().filter(t => t.startsWith("btw_"))).toEqual([]);
    });
  }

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

  test("a path starting with a macro name reaches the daemon literally", async () => {
    const { daemon, app } = await ready();
    daemon.on("send_message", (cmd, d) => d.reply(cmd, { type: "ack" }));
    await inChat(app);
    const body = "/go/bin/tool reads /html.data";
    expect(await app.submit(body)).toBe(true);
    expect(sent(daemon, "send_message")[0]!.text).toBe(body);
  });

  test("a macro expansion over the 12 MiB budget never leaves the composer", async () => {
    const { daemon, app } = await ready();
    daemon.on("send_message", (cmd, d) => d.reply(cmd, { type: "ack" }));
    await inChat(app);
    const body = "x".repeat(MAX_MESSAGE_BYTES - 4) + " /go";
    app.drafts.set("c1", body);
    expect(await app.submit(body)).toBe(false);
    expect(daemon.types()).not.toContain("send_message");
    expect(app.drafts.get("c1") === body).toBe(true);
    expect(app.composer.error("c1")).toBe(ATTACH_ERRORS.budget);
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

  for (const leading of [true, false]) {
    test(`a slash in a ${leading ? "leading" : "trailing"} /queue target cannot change the model or the wait`, async () => {
      const label = "Review /model opus";
      const { daemon, app } = await ready({ conversations: [summary("c1"), summary("c2", { title: label })] });
      daemon.on("queue_message", (cmd, d) => d.reply(cmd, { type: "ack" }));
      await inChat(app);
      const queue = "/queue " + label;
      expect(await app.submit(leading ? queue + " check" : "check " + queue)).toBe(true);
      expect(sent(daemon, "set_model")).toEqual([]);
      expect(sent(daemon, "queue_message")[0]).toMatchObject({ text: "check", waitTarget: { type: "conversation", convId: "c2", label } });
      // A real modifier after the target still expands.
      expect(await app.submit("again " + queue + " /effort med")).toBe(true);
      expect(sent(daemon, "set_effort")[0]?.effort).toBe("medium");
      expect(sent(daemon, "queue_message")[1]).toMatchObject({ text: "again", waitTarget: { type: "conversation", convId: "c2" } });
    });
  }

  for (const target of ["Ask", "No match"]) {
    test(`expanding a modifier after /queue ${target} cannot select a longer conversation name`, async () => {
      const { daemon, app } = await ready({ conversations: [summary("c1"), summary("c2", { title: "Ask" }),
        summary("c3", { title: target + " /effort medium" })] });
      daemon.on("queue_message", (cmd, d) => d.reply(cmd, { type: "ack" }));
      await inChat(app);
      expect(await app.submit("check /queue " + target + " /effort med")).toBe(true);
      const waitTarget = target === "Ask" ? { type: "conversation", convId: "c2" } : { type: "global" };
      expect(sent(daemon, "queue_message")[0]).toMatchObject({ text: target === "Ask" ? "check" : "check No match", waitTarget });
      expect(sent(daemon, "set_effort")[0]?.effort).toBe("medium");
    });
  }

  test("a leading /queue keeps the current target while expanding the next modifier", async () => {
    const { daemon, app } = await ready({ conversations: [summary("c1"), summary("c2", { title: "Ask" }),
      summary("c3", { title: "Ask /effort medium" })] });
    daemon.on("queue_message", (cmd, d) => d.reply(cmd, { type: "ack" }));
    await inChat(app);
    expect(await app.submit("/queue Ask /effort med check")).toBe(true);
    expect(sent(daemon, "queue_message")[0]).toMatchObject({ text: "check", waitTarget: { type: "conversation", convId: "c2" } });
    expect(sent(daemon, "set_effort")[0]?.effort).toBe("medium");
  });

  test("an earlier expansion and a delay keep later queue matches aligned", async () => {
    const { daemon, app } = await ready({ conversations: [summary("c1"), summary("c2", { title: "Ask" }),
      summary("c3", { title: "Ask /effort low" })] });
    daemon.on("queue_message", (cmd, d) => d.reply(cmd, { type: "ack" }));
    await inChat(app);
    expect(await app.submit("check /effort med /queue 1h /queue Ask /effort lo")).toBe(true);
    expect(sent(daemon, "queue_message")[0]).toMatchObject({ text: "check", waitTarget: { type: "conversation", convId: "c2" } });
    expect(sent(daemon, "set_effort")).toEqual([]);
  });

  test("/queue captures the selected quote before waiting on a model setting", async () => {
    const { daemon, app } = await ready();
    await inChat(app);
    const original = { id: "k3f9a", author: "agent" as const, excerpt: "Which?", at: 1 };
    const newer = { ...original, id: "s7k2q", excerpt: "When?" };
    app.chatReplies.value = new Map([["c1", original]]);
    daemon.on("set_effort", () => {});
    daemon.on("queue_message", (cmd, d) => d.reply(cmd, { type: "ack" }));
    const saving = app.submit("next /effort medium /queue");
    await until(() => daemon.types().includes("set_effort"));
    app.chatReplies.value = new Map([["c1", newer]]);
    daemon.reply(daemon.received.find(c => c.type === "set_effort")!, { type: "ack" });
    expect(await saving).toBe(true);
    expect(sent(daemon, "queue_message")[0]).toMatchObject({ text: "next", replyTo: original.id });
    expect(app.chatReplies.peek().get("c1")).toBe(newer);
    expect(await app.submit("/queue list")).toBe(true);
    expect(sent(daemon, "queue_message")[1]).toMatchObject({ text: "list", replyTo: newer.id });
    expect(app.chatReplies.peek().has("c1")).toBe(false);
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
    expect(app.generation.draftConfig("draft:root")).toEqual({ provider: "anthropic", model: "claude-haiku-5-5" });
    expect(app.generation.forDraft("draft:root")).toMatchObject({ model: "claude-haiku-5-5", effort: "low", inherited: false });
    expect(app.composer.notices.value.get("draft:root")?.[0]?.text).toBe("Model set to anthropic/claude-haiku-5-5 (effort low)");
    await app.submit("hello");
    const nc = sent(daemon, "new_conversation")[0]!;
    expect(nc).toMatchObject({ provider: "anthropic", model: "claude-haiku-5-5" });
    expect("effort" in nc || "fastMode" in nc).toBe(false);
    // Consumed: the next new chat inherits again.
    expect(app.generation.draftConfig("draft:root")).toEqual({});

    app.openConversation(null, { folderId: null });
    void app.submit("again");
    await until(() => sent(daemon, "new_conversation").length === 2);
    const blank = sent(daemon, "new_conversation")[1]!;
    expect(["provider", "model", "effort", "fastMode"].some((k) => k in blank)).toBe(false);
  });

  for (const kind of ["prompt", "empty", "idle"] as const) {
    test(`a slow ${kind} creation acknowledgement leaves the next draft's options intact`, async () => {
      const { app, daemon, bridge } = await ready();
      app.openConversation(null);
      const draft = app.currentDraftId();
      app.generation.setDraftConfig(draft, { effort: "low" });
      const pending = kind === "empty" ? app.createConversation(draft) : app.submit(kind === "idle" ? "/queue 1m later" : "first");
      const type = kind === "idle" ? "queue_message" : "new_conversation";
      await until(() => daemon.types().includes(type));
      const cmd = daemon.received.find(c => c.type === type)!;
      expect(cmd).toMatchObject({ effort: "low" });
      app.openConversation(null);
      const next = { effort: "medium" as const, fastMode: true };
      app.generation.setDraftConfig(draft, next);
      daemon.reply(cmd, kind === "idle" ? { type: "ack" } : {
        type: "conversation_created", convId: (cmd as { convId: string }).convId,
        provider: "anthropic", model: "claude-haiku-5-5", effort: "low", fastMode: false,
      });
      expect(await pending).toBeTruthy();
      expect(app.generation.wireOverrides(draft)).toEqual(next);
      expect(app.ui.openConvId.peek()).toBeNull();
      await app.flush();
      expect(JSON.parse(bridge.storage.get("draftcfg/draft.root")!)).toMatchObject(next);
    });
  }

  for (const leave of [true, false]) {
    test(`/instructions finishes in its new chat ${leave ? "without reopening it over the sidebar" : "and opens it if still here"}`, async () => {
      const { app, daemon } = await ready();
      app.openConversation(null);
      const pending = app.submit("/instructions Test response");
      await until(() => daemon.types().includes("new_conversation"));
      const cmd = daemon.received.find(c => c.type === "new_conversation")!;
      const id = (cmd as { convId: string }).convId;
      if (leave) app.setPage("sidebar");
      daemon.reply(cmd, { type: "conversation_created", convId: id, provider: "anthropic", model: "m", effort: "low", fastMode: false });
      expect(await pending).toBe(true);
      expect(sent(daemon, "set_system_instructions")[0]).toMatchObject({ convId: id, text: "Test response" });
      expect(app.ui.page.peek()).toBe(leave ? "sidebar" : "chat");
      expect(app.ui.openConvId.peek()).toBe(leave ? null : id);
    });
  }

  test("draft configs persist sparsely with schemaVersion 2; legacy forced Astra migrates to inherit", async () => {
    const { bridge, app } = await ready();
    app.generation.setDraftConfig("draft:f1", { effort: "max" });
    await app.flush();
    expect(JSON.parse(bridge.storage.get("draftcfg/draft.f1")!)).toEqual({ schemaVersion: 2, effort: "max" });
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
    app.generation.setDraftConfig("draft:root", sel);
    let p = app.generation.setDefaults(sel, { draftId: "draft:root" });
    await until(() => !!release);
    release!();
    await p;
    expect(app.generation.draftConfig("draft:root")).toEqual({});

    app.generation.setDraftConfig("draft:root", sel);
    release = null;
    p = app.generation.setDefaults(sel, { draftId: "draft:root" });
    await until(() => !!release);
    app.generation.patchDraftConfig("draft:root", { effort: "medium" }); // edited while saving
    release!();
    await p;
    expect(app.generation.draftConfig("draft:root")).toMatchObject({ model: "claude-haiku-5-5", effort: "medium" });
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
    expect(app.composer.error("draft:root")).toBe("/trim needs an existing conversation.");
  });

  test("/theme sets the phone theme; /help is local", async () => {
    const { daemon, app } = await ready();
    app.openConversation(null, { folderId: null });
    const before = daemon.received.length;
    await app.submit("/theme cerberus");
    expect(app.settings.value.value.theme).toBe("cerberus");
    // Reference output opens the full reader only (ui/reader installs the presenter at startup).
    const shown: string[] = [];
    setReaderPresenter((_title, text) => shown.push(text));
    try {
      await app.submit("/help");
    } finally {
      setReaderPresenter((title, text) => openReader({ title, text }));
    }
    expect(daemon.received.length).toBe(before);
    expect(shown[0]).toContain("PHONE COMMANDS");
    expect(app.composer.notices.value.get("draft:root")).toBeUndefined();
  });
});

describe("vision check (PAR-193)", () => {
  for (const text of ["look", "//go"]) test(`images on a model without vision are refused before sending ${text}`, async () => {
    const { daemon, app } = await ready({ conversations: [summary("c1", { provider: "openai", model: "gpt-6-luna" })] });
    app.daemon.providers.value = app.daemon.providers.value.map((p) => p.id !== "openai" ? p : { ...p, models: p.models.map((m) => (m.id === "gpt-6-luna" ? { ...m, supportsImages: false } : m)) });
    await inChat(app);
    daemon.on("send_message", (cmd, d) => d.reply(cmd, { type: "ack" }));
    const photo = { kind: "image", id: "camera", name: "photo.png", mediaType: "image/png", base64: "AQID", sizeBytes: 3 } as const;
    app.attachments.set("c1", [photo]);
    app.drafts.set("c1", text);
    const result = await submitPrompt(app, text);
    expect(sent(daemon, "send_message")).toHaveLength(0);
    expect(result).toBe(false);
    expect(app.composer.error("c1")).toBe("Image inputs are not supported by openai/gpt-6-luna. Remove the attachment or switch to a vision-capable model.");
    expect(app.drafts.get("c1")).toBe(text);
    expect(app.attachments.get("c1")).toEqual([photo]);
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
    p.observe({ ...ctx, convId: null, draftId: "draft:root" });
    expect(calls.at(-1)).toEqual(["draft-id-1", true]);
    expect(p.takeDraftId("draft:root")).toBe("draft-id-1");
    expect(p.takeDraftId("draft:root")).toBeNull();
  });
});

describe("chat sends held for sign-in (PAR-415)", () => {
  for (const streaming of [false, true]) {
    const type = streaming ? "queue_message" : "send_message";
    test(`${type} leaves the next draft and its reply in the composer when sign-in finishes`, async () => {
      const { app, daemon } = await ready({ conversations: [summary("c1", { ownerChat: true, streaming })] });
      await inChat(app);
      app.daemon.authByProvider.value = { anthropic: false };
      app.drafts.set("c1", "first");
      expect(await app.submit("first")).toBe(true);
      expect(app.drafts.get("c1")).toBe("");
      expect(app.heldSends.value).toHaveLength(1);

      app.drafts.set("c1", "still typing");
      const quote = { id: "m2", author: "agent" as const, excerpt: "for the next reply", at: 5 };
      app.chatReplies.value = new Map([["c1", quote]]);
      daemon.on(type, (cmd, d) => d.reply(cmd, { type: "ack" } as Event));
      app.daemon.authByProvider.value = { anthropic: true };
      await until(() => sent(daemon, type).length === 1);
      expect({
        outbound: sent(daemon, type)[0]!.text, replyTo: sent(daemon, type)[0]!.replyTo,
        draft: app.drafts.get("c1"), quote: app.chatReplies.value.get("c1"),
      }).toEqual({ outbound: "first", replyTo: undefined, draft: "still typing", quote });
    });
  }
});

test("a chat waiting for sign-in does not block delivery in a different signed-in chat", async () => {
  const { app, daemon } = await ready({ conversations: [
    summary("c1", { ownerChat: true }),
    summary("c2", { ownerChat: true, provider: "openai" }),
  ] });
  daemon.on("send_message", (cmd, d) => d.reply(cmd, { type: "ack" } as Event));
  app.daemon.authByProvider.value = { anthropic: false, openai: false };
  await inChat(app, "c1");
  expect(await app.submit("first")).toBe(true);
  await inChat(app, "c2");
  expect(await app.submit("second")).toBe(true);
  expect(app.heldSends.value.map((s) => s.convId)).toEqual(["c1", "c2"]);

  app.daemon.authByProvider.value = { anthropic: false, openai: true };
  await Promise.resolve(); // allow the sign-in effect to start the flush
  expect(app.heldSends.value.map((s) => s.convId)).toEqual(["c1"]);
  await until(() => sent(daemon, "send_message").length === 1);
  expect(sent(daemon, "send_message")[0]).toMatchObject({ convId: "c2", text: "second" });

  app.daemon.authByProvider.value = { anthropic: true, openai: true };
  await until(() => sent(daemon, "send_message").length === 2);
  expect(sent(daemon, "send_message")[1]).toMatchObject({ convId: "c1", text: "first" });
  expect(app.heldSends.value).toHaveLength(0);
});

for (const applyImmediately of [false, true]) {
  test(`auto-update waits for a held send to settle (applyImmediately=${applyImmediately})`, async () => {
    const { app, bridge, daemon } = await ready({ conversations: [summary("c1", { ownerChat: true })] });
    await inChat(app);
    app.daemon.authByProvider.value = { anthropic: false };
    expect(await app.submit("waiting")).toBe(true);
    bridge.emit({ type: "updates.staged", version: "v2", applyImmediately });
    await until(() => app.updates.staged.value?.version === "v2");
    expect(app.updates.busy.value).toBeNull();
    expect(app.updates.chipVisible.value).toBe(true);
    app.daemon.authByProvider.value = { anthropic: true };
    await until(() => sent(daemon, "send_message").length === 1);
    app.updates.maybeApply();
    expect(app.updates.busy.value).toBeNull();
    expect(app.updates.chipVisible.value).toBe(true);
    daemon.reply(daemon.received.find((c) => c.type === "send_message")!, { type: "ack" });
    await until(() => {
      app.updates.maybeApply();
      return bridge.calls.some((c) => c.method === "updates.apply");
    });
  });
}

for (const applyImmediately of [false, true]) {
  test(`a send held during the update flush defers reload (applyImmediately=${applyImmediately})`, async () => {
    const { app, bridge, daemon } = await ready({ conversations: [summary("c1", { ownerChat: true })] });
    await inChat(app);
    app.daemon.authByProvider.value = { anthropic: false };
    const flush = app.flush.bind(app);
    let release!: () => void;
    app.flush = () => new Promise<void>((resolve) => { release = resolve; });
    bridge.emit({ type: "updates.staged", version: "v2", applyImmediately });
    await until(() => app.updates.busy.value === "applying");
    expect(await app.submit("during flush")).toBe(true);
    expect(app.heldSends.value).toHaveLength(1);
    app.flush = flush;
    release();
    const applied = () => bridge.calls.some((call) => call.method === "updates.apply");
    await until(() => !app.updates.busy.value || applied());
    expect(applied()).toBe(false);
    expect(app.updates.chipVisible.value).toBe(true);
    daemon.on("send_message", (cmd, d) => d.reply(cmd, { type: "ack" } as Event));
    app.daemon.authByProvider.value = { anthropic: true };
    await until(() => { app.updates.maybeApply(); return applied(); });
    expect(sent(daemon, "send_message")).toHaveLength(1);
  });
}

for (const streaming of [false, true]) {
  const type = streaming ? "queue_message" : "send_message";

  test(`a refused offline ${type} recovers its files in the original chat after switching`, async () => {
    const { app, bridge, daemon } = await ready({ conversations: [
      summary("c1", { ownerChat: true, streaming }), summary("c2", { ownerChat: true }),
    ] });
    await inChat(app);
    bridge.dropSSH();
    await until(() => app.client.status.peek() === "offline");
    const photo = { kind: "image" as const, id: "picture", mediaType: "image/png" as const, name: "plot.png", sizeBytes: 3, base64: "AQID" };
    const file = { kind: "file" as const, id: "doc", text: "sample", sizeBytes: 6, truncated: false, name: "note.txt" };
    const newer = { ...file, id: "another", name: "later.txt" };
    app.attachments.set("c1", [photo, file]);
    expect(await app.submit("first")).toBe(true);
    expect(app.attachments.get("c1")).toHaveLength(0);
    app.attachments.add("c1", [newer]);
    app.openConversation("c2");
    bridge.emit({ type: "memory.warning" });
    await app.flush();
    daemon.on(type, (cmd, d) => d.reply(cmd, { type: "error", message: "refused" }));
    bridge.setSSH({ state: "connected" });
    await until(() => !!app.failedSends.peek().length);
    await app.flush();
    expect(sent(daemon, type)).toHaveLength(1);
    expect(app.drafts.get("c1")).toBe("first");
    expect(app.attachments.get("c2")).toEqual([]);
    expect(app.attachments.get("c1")).toEqual([photo, file, newer]);
    expect(JSON.parse(bridge.storage.get("attachments/c1")!).items).toEqual([photo, file, newer]);
  });

  test(`automatic ${type} delivery preserves an earlier refusal until the next explicit send`, async () => {
    const { app, bridge, daemon } = await ready({ conversations: [summary("c1", { ownerChat: true, streaming })] });
    await inChat(app);
    bridge.dropSSH();
    await until(() => app.client.status.peek() === "offline");
    expect(await app.submit("first")).toBe(true);
    expect(await app.submit("second")).toBe(true);
    app.drafts.set("c1", "third");
    daemon.on(type, (cmd, d) => d.reply(cmd, sent(d, type).length === 1 ? { type: "error", message: "refused" } : { type: "ack" }));
    bridge.setSSH({ state: "connected" });
    await until(() => sent(daemon, type).length === 2);
    await app.flush();
    expect(app.drafts.get("c1")).toBe("third");
    expect(sent(daemon, type).map((c) => c.text)).toEqual(["first", "second"]);
    expect(app.failedSends.peek().map((f) => f.text)).toEqual(["first"]);
    expect(JSON.parse(bridge.storage.get("chat/failedSends")!)).toMatchObject([{ text: "first" }]);
    daemon.on("queue_message", (cmd, d) => d.reply(cmd, { type: "ack" }));
    expect(await app.submit("third")).toBe(true);
    expect(app.failedSends.peek()).toEqual([]);
  });
}

test("new chat send cannot overtake a reconnect backlog while the first ack waits", async () => {
  const { app, bridge, daemon } = await ready({ conversations: [summary("c1", { ownerChat: true })] });
  await inChat(app);
  bridge.dropSSH();
  await until(() => app.client.status.peek() === "offline");
  expect(await app.submit("first")).toBe(true);
  expect(await app.submit("second")).toBe(true);
  daemon.on("queue_message", (cmd, d) => d.reply(cmd, { type: "ack" }));
  bridge.setSSH({ state: "connected" });
  await until(() => sent(daemon, "send_message").length === 1);
  app.drafts.set("c1", "third");
  const later = app.submit("third");
  daemon.reply(daemon.received.find((c) => c.type === "send_message")!, { type: "ack" });
  expect(await later).toBe(true);
  await until(() => sent(daemon, "queue_message").length === 2);
  expect(sent(daemon, "queue_message").map((c) => c.text)).toEqual(["second", "third"]);
});

test("a direct Chat refusal after switching views leaves the newer draft intact", async () => {
  const { app, bridge, daemon } = await ready({ conversations: [summary("c1", { ownerChat: true })] });
  await inChat(app);
  bridge.dropSSH();
  await until(() => app.client.status.peek() === "offline");
  expect(await app.submit("held")).toBe(true);
  app.drafts.set("c1", "newer");
  app.setView("messages");
  daemon.on("send_message", (cmd, d) => d.reply(cmd, { type: "error", message: "refused" }));
  bridge.setSSH({ state: "connected" });
  await until(() => !!app.failedSends.peek().length || app.drafts.get("c1") !== "newer");
  app.setView("chat");
  expect(app.drafts.get("c1")).toBe("newer");
  expect(app.failedSends.peek()).toMatchObject([{ text: "held", restored: false }]);
});

for (const changeProvider of [false, true]) {
  test(`Chat backlog keeps its timing and refusal behavior in Messages (changeProvider=${changeProvider})`, async () => {
    const chat = summary("c1", { ownerChat: true, streaming: true });
    const { app, bridge, daemon } = await ready({ conversations: [chat] });
    await inChat(app);
    bridge.dropSSH();
    await until(() => app.client.status.peek() === "offline");
    expect(await app.submit("A")).toBe(true);
    expect(await app.submit("B")).toBe(true);
    daemon.on("queue_message", (cmd, d) => {
      if (cmd.type !== "queue_message" || cmd.text === "A") return;
      d.reply(cmd, cmd.text === "C" ? { type: "error", message: "refused" } : { type: "ack" });
    });
    bridge.setSSH({ state: "connected" });
    await until(() => sent(daemon, "queue_message").length === 1);
    expect(await app.submit("C")).toBe(true);
    app.drafts.set("c1", "newer");
    app.setView("messages");
    if (changeProvider) daemon.push({ type: "conversation_updated", summary: { ...chat, provider: "openai", model: "gpt-6-sol" } });
    daemon.reply(daemon.received.find((c) => c.type === "queue_message")!, { type: "ack" });
    await until(() => !!app.failedSends.peek().length || app.drafts.get("c1") !== "newer");
    app.setView("chat");
    const timing = changeProvider ? "steer" : "next-turn";
    expect(sent(daemon, "queue_message").map((c) => [c.text, c.timing])).toEqual([
      ["A", "next-turn"], ["B", timing], ["C", timing],
    ]);
    expect(app.drafts.get("c1")).toBe("newer");
    expect(app.failedSends.peek()).toMatchObject([{ text: "C", restored: false }]);
  });
}

for (const action of ["apply", "rollback"] as const) {
  test(`manual ${action} waits for a held send but allows a focused editor after delivery`, async () => {
    const { app, bridge, daemon } = await ready({ conversations: [summary("c1", { ownerChat: true })] });
    await inChat(app);
    app.daemon.authByProvider.value = { anthropic: false };
    app.drafts.set("c1", "waiting");
    expect(await app.submit("waiting")).toBe(true);
    expect(app.heldSends.peek()).toHaveLength(1);
    const applied = () => bridge.calls.some((c) => c.method === "updates." + action);
    await app.updates[action]();
    expect(bridge.storage.has("drafts/c1")).toBe(false);
    expect(applied()).toBe(false);
    expect(app.updates.error.peek()).toContain("message");
    daemon.on("send_message", (cmd, d) => d.reply(cmd, { type: "ack" }));
    app.daemon.authByProvider.value = { anthropic: true };
    await until(() => !app.heldSends.peek().length);
    app.lastTypedAt = Date.now();
    app.ui.composerFocused.value = true;
    app.drafts.set("c1", "next");
    await app.updates[action]();
    expect(applied()).toBe(true);
    expect(JSON.parse(bridge.storage.get("drafts/c1")!).text).toBe("next");
  });
}

for (const source of ["summary", "reconnect"] as const) {
  test(`a held send uses the latest ${source} after leaving a streaming chat`, async () => {
    const idle = summary("c1", { ownerChat: true });
    const { app, daemon, bridge } = await ready({ conversations: [idle, summary("c2", { ownerChat: true })] });
    await inChat(app);
    daemon.push({ type: "conversation_updated", summary: { ...idle, streaming: true } }, {
      type: "streaming_started", convId: "c1", snapshotKind: "start", provider: "anthropic", model: "m", startedAt: 123, streamTurnId: "previous",
    });
    await until(() => !!app.transcripts.peek("c1")?.current.pending);
    if (source === "reconnect") {
      bridge.dropSSH();
      await until(() => app.client.status.peek() !== "ready");
    } else app.daemon.authByProvider.value = { anthropic: false };
    expect(await app.submit("next")).toBe(true);
    expect(app.heldSends.peek()).toHaveLength(1);
    app.openConversation("c2");
    // Unsubscribed: no streaming_stopped for c1. Only its summary survives.
    daemon.on("send_message", (cmd, d) => d.reply(cmd, { type: "ack" }));
    daemon.on("queue_message", (cmd, d) => d.reply(cmd, { type: "ack" }));
    if (source === "reconnect") bridge.setSSH({ state: "connected" });
    else {
      daemon.push({ type: "conversation_updated", summary: idle });
      await until(() => !app.sidebar.conversations.peek().get("c1")?.streaming);
      app.daemon.authByProvider.value = { anthropic: true };
    }
    await until(() => sent(daemon, "queue_message").length + sent(daemon, "send_message").length > 0);
    expect(sent(daemon, "queue_message")).toEqual([]);
    expect(sent(daemon, "send_message")).toMatchObject([{ convId: "c1", text: "next" }]);
  });
}

test("reopening a chat that finished offscreen no longer shows a stale live turn while loading", async () => {
  const { app, daemon } = await ready({ conversations: [summary("c1"), summary("c2")] });
  await inChat(app);
  daemon.push({ type: "streaming_started", convId: "c1", provider: "anthropic", model: "m", startedAt: 123, streamTurnId: "previous" },
    { type: "text_chunk", convId: "c1", text: "partial" });
  await until(() => !!app.transcripts.peek("c1")?.current.pending);
  daemon.push({ type: "conversation_updated", summary: summary("c1", { streaming: false }) });
  await app.client.probe();
  // While subscribed, a terminal event with final blocks may still follow.
  expect(app.isStreaming("c1")).toBe(true);
  await inChat(app, "c2");
  daemon.push({ type: "conversation_updated", summary: summary("c1", { streaming: false }) });
  await app.client.probe();
  daemon.on("load_conversation", () => {});
  app.openConversation("c1");
  expect(app.transcripts.peek("c1")?.loading.peek()).toBe(true);
  expect(app.isStreaming("c1")).toBe(false);
  expect(app.sidebar.localStreaming.peek()).toBeNull();
  expect(app.transcripts.peek("c1")?.current.pending).toBeNull();
});

test("an idle sidebar cannot clear a direct send before its receipt arrives", async () => {
  const { app, daemon } = await ready({ conversations: [summary("c1"), summary("c2")] });
  await inChat(app);
  const delivery = app.submit("first");
  await until(() => sent(daemon, "send_message").length === 1);
  await inChat(app, "c2");
  daemon.push({ type: "conversation_updated", summary: summary("c1", { streaming: false }) });
  await app.client.probe();
  expect(app.isStreaming("c1")).toBe(true);
  daemon.reply(daemon.received.find(c => c.type === "send_message")!, { type: "ack" });
  expect(await delivery).toBe(true);
});

const firstPhoto = { kind: "image", id: "first", name: "x.png", mediaType: "image/png", sizeBytes: 3, base64: "AQID" } as const;
const nextPhoto = { ...firstPhoto, id: "next", base64: "BAUG" };

for (const mode of ["direct", "idle", "text only", "settings", "rejected"] as const) {
  test(`edits during an inline setting change belong to the next draft (${mode})`, async () => {
    const { app, daemon } = await ready();
    await inChat(app);
    daemon.on("set_effort", () => {});
    for (const cmd of ["send_message", "queue_message"]) daemon.on(cmd, (c, d) => d.reply(c, { type: "ack" }));
    const text = mode === "settings" ? "/effort low /effort medium" : "look /effort medium" + (mode === "idle" ? " /queue" : "");
    const firstReply = { id: "a", author: "agent" as const, excerpt: "first", at: 1 };
    const nextReply = { ...firstReply, id: "b" };
    app.drafts.set("c1", text);
    if (mode !== "settings" && mode !== "text only") app.attachments.set("c1", [firstPhoto]);
    app.chatReplies.value = new Map([["c1", firstReply]]);
    const sending = app.submit(text);
    await until(() => daemon.types().includes("set_effort"));
    app.drafts.set("c1", "next caption");
    app.attachments.add("c1", [nextPhoto]);
    app.chatReplies.value = new Map([["c1", nextReply]]);
    daemon.reply(daemon.received.find(c => c.type === "set_effort")!, mode === "rejected"
      ? { type: "error", message: "not allowed" } : { type: "ack" });
    expect(await sending).toBe(mode !== "rejected");
    const out = [...sent(daemon, "send_message"), ...sent(daemon, "queue_message")];
    if (mode === "settings" || mode === "rejected") expect(out).toEqual([]);
    else {
      expect(out).toHaveLength(1);
      if (mode === "text only") expect(out[0]?.images).toBeUndefined();
      else expect(out[0]?.images).toMatchObject([{ base64: firstPhoto.base64 }]);
      if (mode === "direct") expect(out[0]?.replyTo).toBe(firstReply.id);
    }
    expect(app.drafts.get("c1")).toBe(mode === "rejected" ? text + "\nnext caption" : "next caption");
    expect(app.attachments.get("c1")).toEqual(mode === "rejected" ? [firstPhoto, nextPhoto] : [nextPhoto]);
    expect(app.chatReplies.peek().get("c1")).toEqual(nextReply);
  });
}

for (const mode of ["chat", "signed out", "idle", "accepted", "accepted while signed out"] as const) {
  test(`a follow-up stays with its new chat until creation is confirmed (${mode})`, async () => {
    const { app, daemon } = await ready({ conversations: [summary("c1", { ownerChat: true })] });
    app.openConversation(null);
    app.setView("chat");
    const draft = app.currentDraftId();
    app.drafts.set(draft, "open");
    const opening = app.submit("open");
    await until(() => daemon.types().includes("new_conversation"));
    const provisional = app.currentDraftId();
    const create = daemon.received.find(c => c.type === "new_conversation")!;
    if (mode.endsWith("signed out")) app.daemon.authByProvider.value = { anthropic: false };
    const accepted = mode.startsWith("accepted");
    for (const type of ["queue_message", "send_message"]) {
      daemon.on(type, (c, d) => d.reply(c, accepted ? { type: "ack" } : { type: "error", message: "missing chat" }));
    }
    const follow = mode === "idle" ? "follow /queue" : "follow";
    app.drafts.set(provisional, follow);
    app.attachments.set(provisional, [firstPhoto]);
    const sending = app.submit(follow);
    app.drafts.set(provisional, "latest edit");
    app.attachments.add(provisional, [nextPhoto]);
    await app.client.probe();
    const early = daemon.types().filter(t => t === "queue_message" || t === "send_message");
    daemon.reply(create, accepted ? {
      type: "conversation_created", convId: provisional, provider: "anthropic", model: "claude-haiku-5-5", effort: "low", fastMode: false,
    } : { type: "error", message: "create rejected" });
    expect(await opening).toBe(accepted);
    expect(await sending).toBe(accepted);
    await app.client.probe();
    if (accepted) {
      if (mode === "accepted while signed out") {
        expect(app.heldSends.peek()).toMatchObject([{ convId: provisional, text: "follow" }]);
        expect(sent(daemon, "queue_message")).toEqual([]);
        app.daemon.authByProvider.value = { anthropic: true };
        await until(() => daemon.types().includes("queue_message"));
      }
      expect(sent(daemon, "queue_message")).toMatchObject([{ convId: provisional, text: "follow", images: [{ base64: firstPhoto.base64 }] }]);
      expect(app.drafts.get(provisional)).toBe("latest edit");
      expect(app.attachments.get(provisional)).toEqual([nextPhoto]);
    } else {
      expect(app.currentDraftId()).toBe(draft);
      expect(app.drafts.get(draft)).toBe("open\n" + follow + "\nlatest edit");
      expect(app.attachments.get(draft)).toEqual([firstPhoto, nextPhoto]);
      expect(app.drafts.get(provisional)).toBe("");
      expect(app.attachments.get(provisional)).toEqual([]);
      expect(sent(daemon, "queue_message")).toEqual([]);
      expect(sent(daemon, "send_message")).toEqual([]);
      expect(app.heldSends.peek()).toEqual([]);
      expect(app.failedSends.peek()).toEqual([]);
    }
    expect(early).toEqual([]);
  });
}
