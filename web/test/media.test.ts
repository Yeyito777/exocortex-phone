/** Attachments, voice, queue mutations, stop/rewind/replay/compact (PAR-237…272) on FakeBridge + scripted daemon. */
import { afterEach, describe, expect, test } from "bun:test";
import { FakeBridge, fakeWAV } from "../src/bridge/fake";
import type { DisplayEntry, Event, ImageAttachment } from "../src/daemon/types";
import { App } from "../src/state/app";
import { queueTimingOptions } from "../src/state/queue-ops";
import { chatMessageId, PROVIDER_IDS } from "../src/daemon/protocol/messages";
import { LONG_CHRONO_SLEEP_THRESHOLD_MS } from "../src/daemon/protocol/chrono";
import {
  AttachmentStore, ATTACH_ERRORS, MAX_DOCUMENT_TEXT, MAX_MESSAGE_BYTES, fileEnvelope, fromMediaFile, resolveText, splitEnvelopes, type FileItem,
} from "../src/state/attachments";
import type { UserMsg } from "../src/state/transcript/model";
import { TURN_TEXT } from "../src/state/turns";
import { VOICE_TEXT } from "../src/state/voice";
import { base64ToBytes, concatWav, parseWav } from "../src/util/wav";
import { FakeDaemon, summary } from "./fake-daemon";
import { tick, until } from "./helpers";

let app: App | null = null;
afterEach(() => { app?.dispose(); app = null; });

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const IMG: ImageAttachment = { mediaType: "image/png", base64: PNG, sizeBytes: 70 };

function loaded(convId: string, entries: DisplayEntry[], extra: Record<string, unknown> = {}): Event {
  return {
    type: "conversation_loaded", convId, provider: "anthropic", model: "m", effort: "low", fastMode: false,
    entries, historyStartIndex: 0, historyTotalEntries: entries.length, hasOlderHistory: false, contextTokens: 1000, toolOutputsIncluded: false, ...extra,
  } as Event;
}

async function ready(opts: { entries?: DisplayEntry[]; extra?: Record<string, unknown>; seed?: (b: FakeBridge) => void } = {}) {
  const bridge = new FakeBridge();
  opts.seed?.(bridge);
  await bridge.start();
  const daemon = new FakeDaemon(bridge);
  app = new App(bridge);
  await app.hydrate();
  daemon.on("ping", (cmd, d) => {
    d.reply(cmd, { type: "pong" });
    d.push({ type: "conversations_list", conversations: [summary("c1"), summary("c2", { title: "Groceries list" })], folders: [{ id: "f1", name: "Work", parentId: null, sortOrder: 0, createdAt: 1, updatedAt: 1 } as never] });
    d.push({ type: "queue_updated", messages: [] });
  });
  daemon.on("load_conversation", (cmd, d) => d.reply(cmd, loaded((cmd as { convId: string }).convId, opts.entries ?? [], opts.extra)));
  app.start();
  await until(() => app!.client.status.value === "ready" && app!.sidebar.loaded.value);
  app.openConversation("c1");
  await until(() => app!.transcripts.peek("c1")!.current.loaded);
  return { bridge, daemon, app };
}

// ── attachments ─────────────────────────────────────────────────────

describe("attachments", () => {
  for (const fault of ["delay", "failure", "null value"] as const) {
    test(`cold start preserves saved and newly imported attachments across a read ${fault} and background flush`, async () => {
      const key = "attachments/c1";
      const original: FileItem = { id: "old", kind: "file", name: "old.txt", text: "old", sizeBytes: 3, truncated: false };
      const saved = JSON.stringify({ v: 1, draftId: "c1", items: [original] });
      let finish!: () => void;
      const gate = new Promise<void>((resolve) => { finish = resolve; });
      const { app, bridge } = await ready({ seed(b) {
        b.storage.set(key, saved);
        b.handlers["storage.getMany"] = async ({ keys }) => {
          if (!keys.includes(key)) return;
          if (fault === "failure") throw new Error("locked");
          if (fault === "null value") return { [key]: null };
          await gate;
        };
      } });
      expect(await app.attachments.import("c1", "paste")).toBe(1);
      const added = app.attachments.get("c1")[0]!;
      bridge.emit({ type: "app.state", state: "background" });
      await app.flush();
      const during = bridge.storage.get(key);
      delete bridge.handlers["storage.getMany"];
      finish();
      bridge.emit({ type: "app.state", state: "active" });
      expect(during).toBe(saved);
      if (fault !== "delay") {
        expect(app.draftStorageState).toBe("failed");
        await app.loadDraftStorage();
        expect(app.draftStorageState).toBe("ok");
      }
      await until(() => app.attachments.get("c1").length === 2);
      await app.flush();
      const restored = new AttachmentStore(bridge, app.persist);
      await restored.load();
      expect(restored.get("c1")).toEqual([original, added]);
    });
  }

  test("document envelope matches the old app byte for byte and round-trips", () => {
    const f: FileItem = { id: "x", kind: "file", name: "notes\nv2.md", text: "line 1\nline 2", sizeBytes: 13, truncated: true };
    const env = fileEnvelope(f);
    expect(env).toBe(`<exocortex_file name_base64="${btoa("notes v2.md")}" size_bytes="13" truncated="true">\n[Attached file: notes v2.md]\nline 1\nline 2\n[Content truncated by the phone client.]\n</exocortex_file>`);
    const wire = resolveText("  hello  ", [f]);
    expect(wire.startsWith("hello\n\n<exocortex_file")).toBe(true);
    const back = splitEnvelopes(wire);
    expect(back.text).toBe("hello");
    expect(back.files).toHaveLength(1);
    expect(back.files[0]).toMatchObject({ name: "notes v2.md", text: "line 1\nline 2", truncated: true, sizeBytes: 13 });
    expect(resolveText("plain", [])).toBe("plain");
    const inline = splitEnvelopes(`before\n\n${env}\n\nafter`);
    expect(inline.text).toBe("before\n\nafter");
    expect(inline.files[0]?.text).toBe(f.text);
  });

  test("documents containing an envelope end tag round-trip without exposing a suffix as prompt text", () => {
    const first: FileItem = { id: "x", kind: "file", name: "queries[0].xml", text: "first\n</exocortex_file>\nremaining lines\n", sizeBytes: 49, truncated: false };
    const second = { ...first, id: "y", name: "source.ts", text: "a</exocortex_file>b", truncated: true };
    for (const items of [[first], [first, second], [second, first]]) {
      const wire = resolveText("review", items);
      const recovered = splitEnvelopes(wire);
      expect(recovered.text).toBe("review");
      expect(recovered.files.map(f => f.text)).toEqual(items.map(f => f.text));
      expect(resolveText(recovered.text, recovered.files)).toBe(wire);
    }
  });

  test("validation: image types, PDF without text, text decoding, 120k truncation", () => {
    expect(fromMediaFile({ name: "a.png", mimeType: "image/png", sizeBytes: 70, base64: PNG })).toMatchObject({ kind: "image", mediaType: "image/png" });
    expect(() => fromMediaFile({ name: "a.heic", mimeType: "image/heic", sizeBytes: 70, base64: PNG })).toThrow(ATTACH_ERRORS.invalidImage);
    expect(() => fromMediaFile({ name: "s.pdf", mimeType: "application/pdf", sizeBytes: 900, base64: "" })).toThrow(ATTACH_ERRORS.pdfNoText);
    expect(() => fromMediaFile({ name: "x.bin", mimeType: "application/octet-stream", sizeBytes: 9, base64: "AAAA" })).toThrow(ATTACH_ERRORS.unsupported);
    expect(() => fromMediaFile({ name: "big.txt", mimeType: "text/plain", sizeBytes: 25 * 1024 * 1024, base64: "" })).toThrow(ATTACH_ERRORS.tooLarge);
    const decoded = fromMediaFile({ name: "r.md", mimeType: "text/markdown", sizeBytes: 5, base64: btoa(unescape(encodeURIComponent("héllo"))) });
    expect(decoded).toMatchObject({ kind: "file", text: "héllo", truncated: false });
    const long = fromMediaFile({ name: "l.txt", mimeType: "text/plain", sizeBytes: 200_000, base64: "", text: "a".repeat(MAX_DOCUMENT_TEXT + 5) });
    expect(long).toMatchObject({ kind: "file", truncated: true });
    expect((long as FileItem).text.length).toBe(MAX_DOCUMENT_TEXT);
  });

  test("+ menu imports name photos, cap at 6 and land in the originating draft", async () => {
    const { app, bridge } = await ready();
    bridge.mediaFiles["media.pickPhotos"] = [1, 2, 3, 4].map((i) => ({ name: `IMG_${i}.png`, mimeType: "image/png", sizeBytes: 70, base64: PNG }));
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    bridge.handlers["media.pickPhotos"] = async () => { await gate; return undefined; };
    const p = app.attachments.import("c1", "photos");
    expect(app.attachments.importingFor("c1").value).toBe(1);
    app.openConversation("c2"); // user navigates away mid-import
    release();
    expect(await p).toBe(4);
    expect(app.attachments.get("c1").map((a) => a.name)).toEqual(["Photo 1", "Photo 2", "Photo 3", "Photo 4"]);
    expect(app.attachments.get("c2")).toHaveLength(0);
    expect((bridge.calls.find((c) => c.method === "media.pickPhotos")!.params as { limit: number }).limit).toBe(6);
    delete bridge.handlers["media.pickPhotos"];
    expect(await app.attachments.import("c1", "photos")).toBe(2);
    expect(app.attachments.get("c1")).toHaveLength(6);
    expect(app.attachments.errorFor("c1").value).toBe(ATTACH_ERRORS.tooMany);
    expect(await app.attachments.import("c1", "camera")).toBe(0);
    expect(app.attachments.errorFor("c1").value).toBe(ATTACH_ERRORS.tooMany);
    await tick(550);
    expect(JSON.parse(bridge.storage.get("attachments/c1")!).items).toHaveLength(6);
  });

  for (const peer of [
    { text: "terminal", images: [IMG] }, { text: "phone" }, { text: "phone", queueId: "q", images: [IMG] },
    { text: "phone", images: [IMG], messageId: "other", directSendId: "terminal-send" },
  ]) {
    test(`a peer echo with the same clock cannot acknowledge a rejected image send (${peer.directSendId ?? peer.queueId ?? peer.text})`, async () => {
      const { app, daemon } = await ready();
      daemon.on("send_message", (cmd, d) => {
        if (cmd.type !== "send_message") return;
        const startedAt = cmd.startedAt;
        d.push({ type: "user_message", convId: "c1", startedAt, ...peer },
          { type: "streaming_started", convId: "c1", startedAt, provider: "openai", model: "m", streamTurnId: "terminal" });
        d.reply(cmd, { type: "error", convId: "c1", message: "Already streaming" });
      });
      expect(await app.sendMessage("c1", "phone", [IMG], { fromChat: true })).toBe(false);
      expect(app.failedSends.value[0]).toMatchObject({ text: "phone", images: [IMG] });
      const current = app.transcripts.peek("c1")!.current;
      expect(current.messages).toHaveLength(1);
      expect(current.messages[0]).toMatchObject({ kind: "user", text: peer.text });
      expect((current.messages[0] as UserMsg).images).toEqual(peer.images);
      if (peer.directSendId) expect(current.messages[0]).toMatchObject({ metadata: { directSendId: peer.directSendId, messageId: peer.messageId } });
      expect(current.pending?.metadata.streamTurnId).toBe("terminal");
    });
  }

  test("a legacy stream start cannot mask the rejection of our same-clock photo in the same batch", async () => {
    const { app, daemon } = await ready();
    daemon.on("send_message", (cmd, d) => {
      if (cmd.type !== "send_message") return;
      d.push({ type: "streaming_started", convId: "c1", startedAt: cmd.startedAt, provider: "openai", model: "m", streamTurnId: "terminal" },
        { type: "error", reqId: cmd.reqId, convId: "c1", message: "Already streaming" });
    });
    expect(await app.sendMessage("c1", "phone", [IMG], { fromChat: true })).toBe(false);
    expect(app.failedSends.value[0]).toMatchObject({ text: "phone", images: [IMG] });
    expect(app.transcripts.get("c1").current.pending?.metadata.streamTurnId).toBe("terminal");
  });

  test("tagged terminal echoes and history keep an identical phone prompt pending until its own echo", async () => {
    const { app } = await ready();
    const store = app.transcripts.get("c1");
    const peer = { type: "user_message" as const, convId: "c1", text: "same", startedAt: 20, directSendId: "terminal" };
    store.dispatch({ type: "local_send", text: "same", startedAt: 20 });
    store.dispatch(peer);
    store.dispatch(peer);
    expect(store.current.messages).toHaveLength(2);
    const metadata = { startedAt: 20, endedAt: 20, model: "m", tokens: 0, directSendId: peer.directSendId };
    store.dispatch(loaded("c1", [{ type: "user", text: "same", metadata }]));
    expect(store.current.messages).toHaveLength(2);
    expect(store.current.messages[1]).toMatchObject({ optimistic: true });
    store.dispatch({ type: "user_message", convId: "c1", text: "same", startedAt: 20, messageId: "phone" });
    expect(store.current.messages).toHaveLength(2);
    expect(store.current.messages[0]).toMatchObject({ metadata: { directSendId: "terminal" } });
    expect(store.current.messages[1]).toMatchObject({ metadata: { messageId: "phone" } });
    expect((store.current.messages[1] as UserMsg).optimistic).toBeUndefined();
  });

  test.each([20, 21])("a phone echo admitted after a tagged terminal reply at %i follows that reply", async (startedAt) => {
    const { app } = await ready();
    const store = app.transcripts.get("c1");
    const prompt = { type: "user_message" as const, convId: "c1", startedAt: 20, text: "same" };
    store.dispatch({ type: "local_send", text: prompt.text, startedAt: prompt.startedAt });
    store.dispatch({ ...prompt, startedAt, directSendId: "terminal", messageId: "peer" });
    store.dispatch({ type: "streaming_started", convId: "c1", startedAt, provider: "openai", model: "m", streamTurnId: "peer-turn" });
    store.dispatch({ type: "message_complete", convId: "c1", blocks: [{ type: "text", text: "reply" }], endedAt: 30, tokens: 1 });
    store.dispatch({ ...prompt, messageId: "phone" });
    expect(store.current.messages.map((m) => m.kind === "user" ? m.metadata?.messageId : m.kind))
      .toEqual(["peer", "assistant", "phone"]);
  });

  test("a compact image echo can acknowledge a direct send", async () => {
    const { app, daemon } = await ready();
    daemon.on("send_message", (cmd, d) => {
      if (cmd.type === "send_message") d.push({ type: "user_message", convId: "c1", text: cmd.text, startedAt: cmd.startedAt, images: [{ ...IMG, base64: "", imageId: "compact" }] });
    });
    expect(await app.sendMessage("c1", "phone", [IMG])).toBe(true);
    expect(app.transcripts.peek("c1")!.current.messages).toHaveLength(1);
  });

  test("two direct user rows with the same clock keep their distinct chat ids after reload", async () => {
    const entries = ["first", "second"].map((text, i) => ({
      type: "user" as const, text, metadata: { startedAt: 20, endedAt: 20, tokens: 0, model: "m", messageId: "msg0" + i },
    }));
    const { app } = await ready({ entries });
    expect(app.transcripts.peek("c1")!.current.messages.map((m) => m.kind === "user" && m.metadata?.messageId)).toEqual(["msg00", "msg01"]);
  });

  test("submit sends images + document envelope; failure restores typed text and attachments", async () => {
    const { app, daemon } = await ready();
    app.attachments.add("c1", [
      fromMediaFile({ name: "p.png", mimeType: "image/png", sizeBytes: 70, base64: PNG }, "Photo 1"),
      fromMediaFile({ name: "n.txt", mimeType: "text/plain", sizeBytes: 3, base64: "", text: "abc" }),
    ]);
    daemon.on("send_message", (cmd, d) => d.reply(cmd, { type: "error", convId: "c1", message: "nope" } as Event));
    app.drafts.set("c1", "look");
    expect(await app.submit("look")).toBe(false);
    const sent = daemon.received.find((c) => c.type === "send_message") as { text: string; images: ImageAttachment[] };
    expect(sent.images).toEqual([{ mediaType: "image/png", base64: PNG, sizeBytes: 70 }]);
    expect(sent.text).toContain("look\n\n<exocortex_file");
    expect(sent.text).toContain("[Attached file: n.txt]\nabc\n</exocortex_file>");
    expect(app.drafts.get("c1")).toBe("look");
    expect(app.attachments.get("c1").map((a) => a.kind)).toEqual(["image", "file"]);

    daemon.on("send_message", (cmd, d) => {
      const c = cmd as { startedAt: number };
      d.push({ type: "streaming_started", convId: "c1", startedAt: c.startedAt, model: "m" } as Event);
    });
    expect(await app.submit("look")).toBe(true);
    expect(app.attachments.get("c1")).toHaveLength(0);
  });

  test("the message budget includes explicitly supplied photos alongside draft attachments", async () => {
    const { app, daemon } = await ready();
    daemon.on("send_message", (cmd, d) => d.reply(cmd, { type: "ack" }));
    const image = { ...IMG, sizeBytes: MAX_MESSAGE_BYTES / 3 };
    const item = fromMediaFile({ ...image, mimeType: image.mediaType, name: "photo.png" });
    app.attachments.set("c1", [item]);
    app.drafts.set("c1", "look");
    expect(await app.submit("look", { images: [image, image] })).toBe(false);
    expect(daemon.types()).not.toContain("send_message");
    expect(app.attachments.errorFor("c1").peek()).toBe(ATTACH_ERRORS.budget);
    expect(app.drafts.get("c1")).toBe("look");
    expect(app.attachments.get("c1")).toEqual([item]);
  });

  test("attachments only (no text) can be sent; commands refuse attachments", async () => {
    const { app, daemon } = await ready();
    app.attachments.add("c1", [fromMediaFile({ name: "p.png", mimeType: "image/png", sizeBytes: 70, base64: PNG })]);
    expect(await app.submit("/reload")).toBe(false);
    // Command errors show in the composer's single error label (PAR-186).
    expect(app.composer.error("c1")).toContain("cannot carry attachments");
    daemon.on("send_message", (cmd, d) => d.push({ type: "streaming_started", convId: "c1", startedAt: (cmd as { startedAt: number }).startedAt, model: "m" } as Event));
    expect(await app.submit("")).toBe(true);
    const sent = daemon.received.find((c) => c.type === "send_message") as { text: string; images: unknown[] };
    expect(sent.text).toBe("");
    expect(sent.images).toHaveLength(1);
  });
});

// ── voice ───────────────────────────────────────────────────────────

describe("voice", () => {
  for (const fault of ["list failure", "null value"]) test(`recording index ${fault} blocks the mic until a retry recovers the original`, async () => {
    const { app, bridge } = await ready({ seed(b) {
      b.recordingId = "original";
      const recording = b.stopFakeRecording();
      b.storage.set("voice/c1", JSON.stringify({ v: 1, draftId: "c1", segments: [recording], updatedAt: 1 }));
      if (fault === "list failure") b.handlers["storage.list"] = ({ prefix }) => {
        if (prefix === "voice/") throw new Error("locked");
      };
      else b.handlers["storage.getMany"] = ({ keys }) => {
        if (keys.includes("voice/c1")) return { "voice/c1": null };
      };
    } });
    await app.voice.start("c1");
    expect(bridge.recordingId).toBeNull();
    expect(bridge.calls.some((c) => c.method === "audio.start")).toBe(false);
    delete bridge.handlers["storage.list"];
    delete bridge.handlers["storage.getMany"];
    await app.voice.start("c1");
    await until(() => !!app.voice.savedFor("c1"));
    expect(app.voice.savedFor("c1")!.segments.map((s) => s.recordingId)).toEqual(["original"]);
    expect(bridge.recordingId).toBeNull();
  });

  for (const waitFor of ["audio.list", "storage.getMany"] as const) {
    test(`cold start protects the previous recording during a slow ${waitFor}`, async () => {
      let finish!: () => void;
      const gate = new Promise<void>((resolve) => { finish = resolve; });
      let reading = false;
      const { app, bridge } = await ready({ seed(b) {
        b.recordingId = "original";
        const recording = b.stopFakeRecording();
        b.storage.set("voice/c1", JSON.stringify({ v: 1, draftId: "c1", segments: [recording], updatedAt: 1 }));
        b.handlers[waitFor] = async (p) => {
          if (waitFor === "storage.getMany" && !p.keys.includes("voice/c1")) return;
          reading = true;
          await gate;
        };
      } });
      await until(() => reading);
      await app.voice.start("c1");
      bridge.emit({ type: "app.state", state: "background" });
      await until(() => !app.voice.busy);
      finish();
      await until(() => !!app.voice.savedFor("c1"));
      expect(JSON.parse(bridge.storage.get("voice/c1")!).segments.map((s: { recordingId: string }) => s.recordingId)).toEqual(["original"]);
      expect(app.voice.savedFor("c1")!.segments.map((s) => s.recordingId)).toEqual(["original"]);
      expect(bridge.calls.some((c) => c.method === "audio.start")).toBe(false);
      bridge.emit({ type: "app.state", state: "active" });
      await app.voice.start("c1");
      expect(app.voice.errorFor("c1").peek()).toBe(VOICE_TEXT.blocked);
      app.voice.discard("c1");
      await app.voice.start("c1");
      expect(app.voice.phaseFor("c1")).toBe("recording");
      await app.voice.cancel("c1");
    });
  }

  test("record → finish → transcribe_audio (audio/wav) → text inserted with a space → audio deleted", async () => {
    const { app, bridge, daemon } = await ready();
    daemon.on("transcribe_audio", (cmd, d) => {
      d.reply(cmd, { type: "ack" });
      d.reply(cmd, { type: "transcription_result", text: "  hello there " } as Event);
    });
    app.drafts.set("c1", "say");
    await app.voice.start("c1");
    expect(app.voice.phaseFor("c1")).toBe("recording");
    bridge.emit({ type: "audio.level", level: 0.5, recordingId: bridge.recordingId!, elapsedMs: 1200 });
    await until(() => app.voice.samples.value.at(-1) === 0.5);
    expect(app.voice.elapsedMs.value).toBe(1200);
    await app.voice.finish("c1");
    const t = daemon.received.find((c) => c.type === "transcribe_audio") as { mimeType: string; audioBase64: string };
    expect(t.mimeType).toBe("audio/wav");
    expect(parseWav(base64ToBytes(t.audioBase64))!.format.sampleRate).toBe(16000);
    expect(app.drafts.get("c1")).toBe("say hello there");
    expect(app.voice.phaseFor("c1")).toBe("idle");
    expect(bridge.recordings.size).toBe(0);
    expect(app.voice.savedFor("c1")).toBeUndefined();
    expect(app.voice.inserted.value?.draftId).toBe("c1");
  });

  test("failures keep the recording: error, no speech, too short; retry succeeds later", async () => {
    const { app, bridge, daemon } = await ready();
    daemon.on("transcribe_audio", (cmd, d) => d.reply(cmd, { type: "error", message: "Voice transcription failed: boom" } as Event));
    await app.voice.start("c1");
    await app.voice.finish("c1");
    expect(app.voice.errorFor("c1").value).toBe("Voice transcription failed: boom");
    expect(app.voice.savedFor("c1")?.segments).toHaveLength(1);
    expect(bridge.recordings.size).toBe(1);
    // A new recording is blocked until the saved one is resolved.
    await app.voice.start("c1");
    expect(app.voice.errorFor("c1").value).toBe(VOICE_TEXT.blocked);
    expect(app.voice.phaseFor("c1")).toBe("idle");

    daemon.on("transcribe_audio", (cmd, d) => d.reply(cmd, { type: "transcription_result", text: "   " } as Event));
    await app.voice.finish("c1");
    expect(app.voice.errorFor("c1").value).toBe(VOICE_TEXT.noSpeech);
    expect(bridge.recordings.size).toBe(1);

    daemon.on("transcribe_audio", (cmd, d) => d.reply(cmd, { type: "transcription_result", text: "finally" } as Event));
    await app.voice.finish("c1");
    expect(app.drafts.get("c1")).toBe("finally");
    expect(bridge.recordings.size).toBe(0);

    // Too short: never uploaded, kept.
    await app.voice.start("c1");
    bridge.handlers["audio.stop"] = () => bridge.stopFakeRecording(100);
    const before = daemon.received.filter((c) => c.type === "transcribe_audio").length;
    await app.voice.finish("c1");
    expect(app.voice.errorFor("c1").value).toBe(VOICE_TEXT.tooShort);
    expect(daemon.received.filter((c) => c.type === "transcribe_audio").length).toBe(before);
    expect(app.voice.savedFor("c1")).toBeDefined();
    app.voice.discard("c1");
    await tick(5);
    expect(bridge.recordings.size).toBe(0);
    expect(app.voice.savedFor("c1")).toBeUndefined();
  });

  test("pause/resume joins segments; cancel while transcribing ignores the late result and keeps audio", async () => {
    const { app, bridge, daemon } = await ready();
    let pending: { reqId?: string } | null = null;
    daemon.on("transcribe_audio", (cmd) => { pending = cmd; });
    await app.voice.start("c1");
    await app.voice.pause();
    expect(app.voice.phaseFor("c1")).toBe("paused");
    await app.voice.resume();
    expect(app.voice.phaseFor("c1")).toBe("recording");
    const done = app.voice.finish("c1");
    await until(() => pending !== null);
    const t = daemon.received.find((c) => c.type === "transcribe_audio") as { audioBase64: string };
    expect(parseWav(base64ToBytes(t.audioBase64))!.data.length).toBe(64000);
    expect(app.voice.phaseFor("c1")).toBe("transcribing");
    await app.voice.cancel("c1");
    expect(app.voice.phaseFor("c1")).toBe("idle");
    daemon.reply(pending!, { type: "transcription_result", text: "too late" } as Event);
    await done;
    expect(app.drafts.get("c1")).toBe("");
    expect(app.voice.savedFor("c1")?.segments).toHaveLength(2);
    expect(bridge.recordings.size).toBe(2);
  });

  test("transcript lands in the originating draft after the user switched chats", async () => {
    const { app, daemon } = await ready();
    let pending: { reqId?: string } | null = null;
    daemon.on("transcribe_audio", (cmd) => { pending = cmd; });
    await app.voice.start("c1");
    const done = app.voice.finish("c1");
    await until(() => pending !== null);
    app.openConversation("c2");
    daemon.reply(pending!, { type: "transcription_result", text: "for c1" } as Event);
    await done;
    expect(app.drafts.get("c1")).toBe("for c1");
    expect(app.drafts.get("c2")).toBe("");
  });

  test("interruption, leaving the chat and backgrounding keep the recording; it survives relaunch", async () => {
    const { app, bridge } = await ready();
    await app.voice.start("c1");
    const id = bridge.recordingId!;
    bridge.stopFakeRecording();
    bridge.emit({ type: "audio.interrupted", recordingId: id, reason: "interruption" });
    await until(() => app.voice.phaseFor("c1") === "idle");
    expect(app.voice.errorFor("c1").value).toBe(VOICE_TEXT.interrupted);
    expect(app.voice.savedFor("c1")?.segments.map((s) => s.recordingId)).toEqual([id]);

    await app.voice.start("c2"); // a different draft may record
    expect(app.voice.phaseFor("c2")).toBe("idle"); // …but not while c2 isn't open: the effect suspends it
    app.openConversation("c2");
    await app.voice.start("c2");
    expect(app.voice.phaseFor("c2")).toBe("recording");
    bridge.emit({ type: "app.state", state: "background" });
    await until(() => app.voice.phaseFor("c2") === "idle");
    expect(app.voice.savedFor("c2")?.segments).toHaveLength(1);
    await tick(5);

    // Relaunch: a fresh App over the same storage and native recordings.
    const storage = new Map(bridge.storage);
    const recordings = new Map(bridge.recordings);
    app.dispose();
    const b2 = new FakeBridge();
    for (const [k, v] of storage) b2.storage.set(k, v);
    for (const [k, v] of recordings) b2.recordings.set(k, v);
    await b2.start();
    const app2 = new App(b2);
    await app2.voice.load();
    expect(app2.voice.savedFor("c1")?.segments.map((s) => s.recordingId)).toEqual([id]);
    expect(app2.voice.savedFor("c2")).toBeDefined();
    app2.dispose();
  });

  test("permission denied shows the message and records nothing", async () => {
    const { app, bridge } = await ready();
    bridge.audioPermission = "denied";
    await app.voice.start("c1");
    expect(app.voice.errorFor("c1").value).toBe(VOICE_TEXT.permission);
    expect(app.voice.phaseFor("c1")).toBe("idle");
    expect(bridge.calls.some((c) => c.method === "audio.start")).toBe(false);
  });

  test("WAV concat keeps format and sums PCM", () => {
    const a = fakeWAV(100);
    const b = fakeWAV(300);
    const joined = concatWav([a, b])!;
    const p = parseWav(joined)!;
    expect(p.data.length).toBe(400);
    expect(p.format).toEqual({ audioFormat: 1, channels: 1, sampleRate: 16000, bitsPerSample: 16 });
    expect(concatWav([a])).toBe(a);
    // A finite declared size is distinct from a crash placeholder.
    expect(concatWav([a, b.subarray(0, 44)])).toBeNull();
    expect(concatWav([b.subarray(0, 44)])).toBeNull();
  });
});

// ── queue ───────────────────────────────────────────────────────────

describe("queue", () => {
  const entry = (id: string, extra: Record<string, unknown> = {}) => ({ id, convId: "c1", text: `text ${id}`, timing: "message-end" as const, source: "daemon" as const, createdAt: 1, ...extra });

  test("Chat takes the first option, only OpenAI steers, and explicit timings survive", async () => {
    const { app, daemon } = await ready();
    daemon.on("queue_message", (cmd, d) => d.reply(cmd, { type: "ack" }));
    const last = () => daemon.received.filter((c) => c.type === "queue_message").at(-1);
    for (const provider of [...PROVIDER_IDS, undefined]) {
      expect(queueTimingOptions(provider)).toEqual(provider === "openai"
        ? ["steer", "next-turn", "message-end"] : ["next-turn", "message-end"]);
      if (!provider) continue;
      app.sidebar.patch("c1", { provider, streaming: true, ownerChat: true });
      expect(app.queueOps.asksTiming("c1")).toBe(false);
      app.voice.insert("c1", "more");
      expect(await app.submit(app.drafts.get("c1"))).toBe(true);
      expect(last()).toMatchObject({ timing: provider === "openai" ? "steer" : "next-turn", text: "more" });
    }
    app.sidebar.patch("c1", { provider: "openai", ownerChat: undefined });
    expect(app.queueOps.asksTiming("c1")).toBe(true);
    for (const timing of queueTimingOptions("openai")) {
      expect(await app.submit("also", { timing })).toBe(true);
      expect(last()).toMatchObject({ timing });
    }
    app.sidebar.patch("c1", { provider: "gemini" });
    expect(await app.submit("stale menu", { timing: "steer" })).toBe(true);
    expect(last()).toMatchObject({ timing: "next-turn" });
  });

  test("Chrono short waits wake only for personal steers, long waits also for next-turn, never message-end", async () => {
    const { app, daemon } = await ready();
    const task = { id: "chrono:wait:c1", kind: "chrono", chronoMode: "wait", title: "wait", startedAt: 0, dueAt: LONG_CHRONO_SLEEP_THRESHOLD_MS } as const;
    app.sidebar.patch("c1", { streaming: true, provider: "openai", tasks: [task] });
    expect(app.queueOps.asksTiming("c1")).toBe(true);
    daemon.push({ type: "queue_updated", messages: [
      entry("s", { timing: "steer" }), entry("n", { timing: "next-turn" }), entry("a", { timing: "next-turn", automation: { kind: "chrono_wake" } }),
      entry("end"), entry("auto-end", { automation: { kind: "chrono_wake" } }), entry("global", { source: "global-idle" }),
    ] });
    await until(() => app.sidebar.queue.value.length === 6);
    expect([...app.queueOps.delivering.value]).toEqual(["s"]);
    app.sidebar.patch("c1", { tasks: [{ ...task, dueAt: task.dueAt + 1 }] });
    expect([...app.queueOps.delivering.value]).toEqual(["s", "n", "a"]);
    expect(app.queueOps.asksTiming("c1")).toBe(false);
    expect(app.queueOps.timingFor("c1")).toBe("steer");
    app.sidebar.patch("c1", { provider: "anthropic" });
    expect(app.queueOps.timingFor("c1")).toBe("next-turn");
    expect(app.queueOps.timingFor("c1", "message-end")).toBe("message-end");
    app.sidebar.patch("c1", { tasks: [] });
    expect([...app.queueOps.delivering.value]).toEqual(["s", "n", "a"]);
    daemon.push({ type: "queue_updated", messages: [] });
    await until(() => !app.sidebar.queue.value.length);
    expect(app.queueOps.delivering.value.size).toBe(0);
  });

  for (const revision of [{ text: "from terminal" }, { timing: "next-turn" }, { images: [IMG] }, null]) {
    test(`stale queue actions leave a peer's ${revision ? Object.keys(revision)[0] : "removal"} intact`, async () => {
      const { app, daemon } = await ready();
      daemon.push({ type: "queue_updated", messages: [entry("q")] });
      await until(() => !!app.queueOps.entry("q"));
      const original = app.queueOps.entry("q")!;
      app.drafts.set("c1", "my draft");
      const messages = revision ? [entry("q", revision)] : [];
      daemon.push({ type: "queue_updated", messages });
      await until(() => app.queueOps.entry("q") !== original);
      daemon.on("unqueue_message", (cmd, d) => d.reply(cmd, { type: "ack" }));
      daemon.on("update_queued_message", (cmd, d) => d.reply(cmd, { type: "ack" }));
      expect(await app.queueOps.pullBack(original)).toBe(false);
      expect(await app.queueOps.remove(original)).toBe(false);
      await expect(app.queueOps.update(original, "old edit", "message-end", [])).rejects.toThrow(/changed|removed/);
      expect(daemon.types()).not.toContain("unqueue_message");
      expect(daemon.types()).not.toContain("update_queued_message");
      expect(app.sidebar.queue.value).toEqual(messages);
      expect(app.drafts.get("c1")).toBe("my draft");
    });
  }

  test("a queue edit counts photo bytes and UTF-8 before sending", async () => {
    const { app, daemon } = await ready();
    const images = Array.from({ length: 3 }, () => ({ ...IMG, sizeBytes: (MAX_MESSAGE_BYTES - 3) / 3 }));
    const original = { ...entry("q"), text: "abc", images };
    app.handleEvent({ type: "queue_updated", messages: [original] });
    daemon.on("update_queued_message", (cmd, d) => d.reply(cmd, { type: "ack" }));
    await expect(app.queueOps.update(original, "雪!", "next-turn", images)).rejects.toThrow(ATTACH_ERRORS.budget);
    expect(daemon.types()).not.toContain("update_queued_message");
    expect(app.queueOps.entry(original.id)).toEqual(original);
    await app.queueOps.update(original, "雪", "next-turn", images);
    await app.queueOps.update(original, "雪!", "next-turn", images.slice(1));
    expect(daemon.types().filter(t => t === "update_queued_message")).toHaveLength(2);
  });

  test("a peer's larger queued message can change timing or shrink but cannot grow", async () => {
    const { app, daemon } = await ready();
    const images = Array.from({ length: 3 }, () => ({ ...IMG, sizeBytes: MAX_MESSAGE_BYTES / 3 }));
    const original = { ...entry("big"), text: "abc", images };
    app.handleEvent({ type: "queue_updated", messages: [original] });
    daemon.on("update_queued_message", (cmd, d) => d.reply(cmd, { type: "ack" }));
    await app.queueOps.update(original, "abc", "next-turn", images);
    await app.queueOps.update(original, "ab", original.timing, images);
    await expect(app.queueOps.update(original, "abcd", original.timing, images)).rejects.toThrow(ATTACH_ERRORS.budget);
    await expect(app.queueOps.update(original, "雪", original.timing, images)).rejects.toThrow(ATTACH_ERRORS.budget);
    expect(daemon.types().filter(t => t === "update_queued_message")).toHaveLength(2);
  });

  for (const direction of ["up", "down"] as const) {
    test(`move ${direction} names the moving item first and the reviewed neighbour second`, async () => {
      const { app, daemon } = await ready();
      const q = entry("q");
      const photos = { ...entry("photos"), text: "雪\n📎", timing: "next-turn" as const, replyTo: "quote",
        images: [IMG, { mediaType: "image/jpeg" as const, base64: "AQID", sizeBytes: 3 }] };
      app.handleEvent({ type: "queue_updated", messages: [q, photos] });
      const moving = direction === "up" ? photos : q;
      const other = app.queueOps.moveTargets(moving)[direction]!;
      daemon.on("move_queued_message", (cmd, d) => {
        d.reply(cmd, { type: "error", message: "Queue changed in transit." });
        d.push({ type: "queue_updated", messages: [q, { ...photos, images: photos.images.toReversed() }] });
      });
      await app.queueOps.move(moving, direction, other);
      const pair = [
        { id: "q", timing: "message-end", content: "064f52175c31d70d05fc67e38af15ab13bad0bf51cbc1fff1bcd361c06e70846" },
        { id: "photos", timing: "next-turn", content: "744d08b232a38ec0f4b82af5c73169e03db867bf496291314cd78f3d87ad0128" },
      ];
      expect(daemon.received.find(c => c.type === "move_queued_message")).toMatchObject({
        queueId: moving.id, direction, expectedPair: direction === "up" ? pair.toReversed() : pair,
      });
      expect(app.queueOps.errors.peek().get(moving.id)).toBe("Queue changed in transit.");
      await until(() => app.queueOps.entry("photos")?.images?.[0]?.mediaType === "image/jpeg");
      expect(app.sidebar.queue.peek().map(item => item.id)).toEqual(["q", "photos"]);
    });
  }

  for (const change of ["message", "neighbour", "delivered", "other chat", "global neighbour"] as const) {
    test(`moving a queued message rechecks its FIFO behind an upload (${change})`, async () => {
      const { app, daemon, bridge } = await ready();
      const global = change === "global neighbour";
      const item = (id: string) => ({ ...entry(id), source: global ? "global-idle" as const : "daemon" as const });
      const q = item("q"), other = { ...item("other"), convId: "c2" }, next = item("next"), last = item("last");
      app.handleEvent({ type: "queue_updated", messages: [q, other, next, last] });
      let release!: () => void;
      bridge.handlers["channel.write"] = ({ data }) => {
        if (data.includes("list_tasks")) return new Promise<void>(resolve => { release = resolve; });
      };
      daemon.on("move_queued_message", (cmd, d) => d.reply(cmd, { type: "ack" }));
      app.client.send({ type: "list_tasks" });
      await until(() => !!release);
      const down = app.queueOps.moveTargets(q).down!;
      expect(down.id).toBe(global ? other.id : next.id);
      const moving = app.queueOps.move(q, "down", down);
      const messages = [
        change === "message" ? { ...q, timing: "next-turn" as const } : q,
        { ...other, text: "peer edit" },
        ...(change === "delivered" ? [] : [change === "neighbour" ? { ...next, images: [IMG] } : next]), last,
      ];
      app.handleEvent({ type: "queue_updated", messages });
      release();
      await moving;
      expect(daemon.types().filter(t => t === "move_queued_message")).toHaveLength(change === "other chat" ? 1 : 0);
      expect(app.sidebar.queue.peek()).toEqual(messages);
      expect(app.client.status.peek()).toBe("ready");
    });
  }

  for (const action of ["pull", "edit", "remove"] as const) {
    test(`queue ${action} stops if another device changes the item behind a blocked write`, async () => {
      const { app, daemon, bridge } = await ready();
      const original = entry("q", { images: [IMG] });
      daemon.push({ type: "queue_updated", messages: [original] });
      await until(() => !!app.queueOps.entry("q"));
      let release!: () => void;
      bridge.handlers["channel.write"] = ({ data }) => {
        if (data.includes("list_tasks")) return new Promise<void>(resolve => { release = resolve; });
      };
      app.client.send({ type: "list_tasks" });
      await until(() => !!release);
      for (const cmd of ["unqueue_message", "update_queued_message"]) daemon.on(cmd, (c, d) => d.reply(c, { type: "ack" }));
      const actionSent = action === "edit" ? app.queueOps.update(original, "local", "message-end").then(() => true, () => false)
        : action === "remove" ? app.queueOps.remove(original) : app.queueOps.pullBack(original);
      const peer = action === "pull" ? [] : [entry("q", { text: "from tablet" })];
      daemon.push({ type: "queue_updated", messages: peer });
      await until(() => app.queueOps.entry("q")?.text !== original.text);
      release();
      expect(await actionSent).toBe(false);
      expect(daemon.types()).not.toContain("unqueue_message");
      expect(daemon.types()).not.toContain("update_queued_message");
      expect(app.sidebar.queue.peek()).toEqual(peer);
      expect(app.drafts.get("c1")).toBe("");
      expect(app.attachments.get("c1")).toEqual([]);
      await app.client.probe();
    });
  }

  for (const action of ["pull", "edit", "remove"] as const) {
    for (const change of ["photos", "timing"] as const) {
      test(`queue ${action} preserves a peer's ${change} changed after native handoff`, async () => {
        const { app, daemon } = await ready();
        const images = [IMG, { mediaType: "image/jpeg" as const, base64: "AQID", sizeBytes: 3 }];
        const original = { ...entry("q"), images, text: "雪\n📎", replyTo: "quote" };
        app.handleEvent({ type: "queue_updated", messages: [original] });
        app.drafts.set("c1", "mine");
        const result = action === "edit" ? app.queueOps.update(original, "local", "next-turn", []).then(() => true, () => false)
          : action === "pull" ? app.queueOps.pullBack(original) : app.queueOps.remove(original);
        const type = action === "edit" ? "update_queued_message" : "unqueue_message";
        await until(() => daemon.types().includes(type));
        const cmd = daemon.received.find(c => c.type === type)!;
        if (cmd.type !== "unqueue_message" && cmd.type !== "update_queued_message") throw Error("missing mutation");

        // shared/history-delta queueContentHash for this exact row and the
        // same row with reversed images. The new snapshot is still in flight.
        const expected = "744d08b232a38ec0f4b82af5c73169e03db867bf496291314cd78f3d87ad0128";
        const peer = change === "photos" ? { ...original, images: images.toReversed() } : { ...original, timing: "next-turn" as const };
        const current = change === "photos" ? "4c1c0c299422c5a44e6a11e37125e719f338480da3e33c4d08a9e52f4561500c" : expected;
        if ((cmd.expectedContent !== undefined && cmd.expectedContent !== current)
          || (cmd.expectedTiming !== undefined && cmd.expectedTiming !== peer.timing)) {
          daemon.reply(cmd, { type: "error", message: "This queued message changed." });
          daemon.push({ type: "queue_updated", messages: [peer] });
        } else {
          daemon.reply(cmd, { type: "ack" });
        }
        expect(await result).toBe(false);
        expect(cmd).toMatchObject({ expectedContent: expected, expectedTiming: original.timing });
        if (cmd.type === "unqueue_message") expect(cmd).not.toHaveProperty("images");
        expect(app.queueOps.entry("q")).toEqual(peer);
        expect(app.drafts.get("c1")).toBe("mine");
        expect(app.attachments.get("c1")).toEqual([]);
      });
    }
  }

  test("a strict removal acknowledgement must name the row pulled back", async () => {
    const { app, daemon } = await ready();
    const q = entry("q");
    app.handleEvent({ type: "queue_updated", messages: [q] });
    daemon.on("unqueue_message", (cmd, d) => d.reply(cmd, { type: "ack", removedQueueId: "other" }));
    expect(await app.queueOps.pullBack(q)).toBe(false);
    expect(daemon.received.find(c => c.type === "unqueue_message")).toMatchObject({
      expectedContent: "064f52175c31d70d05fc67e38af15ab13bad0bf51cbc1fff1bcd361c06e70846",
    });
    expect(app.queueOps.entry("q")).toEqual(q);
    expect(app.drafts.get("c1")).toBe("");
  });

  test("a refreshed queue with identical images still allows pull-back", async () => {
    const { app, daemon } = await ready();
    const q = entry("q", { images: [IMG] });
    daemon.push({ type: "queue_updated", messages: [q] });
    await until(() => !!app.queueOps.entry("q"));
    const original = app.queueOps.entry("q")!;
    daemon.push({ type: "queue_updated", messages: [entry("other"), q] });
    await until(() => app.sidebar.queue.value.length === 2);
    daemon.on("unqueue_message", (cmd, d) => d.reply(cmd, { type: "ack", removedQueueId: q.id }));
    expect(await app.queueOps.pullBack(original)).toBe(true);
    expect(app.attachments.get("c1")).toHaveLength(1);
  });

  test("editing a queued message can steer only an OpenAI conversation", async () => {
    const { app, daemon } = await ready();
    daemon.push({ type: "queue_updated", messages: [entry("q"), entry("idle", { source: "global-idle" })] });
    await until(() => app.sidebar.queue.value.length === 2);
    daemon.on("update_queued_message", (cmd, d) => d.reply(cmd, { type: "ack" }));
    await app.queueOps.update(app.queueOps.entry("q")!, "first", "steer");
    app.sidebar.patch("c1", { provider: "openai" });
    await app.queueOps.update(app.queueOps.entry("q")!, "second", "steer");
    await app.queueOps.update(app.queueOps.entry("idle")!, "third", "steer");
    expect(daemon.received.filter((c) => c.type === "update_queued_message").map((c) => c.timing))
      .toEqual(["next-turn", "steer", "message-end"]);
  });

  test("unqueue keeps the row until acknowledged; a rejection keeps it and shows the error", async () => {
    const { app, daemon } = await ready();
    daemon.push({ type: "queue_updated", messages: [entry("q1"), entry("q2")] });
    await until(() => app.sidebar.queue.value.length === 2);
    let held: { reqId?: string } | null = null;
    daemon.on("unqueue_message", (cmd) => { held = cmd; });
    const p = app.queueOps.remove(app.queueOps.entry("q1")!);
    await until(() => held !== null);
    expect(app.queueOps.removing.value.has("q1")).toBe(true);
    expect(app.sidebar.queue.value.some((q) => q.id === "q1")).toBe(true);
    daemon.reply(held!, { type: "ack" });
    daemon.push({ type: "queue_updated", messages: [entry("q2")], settledQueueIds: ["q1"] });
    expect(await p).toBe(true);
    expect(app.sidebar.queue.value.map((q) => q.id)).toEqual(["q2"]);

    daemon.on("unqueue_message", (cmd, d) => d.reply(cmd, { type: "error", message: "locked" } as Event));
    expect(await app.queueOps.remove(app.queueOps.entry("q2")!)).toBe(false);
    expect(app.sidebar.queue.value.map((q) => q.id)).toEqual(["q2"]);
    expect(app.queueOps.errors.value.get("q2")).toBe("locked");
  });

  test("edit sends text, timing and images; move; pull back restores text + images into the draft", async () => {
    const { app, daemon } = await ready();
    daemon.push({ type: "queue_updated", messages: [entry("q1", { images: [IMG] }), entry("q2")] });
    await until(() => app.sidebar.queue.value.length === 2);
    daemon.on("update_queued_message", (cmd, d) => d.reply(cmd, { type: "ack" }));
    daemon.on("move_queued_message", (cmd, d) => d.reply(cmd, { type: "ack" }));
    await app.queueOps.update(app.queueOps.entry("q1")!, "edited", "next-turn", [IMG]);
    expect(daemon.received.find((c) => c.type === "update_queued_message")).toMatchObject({ queueId: "q1", text: "edited", timing: "next-turn", images: [IMG] });
    const q2 = app.queueOps.entry("q2")!;
    await app.queueOps.move(q2, "up", app.queueOps.moveTargets(q2).up!);
    expect(daemon.received.find((c) => c.type === "move_queued_message")).toMatchObject({ queueId: "q2", direction: "up" });

    daemon.on("unqueue_message", (cmd, d) => {
      d.reply(cmd, { type: "ack" });
      d.push({ type: "queue_updated", messages: [entry("q2")], settledQueueIds: ["q1"] });
    });
    app.drafts.set("c1", "draft");
    expect(await app.queueOps.pullBack(app.queueOps.entry("q1")!)).toBe(true);
    expect(app.drafts.get("c1")).toBe("text q1\ndraft");
    expect(app.attachments.get("c1").map((a) => a.kind)).toEqual(["image"]);
  });

  const picked = { id: "picked", author: "agent" as const, excerpt: "Which bus?", at: 7 };
  test("Edit in composer keeps a queued reply to a message outside the loaded window", async () => {
    const { app, daemon } = await ready();
    const q = entry("peer", { replyTo: "m1x2y" });
    app.handleEvent({ type: "queue_updated", messages: [q] });
    daemon.on("unqueue_message", (cmd, d) => d.reply(cmd, { type: "ack", removedQueueId: q.id }));
    expect(await app.queueOps.pullBack(q)).toBe(true);
    daemon.on("send_message", (cmd, d) => d.reply(cmd, { type: "ack" }));
    expect(await app.submit("edited")).toBe(true);
    expect(daemon.received.find(c => c.type === "send_message")).toMatchObject({ text: "edited", replyTo: "m1x2y" });
  });

  test("queued replies quote a live sent message before its tool result", async () => {
    const { app } = await ready();
    const store = app.transcripts.get("c1");
    const q = entry("peer", { replyTo: "m1x2y" });
    const convId = "c1";
    store.dispatch({ type: "streaming_started", convId, provider: "anthropic", model: "m", startedAt: 1, snapshotKind: "start" });
    store.dispatch({ type: "tool_call", convId, toolCallId: "t", toolName: "send_user_message", input: {}, summary: "send" } as Event);
    store.dispatch({ type: "system_message", convId, text: "The result", metadata: {
      startedAt: 2, endedAt: 2, model: "m", tokens: 0, kind: "sent_message", sent: { route: "chat", id: "m1x2y" },
    } } as Event);
    expect(store.current.tail).toHaveLength(1);
    expect(app.queueOps.replyFor(q)).toEqual({ id: "m1x2y", author: "agent", excerpt: "The result", at: 2 });
    expect(app.queueOps.replyFor(entry("none"))).toBeNull();
  });

  test("Edit in composer carries the original queued reply through the next send", async () => {
    const { app, daemon } = await ready();
    daemon.on("queue_message", (cmd, d) => {
      if (cmd.type !== "queue_message") return;
      d.push({ type: "queue_updated", messages: [entry(cmd.queueId!, { text: cmd.text, replyTo: cmd.replyTo })] });
      d.reply(cmd, { type: "ack" });
    });
    expect(await app.queueMessage("c1", "my reply", "message-end", undefined, {}, picked)).toBe(true);
    const q = app.sidebar.queue.peek()[0]!;
    daemon.on("unqueue_message", (cmd, d) => {
      d.push({ type: "queue_updated", messages: [], settledQueueIds: [q.id] });
      d.reply(cmd, { type: "ack" });
    });
    expect(await app.queueOps.pullBack(q)).toBe(true);
    expect(app.drafts.get("c1")).toBe("my reply");
    expect(app.chatReplies.peek().get("c1")).toEqual(picked);
    expect(app.queuedReplies.has(q.id)).toBe(false);
    daemon.on("send_message", (cmd, d) => d.reply(cmd, { type: "ack" }));
    expect(await app.submit("my edited reply")).toBe(true);
    expect(daemon.received.find(c => c.type === "send_message")).toMatchObject({ text: "my edited reply", replyTo: picked.id });
  });

  for (const fresh of [false, true]) {
    test(`pulling back a peer's reply ${fresh ? "respects a newer selection" : "recovers the target before it leaves the queue"}`, async () => {
      const { app, daemon } = await ready();
      const targetId = chatMessageId("first");
      const reply = entry("second", { replyTo: targetId });
      app.handleEvent({ type: "queue_updated", messages: [entry("first"), reply] });
      const pending = app.queueOps.pullBack(reply);
      await until(() => daemon.types().includes("unqueue_message"));
      if (fresh) app.chatReplies.value = new Map([["c1", picked]]);
      daemon.push({ type: "queue_updated", messages: [], settledQueueIds: ["first", "second"] });
      expect(await pending).toBe(true);
      expect(app.chatReplies.peek().get("c1")).toEqual(fresh ? picked : { id: targetId, author: "owner", excerpt: "text first", at: 1 });
    });
  }

  for (const prefix of ["drafts/", "attachments/"]) {
    test(`Edit in composer keeps the queued message while ${prefix} is unreadable`, async () => {
      const { app, daemon, bridge } = await ready({ seed(b) {
        b.storage.set("drafts/c1", JSON.stringify({ text: "newer", updatedAt: 1 }));
        b.handlers["storage.list"] = p => { if (p.prefix === prefix) throw Error("locked"); };
      } });
      daemon.on("unqueue_message", (cmd, d) => d.reply(cmd, { type: "ack" }));
      const pull = entry("pull", { images: [IMG] });
      const discard = entry("discard");
      app.handleEvent({ type: "queue_updated", messages: [pull, discard] });
      expect(await app.queueOps.pullBack(pull)).toBe(false);
      expect(daemon.types()).not.toContain("unqueue_message");
      expect(app.queueOps.entry("pull")).toBeDefined();
      expect(await app.queueOps.remove(discard)).toBe(true);
      delete bridge.handlers["storage.list"];
      await app.loadDraftStorage();
      expect(await app.queueOps.pullBack(pull)).toBe(true);
      expect(app.drafts.get("c1")).toBe("text pull\nnewer");
      expect(app.attachments.get("c1")).toHaveLength(1);
    });
  }

  test("a pulled file containing an envelope end tag cannot insert its contents into the prompt", async () => {
    const { app, daemon } = await ready();
    const file: FileItem = { id: "x", kind: "file", name: "example.txt", sizeBytes: 42, truncated: false,
      text: "example\n</exocortex_file>\n/effort high" };
    const q = entry("file", { text: resolveText("review", [file]) });
    app.handleEvent({ type: "queue_updated", messages: [q] });
    daemon.on("unqueue_message", (cmd, d) => d.reply(cmd, { type: "ack" }));
    expect(await app.queueOps.pullBack(q)).toBe(true);
    expect(app.drafts.get("c1")).toBe("review");
    expect(app.attachments.get("c1")).toMatchObject([{ kind: "file", text: file.text }]);
  });

  test("a queue action can't pull back text whose reply target changed", async () => {
    const { app, daemon } = await ready();
    const older = entry("q", { replyTo: "old" });
    app.handleEvent({ type: "queue_updated", messages: [entry("q", { replyTo: "new" })] });
    daemon.on("unqueue_message", (cmd, d) => d.reply(cmd, { type: "ack" }));
    expect(await app.queueOps.pullBack(older)).toBe(false);
    expect(daemon.types()).not.toContain("unqueue_message");
    expect(app.drafts.get("c1")).toBe("");
  });

  test("pulling a queued image into a full draft keeps every attachment across reload and enforces the send limit", async () => {
    const { app, daemon, bridge } = await ready();
    const docs = Array.from({ length: 6 }, (_, i) =>
      fromMediaFile({ name: `note${i}.txt`, mimeType: "text/plain", sizeBytes: 3, base64: "", text: "abc" }));
    app.attachments.add("c1", docs);
    daemon.push({ type: "queue_updated", messages: [entry("q1", { images: [IMG] })] });
    await until(() => !!app.queueOps.entry("q1"));
    daemon.on("unqueue_message", (cmd, d) => d.reply(cmd, { type: "ack" }));
    expect(await app.queueOps.pullBack(app.queueOps.entry("q1")!)).toBe(true);
    const names = ["Image 1", ...docs.map((d) => d.name)];
    expect(app.attachments.get("c1").map((a) => a.name)).toEqual(names);
    await app.persist.flush();
    const reloaded = new AttachmentStore(bridge, app.persist);
    await reloaded.load();
    expect(reloaded.get("c1").map((a) => a.name)).toEqual(names);
    daemon.on("send_message", (cmd, d) => d.reply(cmd, { type: "ack" }));
    expect(await app.submit("send")).toBe(false);
    expect(app.attachments.errorFor("c1").value).toBe(ATTACH_ERRORS.tooMany);
    expect(daemon.types()).not.toContain("send_message");
    app.attachments.remove("c1", docs[0]!.id);
    expect(await app.submit("send")).toBe(true);
  });

  test("/queue keeps a confirmed entry across a disconnect before the ack", async () => {
    const { app, daemon } = await ready();
    const pending = app.submit("/queue 5m later");
    await until(() => daemon.types().includes("queue_message"));
    const command = daemon.received.find((c) => c.type === "queue_message")!;
    if (command.type !== "queue_message") throw new Error("missing queue command");
    const id = command.queueId!;
    daemon.push({ type: "queue_updated", messages: [entry(id, { source: "global-idle", text: "later" })] });
    await until(() => !app.sidebar.isOptimisticQueued(id));
    daemon.channel!.close("link lost");
    expect(await pending).toBe(true);
    expect(app.queueOps.entry(id)?.text).toBe("later");
    expect(app.drafts.get("c1")).toBe("");
    expect(daemon.types().filter((type) => type === "queue_message")).toHaveLength(1);
  });

  for (const mode of ["strict", "legacy", "optimistic"] as const) {
    test(`Edit in composer skips an item delivered just before removal (${mode})`, async () => {
      const { app, daemon } = await ready();
      const original = entry("q", { images: [IMG] });
      app.drafts.set("c1", "mine");
      if (mode === "optimistic") app.sidebar.addOptimisticQueue(original);
      else daemon.push({ type: "queue_updated", messages: [original] });
      await until(() => !!app.queueOps.entry("q"));
      const pending = app.queueOps.pullBack(original);
      await until(() => daemon.types().includes("unqueue_message"));
      const cmd = daemon.received.find(c => c.type === "unqueue_message")!;
      if (mode === "legacy") {
        // Old daemons acknowledged absence even when the queue had delivered.
        daemon.push({ type: "user_message", convId: "c1", text: original.text, startedAt: 2, queueId: original.id });
      } else if (mode === "optimistic") {
        // The initial enqueue, still in flight, settles with no row left.
        daemon.push({ type: "queue_updated", messages: [], settledQueueIds: ["q"] });
      }
      if (mode !== "legacy" && cmd.requirePresent) {
        daemon.reply(cmd, { type: "error", message: "already delivered" });
        daemon.push({ type: "queue_updated", messages: [] });
      } else {
        daemon.reply(cmd, { type: "ack" });
        daemon.push({ type: "queue_updated", messages: [], settledQueueIds: ["q"] });
      }
      expect(await pending).toBe(false);
      expect(cmd).toMatchObject({ requirePresent: true });
      expect(app.drafts.get("c1")).toBe("mine");
      expect(app.attachments.get("c1")).toHaveLength(0);
    });
  }

  test("an earlier settlement cannot confirm removal before it reaches native", async () => {
    const { app, daemon, bridge } = await ready();
    const q = entry("q");
    daemon.push({ type: "queue_updated", messages: [q] });
    await until(() => !!app.queueOps.entry("q"));
    let release!: () => void;
    bridge.handlers["channel.write"] = ({ data }) => {
      if (data.includes("list_tasks")) return new Promise<void>(resolve => { release = resolve; });
    };
    app.client.send({ type: "list_tasks" });
    await until(() => !!release);
    const pending = app.queueOps.pullBack(q);
    daemon.push({ type: "queue_updated", messages: [], settledQueueIds: ["q"] });
    await until(() => !app.queueOps.entry("q"));
    release();
    expect(await pending).toBe(false);
    expect(daemon.types()).not.toContain("unqueue_message");
    expect(app.drafts.get("c1")).toBe("");
  });

  test("pull back recovers a conclusively removed message across a lost ack", async () => {
    const { app, daemon } = await ready();
    daemon.push({ type: "queue_updated", messages: [entry("q", { images: [IMG] })] });
    await until(() => !!app.queueOps.entry("q"));
    const pending = app.queueOps.pullBack(app.queueOps.entry("q")!);
    await until(() => daemon.types().includes("unqueue_message"));
    daemon.push({ type: "queue_updated", messages: [], settledQueueIds: ["q"] });
    await until(() => !app.queueOps.entry("q"));
    daemon.channel!.close("link lost");
    expect(await pending).toBe(true);
    expect(app.drafts.get("c1")).toBe("text q");
    expect(app.attachments.get("c1")).toHaveLength(1);
  });

  test("an unrelated queue change cannot confirm pull back or override a refusal", async () => {
    const { app, daemon } = await ready();
    daemon.push({ type: "queue_updated", messages: [entry("q")] });
    await until(() => !!app.queueOps.entry("q"));
    const pending = app.queueOps.pullBack(app.queueOps.entry("q")!);
    await until(() => daemon.types().includes("unqueue_message"));
    daemon.push({ type: "queue_updated", messages: [entry("q")], settledQueueIds: ["q"] },
      { type: "queue_updated", messages: [], settledQueueIds: ["other"] });
    daemon.reply(daemon.received.find((c) => c.type === "unqueue_message")!, { type: "error", message: "already delivered" } as Event);
    expect(await pending).toBe(false);
    expect(app.drafts.get("c1")).toBe("");
  });

  test("queue_message settles on queue_updated even without an ack; failure restores the draft", async () => {
    const { app, daemon } = await ready({ extra: {} });
    daemon.on("send_message", (cmd, d) => d.push({ type: "streaming_started", convId: "c1", startedAt: (cmd as { startedAt: number }).startedAt, model: "m" } as Event));
    await app.submit("first");
    await until(() => app.isStreaming("c1"));
    daemon.on("queue_message", (cmd, d) => {
      const c = cmd as { queueId: string };
      d.push({ type: "queue_updated", messages: [entry(c.queueId, { text: "second" })], settledQueueIds: [c.queueId] });
    });
    expect(await app.submit("second", { timing: "message-end" })).toBe(true);
    daemon.on("queue_message", (cmd, d) => d.reply(cmd, { type: "error", message: "full" } as Event));
    expect(await app.submit("third", { timing: "next-turn" })).toBe(false);
    expect(app.drafts.get("c1")).toBe("third");
    expect(app.sidebar.queue.value.some((q) => q.text === "third")).toBe(false);
  });

  test("queue_notice: a notice row in its conversation; a toast unless that row is on screen", async () => {
    const { app, daemon } = await ready();
    app.openConversation("c1");
    app.setPage("chat");
    const rows = () => app.transcripts.peek("c1")!.current.messages.filter((m) => m.kind === "system");
    const toasts = app.ui.toasts.value.length;
    daemon.push({ type: "queue_notice", queueId: "q9", convId: "c1", message: "Wait target was deleted; message dropped.", level: "warning" } as Event);
    await until(() => rows().length === 1);
    expect(rows()[0]).toMatchObject({ text: "✗ Wait target was deleted; message dropped.", color: "warning" });
    expect(app.ui.toasts.value.length).toBe(toasts);
    // The same notice again is a second row (never deduplicated).
    daemon.push({ type: "queue_notice", queueId: "q9", convId: "c1", message: "Wait target was deleted; message dropped.", level: "warning" } as Event);
    await until(() => rows().length === 2);
    app.setPage("sidebar");
    daemon.push({ type: "queue_notice", queueId: "q10", convId: "c1", message: "Dropped.", level: "error" } as Event);
    await until(() => app.ui.toasts.value.length > toasts);
    expect(app.ui.toasts.value.at(-1)).toMatchObject({ level: "error" });
  });

  test("/queue sends a global-idle entry; durations win over titles, then conversations and folders", async () => {
    const { app, daemon } = await ready();
    daemon.on("queue_message", (cmd, d) => d.reply(cmd, { type: "ack" }));
    const last = () => daemon.received.filter((c) => c.type === "queue_message").at(-1);
    app.drafts.set("c1", "/queue 30s check the oven");
    expect(await app.submit("/queue 30s check the oven")).toBe(true);
    expect(last()).toMatchObject({
      convId: "c1", text: "check the oven", timing: "message-end", source: "global-idle", target: "conversation",
      waitTarget: { type: "delay", delayMs: 30_000, label: "30s" },
    });
    expect(app.drafts.get("c1")).toBe("");
    expect(await app.submit("/queue 2h 30m remind me")).toBe(true);
    expect(last()).toMatchObject({ text: "remind me", waitTarget: { type: "delay", delayMs: 9_000_000, label: "2h 30m" } });
    expect(await app.submit("/queue Groceries list buy milk")).toBe(true);
    expect(last()).toMatchObject({ text: "buy milk", waitTarget: { type: "conversation", convId: "c2", label: "Groceries list" } });
    expect(await app.submit("/queue 📁 Work ship it")).toBe(true);
    expect(last()).toMatchObject({ text: "ship it", waitTarget: { type: "folder", folderId: "f1", label: "Work" } });
    expect(await app.submit("hello world /queue")).toBe(true);
    expect(last()).toMatchObject({ text: "hello world", waitTarget: { type: "global" } });
    // A bare /queue explains itself (never sends).
    const n = daemon.received.length;
    expect(await app.submit("/queue")).toBe(true);
    expect(daemon.received.length).toBe(n);
    expect(await app.submit("/compact /queue Groceries list")).toBe(true);
    expect(last()).toMatchObject({ text: "/compact", command: { name: "/compact" }, waitTarget: { type: "conversation", convId: "c2" } });
  });

  test("/queue from a new chat carries the draft's attachments and overrides, and restores them on failure", async () => {
    const { app, daemon } = await ready();
    let fail = true;
    daemon.on("queue_message", (cmd, d) => (fail ? d.reply(cmd, { type: "error", message: "nope" } as Event) : d.reply(cmd, { type: "ack" })));
    app.openConversation(null, { folderId: null });
    app.generation.setDraftConfig("draft:root", { model: "claude-haiku-5-5", provider: "anthropic" });
    app.attachments.add("draft:root", [{ kind: "file", id: "a1", name: "notes.txt", text: "hello", sizeBytes: 5, truncated: false }]);
    expect(await app.submit("/queue 5m summarise")).toBe(false);
    expect(app.drafts.get("draft:root")).toBe("/queue 5m summarise");
    expect(app.attachments.get("draft:root").length).toBe(1);
    expect(app.composer.error("draft:root")).toBe("Not queued: nope");
    fail = false;
    expect(await app.submit("/queue 5m summarise")).toBe(true);
    const q = daemon.received.filter((c) => c.type === "queue_message").at(-1) as unknown as Record<string, unknown>;
    expect(q).toMatchObject({ target: "new-conversation", provider: "anthropic", model: "claude-haiku-5-5", waitTarget: { type: "delay", delayMs: 300_000 } });
    expect(String(q.text)).toContain("summarise");
    expect(String(q.text)).toContain("notes.txt");
    expect(app.attachments.get("draft:root").length).toBe(0);
    expect(app.generation.draftConfig("draft:root")).toEqual({});
  });
});

// ── stop / rewind / replay / compact ────────────────────────────────

const USER = (text: string, startedAt: number, extra: Record<string, unknown> = {}): DisplayEntry => ({
  type: "user", text, metadata: { startedAt, endedAt: startedAt, model: "m", tokens: 0 }, unwindFingerprint: `fp-${startedAt}`,
  contextCheckpoint: { contextTokens: startedAt, editable: true }, ...extra,
} as DisplayEntry);
const AI = (text: string, startedAt: number): DisplayEntry => ({ type: "ai", blocks: [{ type: "text", text }], metadata: { startedAt, endedAt: startedAt + 1, model: "m", tokens: 5 } } as DisplayEntry);

describe("turns", () => {
  for (const same of [true, false]) {
    test(`two canonical prompts with the same legacy clock keep both indices and ${same ? "identical" : "different"} captions`, async () => {
      const entries = [USER("first", 10), AI("earlier", 10), USER(same ? "first" : "second", 10, { unwindFingerprint: "fp-next" })];
      const { app, daemon } = await ready({ entries, extra: {
        historyStartIndex: 8, historyStartUserIndex: 4, historyTotalEntries: 11, hasOlderHistory: true,
      } });
      const prompts = app.transcripts.get("c1").current.messages.filter((m): m is UserMsg => m.kind === "user");
      expect(prompts.map(m => m.idx)).toEqual([8, 10]);
      expect(prompts.map(m => m.text)).toEqual(["first", same ? "first" : "second"]);
      expect(new Set(prompts.map(m => m.key)).size).toBe(2);
      expect(app.turns.canRewind("c1", prompts[1]!)).toEqual({ ok: true, userMessageIndex: 5 });
      daemon.on("trim_conversation", (cmd, d) => d.reply(cmd, { type: "ack" }));
      expect(await app.submit("/trim thinking 1")).toBe(true);
      expect(daemon.received.find(c => c.type === "trim_conversation")).toMatchObject({
        expectedLastUser: { index: 5, startedAt: 10, fingerprint: "fp-next" },
      });
    });
  }

  for (const missing of ["offset", "row"] as const) {
    test(`rewind refuses to guess the absolute prompt index with a missing ${missing}`, async () => {
      const repeated = USER("same", 10, { metadata: { startedAt: 10, endedAt: 10, tokens: 0, model: "m", queueEntryId: "q" } });
      const earlier = missing === "row" ? [repeated, repeated] : [];
      const { app, daemon } = await ready({ entries: [...earlier, USER("target", 20)], extra: {
        historyStartIndex: 8, historyTotalEntries: 9 + earlier.length, hasOlderHistory: true,
        ...(missing === "row" ? { historyStartUserIndex: 4 } : {}),
      } });
      const row = app.transcripts.get("c1").current.messages.at(-1) as UserMsg;
      app.drafts.set("c1", "keep");
      daemon.on("unwind_conversation", (cmd, d) => d.reply(cmd, { type: "error", message: "wrong index" }));
      await expect(app.turns.rewind("c1", row, "edited")).rejects.toThrow();
      expect(daemon.types()).not.toContain("unwind_conversation");
      expect(app.turns.canRewind("c1", row).ok).toBe(false);
      expect(app.drafts.get("c1")).toBe("keep");
    });
  }

  for (const mode of ["identified", "legacy", "rejected"] as const) {
    test(`background_tool binds the ordered outstanding calls and original turn on the wire (${mode})`, async () => {
      const { app, daemon } = await ready();
      app.handleEvent({ type: "streaming_started", convId: "c1", provider: "anthropic", model: "m", startedAt: 123,
        ...(mode !== "legacy" ? { streamTurnId: "original" } : {}) });
      const call = (toolCallId: string) => app.handleEvent({ type: "tool_call", convId: "c1", toolName: "bash", toolCallId, input: {}, summary: "test" });
      const finish = (toolCallId: string) => app.handleEvent({ type: "tool_result", convId: "c1", toolName: "bash", toolCallId, output: "", isError: false });
      call("z");
      call("finished");
      // A prompt can split one live turn into committed and pending blocks.
      app.handleEvent({ type: "user_message", convId: "c1", text: "continue", startedAt: 124 });
      finish("finished");
      call("a");
      daemon.on("background_tool", (cmd, d) => d.reply(cmd, mode === "rejected"
        ? { type: "error", message: "The foreground group changed." } : { type: "ack" }));
      await app.turns.backgroundTool("c1");
      const sent = daemon.received.filter(c => c.type === "background_tool");
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ convId: "c1", expectedStartedAt: 123, expectedToolCallIds: ["z", "a"] });
      if (mode === "legacy") expect(sent[0]).not.toHaveProperty("expectedTurnId");
      else expect(sent[0]).toMatchObject({ expectedTurnId: "original" });
      if (mode === "rejected") expect(app.ui.toasts.peek().at(-1)?.text).toContain("foreground group changed");
      else expect(app.ui.toasts.peek().some(t => t.text.includes("background"))).toBe(false);
    });
  }

  for (const change of ["call", "turn", "tokens"] as const) {
    test(`a slow upload cannot redirect Move tool to background after a ${change} update`, async () => {
      const { app, bridge, daemon } = await ready();
      const start = (turn: string, call: string) => app.handleEvent({
        type: "streaming_started", convId: "c1", provider: "anthropic", model: "m", startedAt: 123,
        streamTurnId: turn, snapshotKind: "heartbeat",
        blocks: [{ type: "tool_call", toolCallId: call, toolName: "bash", input: {}, summary: call }],
      });
      start("turn1", "call1");
      let release!: () => void;
      bridge.handlers["channel.write"] = p => {
        if (p.data.includes("list_tasks")) return new Promise<void>(resolve => { release = resolve; });
      };
      daemon.on("background_tool", (cmd, d) => d.reply(cmd, { type: "ack" }));
      app.client.send({ type: "list_tasks" });
      await until(() => !!release);
      const moving = app.turns.backgroundTool("c1");
      if (change === "tokens") app.handleEvent({ type: "tokens_update", convId: "c1", tokens: 50 });
      else start(change === "turn" ? "turn2" : "turn1", change === "call" ? "call2" : "call1");
      release();
      await moving;
      expect(daemon.types().filter(t => t === "background_tool")).toHaveLength(change === "tokens" ? 1 : 0);
    });
  }

  for (const prefix of ["drafts/", "attachments/"]) {
    test(`rewind cannot overwrite unread ${prefix} during a partial restore`, async () => {
      const key = prefix + "c1";
      const saved = prefix === "drafts/" ? JSON.stringify({ text: "keep", updatedAt: 1 })
        : JSON.stringify({ v: 1, draftId: "c1", items: [fromMediaFile({ name: "old.png", ...IMG, mimeType: IMG.mediaType })] });
      const { app, bridge, daemon } = await ready({
        entries: [USER("first", 10, { images: [IMG] }), AI("a", 11)],
        seed(b) {
          b.storage.set(key, saved);
          b.handlers["storage.list"] = (p) => { if (p.prefix === prefix) throw new Error("locked"); };
        },
      });
      daemon.on("unwind_conversation", (cmd, d) => d.reply(cmd, { type: "error", message: "unexpected" } as Event));
      const target = app.transcripts.peek("c1")!.current.messages[0] as UserMsg;
      const error = await app.turns.rewind("c1", target, "edit").catch((e: Error) => e);
      expect(bridge.storage.get(key)).toBe(saved);
      expect(daemon.received.some((c) => c.type === "unwind_conversation")).toBe(false);
      expect(error).toBeInstanceOf(Error);
    });
  }

  for (const snapshotKind of ["start", "catchup", "heartbeat"] as const) {
    test(`stop: a ${snapshotKind} binds the visible id and supersedes an older clock match`, async () => {
      const { app, daemon } = await ready();
      const start = { type: "streaming_started", convId: "c1", startedAt: 77, model: "m", provider: "openai", snapshotKind } as const;
      daemon.push({ ...start, streamTurnId: "A" }, { type: "text_chunk", convId: "c1", text: "old" },
        { ...start, streamTurnId: "B", tokens: 2 });
      await until(() => app.transcripts.peek("c1")!.current.pending?.metadata.tokens === 2);
      daemon.on("abort", (cmd, d) => d.reply(cmd, { type: "ack" }));
      await app.abort("c1");
      expect(daemon.received.find((c) => c.type === "abort")).toMatchObject({ expectedStartedAt: 77, expectedTurnId: "B" });
      expect(app.transcripts.peek("c1")!.current.pending!.blocks).toEqual([]);
    });
  }

  test("stop: a lost request reconnects with the original id before the next load", async () => {
    const { app, daemon } = await ready();
    daemon.push({ type: "streaming_started", convId: "c1", startedAt: 77, model: "m", streamTurnId: "A" } as Event);
    await until(() => app.isStreaming("c1"));
    const attempts: unknown[] = [];
    daemon.on("abort", (cmd, d) => {
      attempts.push(cmd);
      if (attempts.length === 1) app.client.reconnect();
      else d.reply(cmd, { type: "ack" });
    });
    await app.abort("c1");
    expect(attempts).toHaveLength(2);
    expect(attempts[0]).toMatchObject({ expectedTurnId: "A", expectedStartedAt: 77 });
    expect(attempts[1]).toEqual(attempts[0]);
    const reconnect = daemon.types().lastIndexOf("client_capabilities");
    expect(daemon.types().lastIndexOf("abort")).toBeLessThan(daemon.types().lastIndexOf("load_conversation"));
    expect(reconnect).toBeGreaterThan(daemon.types().indexOf("abort"));
    expect(app.turns.stopping.value.size).toBe(0);
  });

  test("stop: a suspended client cannot replay an expired request", async () => {
    const { app, daemon } = await ready();
    daemon.push({ type: "streaming_started", convId: "c1", startedAt: 77, model: "m", streamTurnId: "A" } as Event);
    await until(() => app.isStreaming("c1"));
    const now = Date.now;
    try {
      const stop = app.abort("c1");
      await until(() => daemon.types().includes("abort"));
      Date.now = () => now() + 60_000;
      app.client.reconnect();
      await until(() => daemon.opens >= 2 && app.client.status.value === "ready");
      app.client.stop();
      await stop;
      expect(daemon.types().filter((type) => type === "abort")).toHaveLength(1);
    } finally {
      Date.now = now;
    }
  });

  test("stop: a timestamp-only request is never retried", async () => {
    const { app, daemon } = await ready();
    daemon.push({ type: "streaming_started", convId: "c1", startedAt: 77, model: "m" } as Event);
    await until(() => app.isStreaming("c1"));
    daemon.on("abort", () => app.client.reconnect());
    await app.abort("c1");
    await until(() => daemon.opens === 2 && app.client.status.value === "ready");
    expect(daemon.types().filter((type) => type === "abort")).toHaveLength(1);
    expect(daemon.received.find((c) => c.type === "abort")).not.toHaveProperty("expectedTurnId");
  });

  test("stop: one at a time, resolves on streaming_stopped, binds expectedStartedAt", async () => {
    const { app, daemon } = await ready();
    daemon.push({ type: "streaming_started", convId: "c1", startedAt: 77, model: "m" } as Event);
    await until(() => app.isStreaming("c1"));
    let held: { reqId?: string } | null = null;
    daemon.on("abort", (cmd) => { held = cmd; });
    const p = app.abort("c1");
    await until(() => held !== null);
    expect([...app.turns.stopping.value]).toEqual(["c1"]);
    await app.abort("c1");
    expect(app.ui.toasts.value.at(-1)?.text).toBe(TURN_TEXT.stopping);
    expect(daemon.received.filter((c) => c.type === "abort")).toHaveLength(1);
    daemon.push({ type: "streaming_stopped", convId: "c1" } as Event);
    await p;
    expect(app.turns.stopping.value.size).toBe(0);
    expect(held).toMatchObject({ expectedStartedAt: 77 });
  });

  for (const change of ["finished", "restarted", "renamed"] as const) {
    test(`a subagent Stop confirmation stays bound to its Tasks entry when the child is ${change}`, async () => {
      const { app, bridge, daemon } = await ready();
      const child = { kind: "subagent" as const, id: "child", title: "Task", startedAt: 101 };
      app.sidebar.patch("c1", { tasks: [child] });
      let release!: () => void;
      bridge.handlers["channel.write"] = p => {
        if (p.data.includes("list_tasks")) return new Promise<void>(resolve => { release = resolve; });
      };
      daemon.on("abort", (cmd, d) => d.reply(cmd, { type: "ack" }));
      app.client.send({ type: "list_tasks" });
      await until(() => !!release);
      const stop = app.turns.stop(child.id, { parentId: "c1", startedAt: child.startedAt });
      app.sidebar.patch("c1", { tasks: change === "finished" ? [] : [
        { ...child, title: "New title", startedAt: change === "restarted" ? 102 : 101 },
      ] });
      release();
      await stop;
      expect(daemon.types().filter(t => t === "abort")).toHaveLength(change === "renamed" ? 1 : 0);
    });
  }

  test("stop: each conversation has its own slot (a subagent's Stop never blocks the open chat's)", async () => {
    const { app, daemon } = await ready();
    daemon.push({ type: "streaming_started", convId: "c1", startedAt: 77, model: "m" } as Event);
    await until(() => app.isStreaming("c1"));
    const aborts: { convId?: string }[] = [];
    daemon.on("abort", (cmd) => { aborts.push(cmd as { convId?: string }); });
    const child = app.abort("child-1");
    await until(() => aborts.length === 1);
    const open = app.abort("c1");
    await until(() => aborts.length === 2);
    expect(aborts.map((a) => a.convId)).toEqual(["child-1", "c1"]);
    expect([...app.turns.stopping.value].sort()).toEqual(["c1", "child-1"]);
    expect(app.ui.toasts.value.some((t) => t.text === TURN_TEXT.stopping)).toBe(false);
    daemon.push({ type: "streaming_stopped", convId: "c1" } as Event);
    await open;
    expect([...app.turns.stopping.value]).toEqual(["child-1"]);
    daemon.push({ type: "streaming_stopped", convId: "child-1" } as Event);
    await child;
    expect(app.turns.stopping.value.size).toBe(0);
  });

  for (const loadedTurns of [0, 1, 2]) {
    test(`peer rewind retains live turns after ${loadedTurns} loaded turns`, async () => {
      const kept = [USER("one", 10), AI("first", 11), USER("two", 20), AI("second", 21)];
      const { app, daemon } = await ready({ entries: kept.slice(0, 2 * loadedTurns) });
      const store = app.transcripts.peek("c1")!;
      for (let i = loadedTurns; i < 3; i++) {
        const startedAt = (i + 1) * 10;
        daemon.push({ type: "user_message", convId: "c1", startedAt, text: ["one", "two", "cut"][i]! },
          { type: "streaming_started", convId: "c1", startedAt, model: "m", provider: "openai" },
          { type: "text_chunk", convId: "c1", text: ["first", "second", "last"][i]! },
          { type: "streaming_stopped", convId: "c1" });
      }
      await until(() => store.current.messages.length === 6);
      daemon.on("load_conversation", (cmd, d) => d.reply(cmd, loaded("c1", kept)));
      daemon.push({ type: "conversation_unwound", status: "applied", operationId: "terminal", convId: "c1",
        userMessageIndex: 2, historyTotalEntries: 4, contextTokens: 20, summary: summary("c1") });
      await until(() => store.current.messages.length !== 6 && !store.loading.peek());
      expect(store.current.messages.filter((m) => m.kind === "user").map((m) => m.text)).toEqual(["one", "two"]);
      expect(store.current.messages).toHaveLength(4);
      expect(daemon.types().filter((type) => type === "load_conversation")).toHaveLength(loadedTurns === 2 ? 1 : 2);
    });
  }

  test("rewind eligibility: fingerprint, compaction lock, missing image bytes, streaming", async () => {
    const entries = [USER("one", 10), AI("a", 11), USER("locked", 20, { contextCheckpoint: { contextTokens: 1, editable: false } }), AI("b", 21),
      USER("pic", 30, { images: [{ mediaType: "image/png", base64: "", sizeBytes: 9, imageId: "i1" }] }), AI("c", 31), USER("nofp", 40, { unwindFingerprint: undefined })];
    const { app } = await ready({ entries });
    const users = app.transcripts.peek("c1")!.current.messages.filter((m): m is UserMsg => m.kind === "user");
    expect(app.turns.canRewind("c1", users[0]!)).toEqual({ ok: true, userMessageIndex: 0 });
    expect(app.turns.canRewind("c1", users[1]!).ok).toBe(false);
    expect(app.turns.canRewind("c1", users[2]!)).toEqual({ ok: false, reason: TURN_TEXT.imagesMissing });
    expect(app.turns.canRewind("c1", users[3]!).ok).toBe(false);
  });

  for (const mode of ["identified", "legacy", "live echo"] as const) {
    test(`rewind names the last reviewed canonical user on the wire (${mode})`, async () => {
      const last: DisplayEntry = mode === "legacy" ? { type: "user", text: "last" }
        : USER("last", 70, { metadata: { startedAt: 70, endedAt: 70, model: "m", tokens: 0, messageId: "last-id" } });
      const entries = [USER("before", 10), AI("past", 20), USER("edit", 30), AI("one", 40), USER("other", 50), AI("two", 60), last, AI("end", 80)];
      const { app, daemon } = await ready({ entries, extra: {
        historyStartIndex: 14, historyStartUserIndex: 7, historyTotalEntries: 14 + entries.length, hasOlderHistory: true,
      } });
      if (mode === "live echo") app.handleEvent({ type: "user_message", convId: "c1", text: "not canonical", startedAt: 90, messageId: "new-id" });
      const reviewed = app.turns.reviewRewind("c1");
      const target = reviewed.messages[2] as UserMsg;
      daemon.on("unwind_conversation", (cmd, d) => d.reply(cmd, { type: "error", message: "A newer message arrived." }));
      await expect(app.turns.rewind("c1", target, "edited", reviewed)).rejects.toThrow("A newer message arrived.");
      const sent = daemon.received.filter(c => c.type === "unwind_conversation");
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ userMessageIndex: 8, targetFingerprint: "fp-30", expectedStartedAt: 30 });
      expect(sent[0]?.expectedQueue).toEqual([]);
      expect(sent[0]?.expectedLastUser).toEqual(mode === "legacy"
        ? { index: 10 } : { index: 10, startedAt: 70, messageId: "last-id", fingerprint: "fp-70" });
      expect(app.drafts.get("c1")).toBe("edited");
      expect(app.transcripts.get("c1").current.messages).toEqual([...reviewed.messages]);
    });
  }

  test("rewind names only this chat’s reviewed queue, including photo order, quote and timing", async () => {
    const { app, daemon } = await ready({ entries: [USER("one", 10)] });
    const target = app.transcripts.get("c1").current.messages[0] as UserMsg;
    const q = { id: "q", convId: "c1", text: "text q", timing: "message-end" as const, source: "daemon" as const, createdAt: 1 };
    const photos = { ...q, id: "photos", text: "雪\n📎", timing: "next-turn" as const, replyTo: "quote",
      images: [IMG, { mediaType: "image/jpeg" as const, base64: "AQID", sizeBytes: 3 }] };
    app.handleEvent({ type: "queue_updated", messages: [q, photos, { ...q, id: "other", convId: "c2" }] });
    daemon.on("unwind_conversation", (cmd, d) => d.reply(cmd, { type: "error", message: "Queue changed in transit." }));
    const attempt = app.turns.rewind("c1", target, "edited");
    // An unrelated chat, new protected obligation and reordered identical
    // rows don't invalidate what the user reviewed.
    app.handleEvent({ type: "queue_updated", messages: [
      { ...photos, images: photos.images.map(image => ({ ...image })) }, { ...q },
      { ...q, id: "task", automation: { kind: "background_task_completion" } },
    ] });
    await expect(attempt).rejects.toThrow("Queue changed in transit.");
    expect(daemon.received.find(c => c.type === "unwind_conversation")?.expectedQueue).toEqual([
      { id: "q", timing: "message-end", content: "064f52175c31d70d05fc67e38af15ab13bad0bf51cbc1fff1bcd361c06e70846" },
      { id: "photos", timing: "next-turn", content: "744d08b232a38ec0f4b82af5c73169e03db867bf496291314cd78f3d87ad0128" },
    ]);
    expect(app.drafts.get("c1")).toBe("edited");
  });

  for (const change of ["new", "text", "photo", "timing"] as const) {
    test(`rewind refuses a peer queue change behind an upload (${change})`, async () => {
      const { app, bridge, daemon } = await ready({ entries: [USER("one", 10)] });
      const target = app.transcripts.get("c1").current.messages[0] as UserMsg;
      const q = { id: "q", convId: "c1", text: "mine", timing: "message-end" as const, source: "daemon" as const, createdAt: 1 };
      app.handleEvent({ type: "queue_updated", messages: change === "new" ? [] : [q] });
      let release!: () => void;
      bridge.handlers["channel.write"] = ({ data }) => {
        if (data.includes("list_tasks")) return new Promise<void>(resolve => { release = resolve; });
      };
      app.client.send({ type: "list_tasks" });
      daemon.on("unwind_conversation", (cmd, d) => d.reply(cmd, { type: "error", message: "unexpected rewind" }));
      app.drafts.set("c1", "keep");
      const attempt = app.turns.rewind("c1", target, "edited").catch((e: Error) => e);
      await until(() => !!release && bridge.storage.has("drafts/c1"));
      const peer = change === "text" ? { ...q, text: "peer edit" } : change === "timing" ? { ...q, timing: "next-turn" as const }
        : change === "photo" ? { ...q, images: [IMG] } : q;
      app.handleEvent({ type: "queue_updated", messages: [peer] });
      release();
      expect(await attempt).toBeInstanceOf(Error);
      expect(daemon.types()).not.toContain("unwind_conversation");
      expect(app.sidebar.queue.peek()).toEqual([peer]);
      expect(app.drafts.get("c1")).toBe("keep");
      expect(JSON.parse(bridge.storage.get("drafts/c1")!).text).toBe("keep");
    });
  }

  test("rewind: draft + images flushed before unwind; stream events suppressed; submit refused; suffix cut", async () => {
    const entries = [USER("first", 10), AI("a", 11), USER("second", 20, { images: [IMG] }), AI("b", 21)];
    const { app, bridge, daemon } = await ready({ entries, extra: { historyStartUserIndex: 4, historyStartIndex: 8, historyTotalEntries: 12 } });
    const store = app.transcripts.peek("c1")!;
    const target = store.current.messages.filter((m): m is UserMsg => m.kind === "user")[1]!;
    let held: { reqId?: string; operationId?: string } | null = null;
    daemon.on("unwind_conversation", (cmd) => { held = cmd; });
    app.drafts.set("c1", "half typed");
    const p = app.turns.rewind("c1", target, "second, edited");
    await until(() => held !== null);
    // Durable before the irreversible command went out.
    const setIdx = bridge.calls.findIndex((c) => c.method === "storage.setMany" && "drafts/c1" in (c.params as { entries: Record<string, string> }).entries);
    const writeIdx = bridge.calls.findIndex((c) => c.method === "channel.write" && String((c.params as { data: string }).data).includes("unwind_conversation"));
    expect(setIdx).toBeGreaterThanOrEqual(0);
    expect(setIdx).toBeLessThan(writeIdx);
    expect(JSON.parse((bridge.calls[setIdx]!.params as { entries: Record<string, string> }).entries["drafts/c1"]!).text).toBe("second, edited\nhalf typed");
    expect(held).toMatchObject({ userMessageIndex: 5, targetFingerprint: "fp-20", expectedStartedAt: 20,
      expectedLastUser: { index: 5, startedAt: 20, fingerprint: "fp-20" } });
    expect(app.drafts.get("c1")).toBe("second, edited\nhalf typed");
    expect(app.attachments.get("c1").map((a) => a.kind)).toEqual(["image"]);
    // Pending: the doomed suffix's stream events are ignored and a submit is refused.
    daemon.push({ type: "streaming_started", convId: "c1", startedAt: 99, model: "m" } as Event);
    await tick(10);
    expect(store.current.pending).toBeNull();
    expect(await app.submit("now")).toBe(false);
    expect(app.ui.toasts.value.at(-1)?.text).toBe(TURN_TEXT.rewinding);
    daemon.reply(held!, { type: "conversation_unwound", status: "applied", operationId: held!.operationId!, convId: "c1", userMessageIndex: 5, historyTotalEntries: 10, contextTokens: 20, summary: summary("c1") } as Event);
    await p;
    expect(app.turns.rewinding.value).toBeNull();
    expect(store.current.messages.map((m) => m.kind)).toEqual(["user", "assistant"]);
    expect(store.current.contextTokens).toBe(20);
  });

  for (const [blocked, completed] of [["draft", false], ["channel", false], ["channel", true]] as const) {
    test(`rewind waiting on the ${blocked} leaves a ${completed ? "completed" : "running"} peer turn intact`, async () => {
      const { app, bridge, daemon } = await ready({ entries: [USER("one", 10), AI("a", 11)] });
      const store = app.transcripts.peek("c1")!;
      const target = store.current.messages[0] as UserMsg;
      let release!: () => void;
      const gate = () => new Promise<void>(resolve => { release = resolve; });
      if (blocked === "draft") {
        bridge.handlers["storage.setMany"] = ({ entries }) => {
          if (entries["drafts/c1"]) return gate();
        };
      } else {
        bridge.handlers["channel.write"] = ({ data }) => {
          if (data.includes("list_tasks")) return gate();
        };
        app.client.send({ type: "list_tasks" });
      }
      daemon.on("unwind_conversation", (cmd, d) => d.reply(cmd, { type: "error", message: "unexpected unwind" }));
      app.drafts.set("c1", "keep");
      const attempt = app.turns.rewind("c1", target, "changed").catch((e: Error) => e);
      await until(() => !!release && (blocked === "draft" || bridge.storage.has("drafts/c1")));
      const busy = app.turns.isRewinding("c1");
      daemon.push({ type: "streaming_started", convId: "c1", startedAt: 21, streamTurnId: "peer", model: "m", provider: "anthropic" });
      if (completed) {
        daemon.push({ type: "message_complete", convId: "c1", endedAt: 24, tokens: 1, blocks: [{ type: "text", text: "peer reply" }] });
      }
      daemon.push({ type: "conversation_updated", summary: summary("c2", { title: "barrier" }) });
      await until(() => app.sidebar.conversations.peek().get("c2")?.title === "barrier");
      delete bridge.handlers["storage.setMany"];
      release();
      const error = await attempt;
      expect(daemon.types()).not.toContain("unwind_conversation");
      expect(error).toBeInstanceOf(Error);
      expect(busy).toBe(true);
      expect(app.drafts.get("c1")).toBe("keep");
      expect(JSON.parse(bridge.storage.get("drafts/c1")!).text).toBe("keep");
      if (completed) expect(store.current.messages.at(-1)).toMatchObject({ blocks: [{ text: "peer reply" }] });
      else expect(store.current.pending?.metadata.streamTurnId).toBe("peer");
      expect(app.turns.isRewinding("c1")).toBe(false);
      await app.client.probe();
      expect(app.client.status.peek()).toBe("ready");
    });
  }

  test("paging in earlier history under the rewind editor preserves the reviewed suffix", async () => {
    const { app, daemon } = await ready({ entries: [USER("one", 10), AI("reply", 11)],
      extra: { historyStartIndex: 2, historyStartUserIndex: 1, historyTotalEntries: 4, hasOlderHistory: true },
    });
    const store = app.transcripts.get("c1");
    const reviewed = app.turns.reviewRewind("c1");
    store.dispatch({ type: "conversation_history_loaded", convId: "c1", entries: [USER("earlier", 1), AI("old", 2)],
      historyStartIndex: 0, historyStartUserIndex: 0, historyEndIndex: 2, historyTotalEntries: 4, hasOlderHistory: false });
    daemon.on("unwind_conversation", (cmd, d) => d.reply(cmd, { type: "error", message: "received" }));
    await expect(app.turns.rewind("c1", reviewed.messages[0] as UserMsg, "edited", reviewed)).rejects.toThrow("received");
    expect(daemon.received.find(c => c.type === "unwind_conversation")).toMatchObject({ userMessageIndex: 1 });
  });

  for (const change of ["reply", "middle", "loaded work"] as const) {
    test(`rewind checks the reviewed suffix behind a blocked upload (${change})`, async () => {
      const folded: DisplayEntry = { type: "ai", metadata: null, blocks: [
        { type: "tool_call", toolName: "bash", toolCallId: "t", input: {}, summary: "", elided: { entry: 1, block: 0 } },
      ] };
      const entries = [USER("one", 10), folded, USER("middle", 20), AI("reply", 21)];
      const { app, bridge, daemon } = await ready({ entries });
      const target = app.transcripts.peek("c1")!.current.messages[0] as UserMsg;
      let release!: () => void;
      bridge.handlers["channel.write"] = ({ data }) => {
        if (data.includes("list_tasks")) return new Promise<void>(resolve => { release = resolve; });
      };
      app.client.send({ type: "list_tasks" });
      daemon.on("unwind_conversation", (cmd, d) => d.reply(cmd, { type: "error", message: "received" }));
      const attempt = app.turns.rewind("c1", target, "edited").catch((e: Error) => e);
      await until(() => !!release && bridge.storage.has("drafts/c1"));
      if (change === "loaded work") {
        app.transcripts.get("c1").dispatch({ type: "display_blocks_loaded", convId: "c1", ranges: [{ entry: 1, start: 0, blocks: [
          { type: "tool_call", toolName: "bash", toolCallId: "t", input: { command: "ls" }, summary: "ls" },
        ] }] });
      } else {
        app.handleEvent({
          type: "history_updated", convId: "c1", entries: entries.map((m, i) =>
            change === "reply" && i === 3 ? AI("peer response", 21) : change === "middle" && i === 2 ? USER("peer edit", 20) : m),
          contextTokens: 1, toolOutputsIncluded: false,
        });
      }
      release();
      await attempt;
      expect(daemon.types().filter(t => t === "unwind_conversation")).toHaveLength(change === "loaded work" ? 1 : 0);
      if (change !== "loaded work") expect(app.drafts.get("c1")).toBe("");
    });
  }

  test("rewind cannot cut history after a queued edit was replaced in storage", async () => {
    const { app, bridge, daemon } = await ready({ entries: [USER("one", 10), AI("a", 11)] });
    const target = app.transcripts.peek("c1")!.current.messages[0] as UserMsg;
    let release!: () => void;
    bridge.handlers["channel.write"] = ({ data }) => {
      if (data.includes("list_tasks")) return new Promise<void>(resolve => { release = resolve; });
    };
    app.client.send({ type: "list_tasks" });
    daemon.on("unwind_conversation", (cmd, d) => d.reply(cmd, { type: "error", message: "unexpected unwind" }));
    const attempt = app.turns.rewind("c1", target, "edited").catch((e: Error) => e);
    await until(() => !!release && bridge.storage.has("drafts/c1"));
    app.drafts.set("c1", "newer");
    await app.persist.flush();
    release();
    expect(await attempt).toBeInstanceOf(Error);
    expect(daemon.types()).not.toContain("unwind_conversation");
    expect(JSON.parse(bridge.storage.get("drafts/c1")!).text).toBe("newer");
  });

  test("rewind serializes the protected edit after a previous draft write", async () => {
    const { app, daemon, bridge } = await ready({ entries: [USER("one", 10), AI("a", 11)] });
    const target = app.transcripts.peek("c1")!.current.messages[0] as UserMsg;
    app.drafts.set("c1", "before");
    let release!: () => void;
    bridge.handlers["storage.setMany"] = ({ entries }) => {
      if (entries["drafts/c1"] && JSON.parse(entries["drafts/c1"]).text === "before") {
        return new Promise<void>(resolve => { release = resolve; });
      }
    };
    const old = app.persist.flush();
    await until(() => !!release);
    daemon.on("unwind_conversation", (c, d) => d.reply(c, {
      type: "conversation_unwound", convId: "c1", userMessageIndex: 0, operationId: "cut", status: "applied",
      contextTokens: 0, historyTotalEntries: 0, summary: summary("c1"),
    }));
    const attempt = app.turns.rewind("c1", target, "edited");
    await app.client.probe();
    release();
    await Promise.all([old, attempt]);
    expect(daemon.types()).toContain("unwind_conversation");
    expect(JSON.parse(bridge.storage.get("drafts/c1")!).text).toBe("edited\nbefore");
  });

  test("failed rewind storage cannot erase a newer draft or photo", async () => {
    const { app, daemon, bridge } = await ready({ entries: [USER("one", 10, { images: [IMG] }), AI("a", 11)] });
    const target = app.transcripts.peek("c1")!.current.messages[0] as UserMsg;
    app.drafts.set("c1", "before");
    let reject!: () => void;
    bridge.handlers["storage.setMany"] = ({ entries }) => {
      if (entries["drafts/c1"]) return new Promise<void>((_, fail) => { reject = () => fail(new Error("locked")); });
    };
    const attempt = app.turns.rewind("c1", target, "edited");
    await until(() => !!reject);
    app.drafts.set("c1", "newer");
    const doc = fromMediaFile({ name: "pic.png", mimeType: IMG.mediaType, base64: PNG, sizeBytes: 70 });
    app.attachments.add("c1", [doc]);
    reject();
    await expect(attempt).rejects.toThrow(TURN_TEXT.draftNotSaved);
    expect(daemon.types()).not.toContain("unwind_conversation");
    expect(app.drafts.get("c1")).toBe("newer");
    expect(app.attachments.get("c1")).toEqual([doc]);
  });

  test("a manual update waits for the rewind receipt", async () => {
    const { app, daemon, bridge } = await ready({ entries: [USER("one", 10), AI("a", 11)] });
    const target = app.transcripts.peek("c1")!.current.messages[0] as UserMsg;
    const attempt = app.turns.rewind("c1", target, "edited");
    await until(() => daemon.types().includes("unwind_conversation"));
    await app.updates.apply();
    const early = bridge.calls.some(c => c.method === "updates.apply");
    daemon.reply(daemon.received.find(c => c.type === "unwind_conversation")!, {
      type: "conversation_unwound", convId: "c1", userMessageIndex: 0, operationId: "cut", status: "applied",
      contextTokens: 0, historyTotalEntries: 0, summary: summary("c1"),
    });
    await attempt;
    expect(early).toBe(false);
    await app.updates.apply();
    expect(bridge.calls.some(c => c.method === "updates.apply")).toBe(true);
  });

  for (const receipt of ["targeted", "legacy", "refused"] as const) {
    test(`a peer prompt after a ${receipt} rewind reply in the same native batch stays visible`, async () => {
      const { app, daemon } = await ready({ entries: [USER("cut", 10), AI("answer", 11)] });
      const store = app.transcripts.peek("c1")!;
      const target = store.current.messages[0] as UserMsg;
      daemon.on("unwind_conversation", (cmd, d) => {
        if (cmd.type !== "unwind_conversation") return;
        const answer: Event = receipt === "legacy" ? loaded("c1", [], { reqId: cmd.reqId })
          : receipt === "refused" ? { type: "error", reqId: cmd.reqId, convId: "c1", message: "stale" }
          : { type: "conversation_unwound", reqId: cmd.reqId, status: "applied", operationId: cmd.operationId!,
              convId: "c1", userMessageIndex: 0, historyTotalEntries: 0, contextTokens: 0, summary: summary("c1") };
        d.push(answer,
          { type: "user_message", convId: "c1", text: "peer", startedAt: 50 },
          { type: "streaming_started", convId: "c1", provider: "anthropic", model: "m", startedAt: 50, streamTurnId: "next" });
      });
      const attempt = app.turns.rewind("c1", target, "edit");
      if (receipt === "refused") await expect(attempt).rejects.toThrow("stale");
      else await attempt;
      expect(store.current.messages.filter(m => m.kind === "user").map(m => m.text)).toEqual(
        receipt === "refused" ? ["cut", "peer"] : ["peer"]);
      expect(store.current.pending?.metadata.streamTurnId).toBe("next");
      expect(app.drafts.get("c1")).toBe("edit");
    });
  }

  test("a refused rewind reloads a turn hidden while the request was in flight", async () => {
    const entries = [USER("one", 10), AI("a", 11)];
    const { app, daemon } = await ready({ entries });
    const store = app.transcripts.peek("c1")!;
    const target = store.current.messages[0] as UserMsg;
    const attempt = app.turns.rewind("c1", target, "edited");
    await until(() => daemon.types().includes("unwind_conversation"));
    const peer = { startedAt: 21, endedAt: null, tokens: 0, model: "m", streamTurnId: "peer" };
    daemon.on("load_conversation", (c, d) => d.reply(c, loaded("c1", [...entries, USER("second", 21)],
      { pendingAI: { metadata: peer, blocks: [] } })));
    daemon.push({ type: "streaming_started", convId: "c1", provider: "anthropic", ...peer });
    daemon.reply(daemon.received.find(c => c.type === "unwind_conversation")!, { type: "error", message: "stale" });
    await expect(attempt).rejects.toThrow("stale");
    await app.client.probe();
    expect(store.current.pending?.metadata.streamTurnId).toBe("peer");
    expect(daemon.types().filter(t => t === "unwind_conversation")).toHaveLength(1);
  });

  test("rewind aborts without unwinding when the draft cannot be stored", async () => {
    const { app, bridge, daemon } = await ready({ entries: [USER("first", 10), AI("a", 11)] });
    const target = app.transcripts.peek("c1")!.current.messages[0] as UserMsg;
    bridge.handlers["storage.setMany"] = () => { throw "failed: disk full"; };
    app.drafts.set("c1", "keep me");
    await expect(app.turns.rewind("c1", target, "x")).rejects.toThrow(TURN_TEXT.draftNotSaved);
    expect(daemon.received.some((c) => c.type === "unwind_conversation")).toBe(false);
    expect(app.drafts.get("c1")).toBe("keep me");
  });

  const immediateCommands = [
    ["/replay", "replay_conversation"], ["/compact", "compact_conversation"], ["/trim messages 1", "trim_conversation"],
  ] as const;

  for (const [text, type] of immediateCommands) {
    test(`${text} names the latest reviewed prompt and preserves the draft on refusal`, async () => {
      const entries: DisplayEntry[] = [
        { type: "system_instructions", text: "instructions" }, USER("first", 10), AI("a", 11),
        USER("latest", 20, { metadata: { startedAt: 20, endedAt: 20, model: "m", tokens: 0, messageId: "last" } }), AI("b", 21),
      ];
      const { app, daemon } = await ready({ entries, extra: {
        historyStartIndex: 14, historyStartUserIndex: 6, historyTotalEntries: 18, hasOlderHistory: true,
      } });
      daemon.on(type, (cmd, d) => d.reply(cmd, { type: "error", message: "A newer message arrived." }));
      app.drafts.set("c1", text);
      expect(await app.submit(text)).toBe(false);
      const sent = daemon.received.filter(c => c.type === type);
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ expectedLastUser: { index: 7, startedAt: 20, messageId: "last", fingerprint: "fp-20" } });
      expect(app.drafts.get("c1")).toBe(text);
      expect(app.transcripts.get("c1").current.pending).toBeNull();
      expect(app.transcripts.get("c1").current.compactionStartedAt).toBeNull();
    });
  }

  for (const mode of ["legacy", "hidden", "live", "unknown offset", "deduplicated", "older page"] as const) {
    test(`immediate commands only name a known absolute last prompt (${mode})`, async () => {
      const entries: DisplayEntry[] = [AI("answer", 11)];
      if (mode !== "hidden" && mode !== "older page") entries.unshift({ type: "user", text: "prompt" });
      if (mode === "deduplicated") {
        const copy = USER("again", 3, { metadata: { startedAt: 3, endedAt: 3, tokens: 0, model: "m", queueEntryId: "same" } });
        entries.unshift(copy, copy);
      }
      const partial = mode === "unknown offset" || mode === "hidden" || mode === "older page";
      const { app, daemon } = await ready({ entries, extra: partial ? {
        historyStartIndex: 5, historyTotalEntries: 5 + entries.length, hasOlderHistory: true,
        ...(mode !== "unknown offset" ? { historyStartUserIndex: 3 } : {}),
      } : {} });
      if (mode === "live") app.handleEvent({ type: "user_message", convId: "c1", text: "live", startedAt: 12, messageId: "live-id" });
      if (mode === "older page") {
        app.transcripts.get("c1").dispatch({ type: "conversation_history_loaded", convId: "c1", entries: [USER("latest", 10)],
          historyStartIndex: 4, historyStartUserIndex: 2, historyEndIndex: 5, historyTotalEntries: 6, hasOlderHistory: true });
      }
      daemon.on("trim_conversation", (cmd, d) => d.reply(cmd, { type: "ack" }));
      expect(await app.submit("/trim thinking 1")).toBe(true);
      const sent = daemon.received.find(c => c.type === "trim_conversation");
      if (mode === "legacy") expect(sent).toMatchObject({ expectedLastUser: { index: 0 } });
      else if (mode === "older page") expect(sent).toMatchObject({ expectedLastUser: { index: 2, startedAt: 10, fingerprint: "fp-10" } });
      else expect(sent).not.toHaveProperty("expectedLastUser");
    });
  }

  for (const [text, type] of immediateCommands) {
    for (const changed of [true, false]) {
      test(`${text} behind an upload when a peer ${changed ? "replaced the history" : "renamed the chat"}`, async () => {
        const { app, bridge, daemon } = await ready({ entries: [USER("first", 10), AI("a", 11)],
          extra: { historyStartIndex: 2, historyStartUserIndex: 1, historyTotalEntries: 4, hasOlderHistory: true },
        });
        let release!: () => void;
        bridge.handlers["channel.write"] = ({ data }) => {
          if (data.includes("list_tasks")) return new Promise<void>(resolve => { release = resolve; });
        };
        daemon.on(type, (cmd, d) => d.reply(cmd, { type: "ack" }));
        app.client.send({ type: "list_tasks" });
        await until(() => !!release);
        app.drafts.set("c1", text);
        const attempt = app.submit(text);
        const store = app.transcripts.get("c1");
        app.handleEvent({ type: "conversation_updated", summary: summary("c1", { title: "Renamed" }) });
        if (changed) {
          // The peer rewound and sent another question. Even the entry
          // count and clocks can be the same by the time the upload ends.
          // A destructive trim can also change just the unseen first page.
          const trim = type === "trim_conversation";
          app.handleEvent({ type: "history_updated", convId: "c1", entries: [USER(trim ? "first" : "replacement", 10), AI("a", 11)],
            historyStartIndex: 2, historyStartUserIndex: 1, historyTotalEntries: 4, hasOlderHistory: true,
            contextTokens: 1, toolOutputsIncluded: false, resetHistoryWindow: trim });
        } else {
          store.dispatch({ type: "conversation_history_loaded", convId: "c1", entries: [USER("older", 1), AI("old", 2)],
            historyStartIndex: 0, historyStartUserIndex: 0, historyEndIndex: 2, historyTotalEntries: 4, hasOlderHistory: false });
        }
        release();
        const sent = await attempt;
        expect(daemon.types().filter(t => t === type)).toHaveLength(changed ? 0 : 1);
        expect(sent).toBe(!changed);
        expect(app.drafts.get("c1")).toBe(changed ? text : "");
        if (changed) {
          expect(store.current.messages[0]).toMatchObject({ text: type === "trim_conversation" ? "first" : "replacement" });
          expect(store.current.pending).toBeNull();
          expect(store.current.compactionStartedAt).toBeNull();
        }
        expect(app.client.status.peek()).toBe("ready");
      });
    }
  }

  for (const before of [true, false]) {
    test(`a competing turn with the same clock survives /replay failure ${before ? "before" : "after"} native handoff`, async () => {
      const { app, bridge, daemon } = await ready({ entries: [USER("first", 10), AI("a", 11)] });
      let release!: () => void;
      bridge.handlers["channel.write"] = ({ data }) => {
        if (data.includes("list_tasks")) return new Promise<void>(resolve => { release = resolve; });
      };
      app.client.send({ type: "list_tasks" });
      await until(() => !!release);
      const store = app.transcripts.get("c1");
      const startPeer = () => app.handleEvent({ type: "streaming_started", convId: "c1", provider: "anthropic",
        startedAt: store.current.pending!.metadata.startedAt, model: "m", streamTurnId: "peer" });
      daemon.on("replay_conversation", (cmd, d) => {
        if (!before) startPeer();
        d.reply(cmd, { type: "error", message: "Already streaming" });
      });
      const attempt = app.submit("/replay");
      if (before) startPeer();
      release();
      expect(await attempt).toBe(false);
      expect(store.current.pending?.metadata.streamTurnId).toBe("peer");
      expect(daemon.types().filter(t => t === "replay_conversation")).toHaveLength(before ? 0 : 1);
    });
  }

  test("replay/compact guards, local live tail, accepted by streaming_started", async () => {
    const { app, daemon } = await ready({ entries: [USER("first", 10), AI("a", 11)] });
    await expect(app.turns.replay(null)).rejects.toThrow("No active conversation to replay.");
    daemon.on("compact_conversation", (cmd, d) => d.push({ type: "streaming_started", convId: "c1", startedAt: (cmd as { startedAt: number }).startedAt, model: "m" } as Event));
    await app.turns.compact("c1");
    const s = app.transcripts.peek("c1")!.current;
    expect(s.pending).not.toBeNull();
    expect(s.compactionStartedAt).toBe(s.pending!.metadata.startedAt);
    await expect(app.turns.replay("c1")).rejects.toThrow("Cannot replay the conversation while it is streaming.");
    daemon.push({ type: "streaming_stopped", convId: "c1" } as Event);
    await until(() => !app.isStreaming("c1"));
    daemon.on("replay_conversation", (cmd, d) => d.reply(cmd, { type: "error", convId: "c1", message: "Already streaming" } as Event));
    await expect(app.turns.replay("c1")).rejects.toThrow("Already streaming");
    expect(app.transcripts.peek("c1")!.current.pending).toBeNull();
  });
});

test("an immediate hot update waits until recording ends", async () => {
  const { app, bridge } = await ready();
  await app.voice.start("c1");
  expect(app.voice.phaseFor("c1")).toBe("recording");
  bridge.emit({ type: "updates.staged", version: "v2", applyImmediately: true });
  await until(() => app.updates.staged.value?.version === "v2");
  expect(app.updates.busy.value).toBeNull();
  expect(app.updates.chipVisible.value).toBe(true);
  await app.voice.cancel("c1");
  app.updates.maybeApply();
  await until(() => bridge.calls.some((c) => c.method === "updates.apply"));
});
