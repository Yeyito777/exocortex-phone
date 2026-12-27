import { afterEach, expect, test } from "bun:test";
import { FakeBridge, fakeWAV } from "../src/bridge/fake";
import { base64ToBytes, bytesToBase64, parseWav } from "../src/util/wav";
import { ATTACH_ERRORS, fromMediaFile, MAX_IMAGE_BYTES } from "../src/state/attachments";
import { onComposerPaste } from "../src/ui/media/ComposerMedia";
import type { Event } from "../src/daemon/types";
import { App } from "../src/state/app";
import { MAX_DRAFT_CHARS } from "../src/state/drafts";
import { FakeDaemon, summary } from "./fake-daemon";
import { until } from "./helpers";

let running: App | undefined;
afterEach(() => {
  running?.dispose();
  running = undefined;
});

async function ready() {
  const bridge = new FakeBridge();
  await bridge.start();
  const daemon = new FakeDaemon(bridge);
  daemon.on("ping", (cmd, d) => {
    d.reply(cmd, { type: "pong" });
    d.push({ type: "conversations_list", conversations: [summary("c1"), summary("c2")], folders: [] });
  });
  daemon.on("load_conversation", (cmd, d) => d.reply(cmd, {
    type: "conversation_loaded", convId: (cmd as { convId: string }).convId,
    provider: "anthropic", model: "m", effort: "low", fastMode: false, contextTokens: 0, toolOutputsIncluded: false, entries: [], historyStartIndex: 0, historyTotalEntries: 0, hasOlderHistory: false,
  } as Event));
  const app = running = new App(bridge);
  await app.hydrate();
  app.start();
  await until(() => app.client.status.peek() === "ready" && app.sidebar.loaded.peek());
  app.openConversation("c1");
  await until(() => app.transcripts.peek("c1")?.current.loaded === true);
  return { bridge, daemon, app, voice: app.voice };
}

test("rapid pause then finish transcribes the segment exactly once", async () => {
  const { voice, bridge, daemon } = await ready();
  daemon.on("transcribe_audio", (cmd, d) => d.reply(cmd, { type: "transcription_result", text: "once" } as Event));
  await voice.start("c1");
  await Promise.all([voice.pause(), voice.finish("c1")]);
  expect(bridge.calls.filter(c => c.method === "audio.read")).toHaveLength(1);
  expect(bridge.calls.filter(c => c.method === "audio.stop")).toHaveLength(1);
  expect(daemon.types().filter(t => t === "transcribe_audio")).toHaveLength(1);
});

test("background during pause keeps one copy of the recording", async () => {
  const { voice, bridge } = await ready();
  await voice.start("c1");
  const id = bridge.recordingId;
  const pause = voice.pause();
  bridge.emit({ type: "app.state", state: "background" });
  await pause;
  await until(() => !voice.busy);
  expect(voice.savedFor("c1")?.segments.map(s => s.recordingId)).toEqual([id!]);
});

test("temporary failure to list interrupted audio does not lose the last segment", async () => {
  const { voice, bridge } = await ready();
  await voice.start("c1");
  await voice.pause();
  await voice.resume();
  bridge.stopFakeRecording();
  bridge.handlers["audio.list"] = () => { throw new Error("locked"); };
  await voice.suspend();
  expect(voice.savedFor("c1")?.segments.map(s => s.recordingId)).toEqual([...bridge.recordings.keys()]);
});

test("an empty native listing after interruption cannot turn a two-part upload into just the first part", async () => {
  const { voice, bridge, daemon } = await ready();
  await voice.start("c1");
  await voice.pause();
  await voice.resume();
  bridge.stopFakeRecording();
  // The shell also returns an empty array if directory enumeration fails.
  bridge.handlers["audio.list"] = () => ({ recordings: [] });
  daemon.on("transcribe_audio", (cmd, d) => d.reply(cmd, { type: "transcription_result", text: "both" }));
  await voice.finish("c1");
  expect(bridge.calls.filter(c => c.method === "audio.read")).toHaveLength(2);
  expect(daemon.types().filter(t => t === "transcribe_audio")).toHaveLength(1);
  expect(bridge.recordings.size).toBe(0);
});

for (const end of ["saved", "interrupted"] as const) {
  test(`an empty native listing on cold start preserves the ${end} clip`, async () => {
    const { voice, bridge } = await ready();
    await voice.start("c1");
    const id = bridge.recordingId!;
    if (end === "saved") await voice.suspend();
    else bridge.stopFakeRecording();
    await until(() => !!bridge.storage.get("voice/c1")?.includes(id));
    bridge.handlers["audio.list"] = () => ({ recordings: [] });
    const restored = new App(bridge);
    try {
      await restored.voice.load();
      expect(restored.voice.savedFor("c1")?.segments.map(s => s.recordingId)).toEqual([id]);
      await restored.voice.start("c1");
      expect(bridge.recordingId).toBeNull();
      expect(bridge.calls.some(c => c.method === "audio.read" || c.method === "audio.delete")).toBe(false);
      expect(bridge.storage.get("voice/c1")).toContain(id);
      restored.voice.discard("c1");
      expect(bridge.recordings.size).toBe(0);
    } finally {
      restored.dispose();
    }
  });
}

test("Retry with an unreadable second segment never uploads or deletes the first", async () => {
  const { app, voice, bridge, daemon } = await ready();
  await voice.start("c1");
  await voice.pause();
  await voice.resume();
  await voice.suspend();
  const ids = [...bridge.recordings.keys()];
  const [first, second] = ids;
  await until(() => !!bridge.storage.get("voice/c1")?.includes(second!));
  app.dispose();
  bridge.handlers["audio.list"] = () => ({ recordings: [bridge.recordings.get(first!)!.recording] });
  bridge.handlers["audio.read"] = ({ recordingId }) => {
    if (recordingId === second) throw new Error("locked");
  };
  daemon.on("transcribe_audio", (cmd, d) => d.reply(cmd, { type: "transcription_result", text: "both" }));
  const restored = running = new App(bridge);
  await restored.hydrate();
  restored.start();
  await until(() => restored.client.status.peek() === "ready" && restored.drafts.isLoaded && !!restored.voice.savedFor("c1"));
  await restored.voice.finish("c1");
  expect(daemon.types()).not.toContain("transcribe_audio");
  expect(restored.drafts.get("c1")).toBe("");
  expect(bridge.calls.filter(c => c.method === "audio.read")).toHaveLength(2);
  expect([...bridge.recordings.keys()]).toEqual(ids);
  expect(restored.voice.savedFor("c1")?.segments.map(s => s.recordingId)).toEqual(ids);
  delete bridge.handlers["audio.read"];
  await restored.voice.finish("c1");
  expect(restored.drafts.get("c1")).toBe("both");
  expect(bridge.recordings.size).toBe(0);
});

for (const placeholder of [0, 0xffffffff]) {
  test(`Retry repairs AVAudioRecorder lengths left at ${placeholder} on a single interrupted segment`, async () => {
    const { app, voice, bridge, daemon } = await ready();
    await voice.start("c1");
    const id = bridge.recordingId!;
    // The shell's VoiceSpoolTests model the extra FLLR before the data chunk.
    // A crash during recording leaves RIFF and data sizes unwritten.
    const wav = fakeWAV(32000);
    const bytes = new Uint8Array(4096 + 32000);
    bytes.set(wav.subarray(0, 36));
    bytes.set(new TextEncoder().encode("FLLR"), 36);
    bytes.set(wav.subarray(36), 4088);
    bytes.fill(7, 4096);
    const view = new DataView(bytes.buffer);
    view.setUint32(4, placeholder, true);
    view.setUint32(40, 4044, true);
    view.setUint32(4092, placeholder, true);
    const recording = bridge.stopFakeRecording();
    bridge.recordings.set(id, { recording: { ...recording, sizeBytes: bytes.length }, base64: bytesToBase64(bytes) });
    await until(() => !!bridge.storage.get("voice/c1")?.includes(id));
    app.dispose();
    const restored = running = new App(bridge);
    await restored.hydrate();
    restored.start();
    await until(() => restored.client.status.peek() === "ready" && !!restored.voice.savedFor("c1"));
    daemon.on("transcribe_audio", (cmd, d) => d.reply(cmd, { type: "error", message: "offline" }));
    await restored.voice.finish("c1");
    const upload = daemon.received.find(c => c.type === "transcribe_audio")!;
    const raw = base64ToBytes(upload.audioBase64);
    const header = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    expect(header.getUint32(4, true)).toBe(raw.length - 8);
    const pcm = parseWav(raw)!.data;
    expect(header.getUint32(pcm.byteOffset - raw.byteOffset - 4, true)).toBe(32000);
    expect(pcm.length).toBe(32000);
    expect(pcm.every(b => b === 7)).toBe(true);
    expect(bridge.recordings.get(id)?.base64 === bytesToBase64(bytes)).toBe(true);
    expect(restored.voice.savedFor("c1")?.segments.map(s => s.recordingId)).toEqual([id]);
  });
}

for (const damage of ["partial frame", "shorter than RIFF"] as const) {
  test(`Retry keeps both recordings when an interrupted WAV is incomplete (${damage})`, async () => {
    const { app, voice, bridge, daemon } = await ready();
    await voice.start("c1");
    // The recorder couldn't determine the first file's size at stop.
    bridge.handlers["audio.stop"] = () => ({ ...bridge.stopFakeRecording(), sizeBytes: 0 });
    await voice.pause();
    delete bridge.handlers["audio.stop"];
    await voice.resume();
    await voice.suspend();
    const ids = [...bridge.recordings.keys()];
    const first = ids[0]!;
    // Its data chunk size was never finalized either.
    const clip = voice.savedFor("c1")!;
    expect(clip.segments[0]!.sizeBytes).toBe(0);
    const damaged = fakeWAV(32000).subarray(0, 44 + (damage === "partial frame" ? 15999 : 16000));
    const header = new DataView(damaged.buffer);
    header.setUint32(40, 0, true);
    if (damage === "partial frame") header.setUint32(4, 0, true);
    bridge.handlers["audio.read"] = ({ recordingId }) => {
      if (recordingId === first) return { base64: bytesToBase64(damaged), mimeType: "audio/wav" };
    };
    daemon.on("transcribe_audio", (cmd, d) => d.reply(cmd, { type: "transcription_result", text: "only what arrived" }));
    await voice.finish("c1");
    expect(daemon.types()).not.toContain("transcribe_audio");
    expect([...bridge.recordings.keys()]).toEqual(ids);
    expect(voice.savedFor("c1")).toBe(clip);
    expect(app.drafts.get("c1")).toBe("");
    delete bridge.handlers["audio.read"];
    daemon.on("transcribe_audio", (cmd, d) => d.reply(cmd, { type: "transcription_result", text: "both" }));
    await voice.finish("c1");
    expect(app.drafts.get("c1")).toBe("both");
    expect(bridge.recordings.size).toBe(0);
  });
}

test("a shortened second WAV must not silently discard the missing audio on Retry", async () => {
  const { app, voice, bridge, daemon } = await ready();
  await voice.start("c1");
  await voice.pause();
  await voice.resume();
  await voice.suspend();
  const ids = [...bridge.recordings.keys()];
  const second = ids[1]!;
  await until(() => !!bridge.storage.get("voice/c1")?.includes(second));
  app.dispose();
  // audio.list uses the current file size even if the original was longer.
  const full = bridge.recordings.get(second)!;
  const short = fakeWAV(2000); // Valid WAV header but smaller than audio.stop reported.
  bridge.recordings.set(second, {
    recording: { ...full.recording, sizeBytes: short.length }, base64: bytesToBase64(short),
  });
  daemon.on("transcribe_audio", (cmd, d) => d.reply(cmd, { type: "transcription_result", text: "heard only the first" }));
  const restored = running = new App(bridge);
  await restored.hydrate();
  restored.start();
  await until(() => restored.client.status.peek() === "ready" && restored.drafts.isLoaded && !!restored.voice.savedFor("c1"));
  await restored.voice.finish("c1");
  expect(daemon.types()).not.toContain("transcribe_audio");
  expect(restored.drafts.get("c1")).toBe("");
  expect([...bridge.recordings.keys()]).toEqual(ids);
  expect(restored.voice.savedFor("c1")?.segments.map(s => s.recordingId)).toEqual(ids);
  bridge.recordings.set(second, full);
  daemon.on("transcribe_audio", (cmd, d) => d.reply(cmd, { type: "transcription_result", text: "both" }));
  await restored.voice.finish("c1");
  expect(restored.drafts.get("c1")).toBe("both");
  expect(bridge.recordings.size).toBe(0);
});

test("a late transcript cannot reset another chat's paused meter", async () => {
  const { app, voice, daemon, bridge } = await ready();
  let reply: (() => void) | undefined;
  daemon.on("transcribe_audio", (cmd, d) => {
    reply = () => d.reply(cmd, { type: "transcription_result", text: "first" } as Event);
  });
  await voice.start("c1");
  const done = voice.finish("c1");
  await until(() => !!reply);
  app.openConversation("c2");
  await voice.start("c2");
  voice.onLevel({ recordingId: bridge.recordingId!, level: 0.7, elapsedMs: 1000 });
  await voice.pause();
  reply!();
  await done;
  expect(app.drafts.get("c1")).toBe("first");
  expect(app.drafts.get("c2")).toBe("");
  expect(voice.elapsedMs.peek()).toBe(1000);
  expect(voice.samples.peek()).toContain(0.7);
});

test("slow cancel acknowledgement cannot clear the next saved recording", async () => {
  const { voice, bridge } = await ready();
  let ack!: () => void;
  bridge.handlers["audio.cancel"] = () => {
    bridge.recordingId = null;
    return new Promise<null>(resolve => { ack = () => resolve(null); });
  };
  await voice.start("c1");
  const cancelling = voice.cancel("c1");
  await voice.start("c1");
  const id = bridge.recordingId;
  expect(id).toBeTruthy();
  await voice.suspend();
  ack();
  await cancelling;
  expect(voice.savedFor("c1")?.segments.map(s => s.recordingId)).toEqual([id!]);
  expect(JSON.parse(bridge.storage.get("voice/c1")!).segments[0].recordingId).toBe(id);
});

const image = { name: "photo.png", mimeType: "image/png", sizeBytes: 3, base64: "AQID" };

test("a photo picker that loses its last slot to a paste reports the skipped photo", async () => {
  const { app, bridge } = await ready();
  const store = app.attachments;
  store.set("c1", Array.from({ length: 5 }, () => fromMediaFile(image)));
  let select!: () => void;
  bridge.handlers["media.pickPhotos"] = () => new Promise(resolve => { select = () => resolve({ files: [image] }); });
  const picking = store.import("c1", "photos");
  bridge.mediaFiles["media.clipboardImage"] = [image];
  expect(await store.import("c1", "paste")).toBe(1);
  select();
  expect(await picking).toBe(0);
  expect(store.get("c1")).toHaveLength(6);
  expect(store.errorFor("c1").peek()).toBe(ATTACH_ERRORS.tooMany);
});

test("an oversized clipboard image is rejected before allocating a base64 copy", async () => {
  const { app } = await ready();
  const original = Object.getOwnPropertyDescriptor(globalThis, "FileReader");
  let read = false;
  class Reader {
    onerror?: () => void;
    readAsDataURL() { read = true; this.onerror?.(); }
  }
  Object.defineProperty(globalThis, "FileReader", { configurable: true, value: Reader });
  try {
    const files = [{ type: "image/png", name: "large.png", size: MAX_IMAGE_BYTES + 1 }];
    onComposerPaste(app, "c1", {
      clipboardData: { files, types: ["Files"] }, preventDefault() {},
    } as unknown as ClipboardEvent);
    await until(() => !app.attachments.hasImports, 250);
    expect(read).toBe(false);
    expect(app.attachments.errorFor("c1").peek()).toContain("4 MB");
  } finally {
    if (original) Object.defineProperty(globalThis, "FileReader", original);
    else Reflect.deleteProperty(globalThis, "FileReader");
  }
});

for (const outcome of ["full", "abort", "error"]) {
  test(`browser paste handles ${outcome} while reading clipboard photos`, async () => {
    const { app, bridge } = await ready();
    const store = app.attachments;
    const original = Object.getOwnPropertyDescriptor(globalThis, "FileReader");
    let complete!: () => void;
    class Reader {
      result = "data:image/png;base64,AQID";
      error = new Error("read error");
      onload?: () => void;
      onerror?: () => void;
      onabort?: () => void;
      readAsDataURL(file: File) {
        if (file.name === "good.png") this.onload?.();
        else complete = () => {
          if (outcome === "full") this.onload?.();
          else if (outcome === "abort") this.onabort?.();
          else this.onerror?.();
        };
      }
    }
    Object.defineProperty(globalThis, "FileReader", { configurable: true, value: Reader });
    try {
      if (outcome === "full") store.set("c1", Array.from({ length: 5 }, () => fromMediaFile(image)));
      const files = [new File(["img"], "first.png", { type: "image/png" })];
      if (outcome !== "full") files.push(new File(["img"], "good.png", { type: "image/png" }));
      onComposerPaste(app, "c1", {
        clipboardData: { files, types: ["Files"] }, preventDefault() {},
      } as unknown as ClipboardEvent);
      expect(store.hasImports).toBe(true);
      if (outcome === "full") {
        bridge.mediaFiles["media.pickPhotos"] = [image];
        await store.import("c1", "photos");
      }
      complete();
      await until(() => !store.hasImports, 250);
      expect(store.get("c1")).toHaveLength(outcome === "full" ? 6 : 1);
      expect(store.errorFor("c1").peek()).toBe(outcome === "full" ? ATTACH_ERRORS.tooMany : ATTACH_ERRORS.invalidImage);
    } finally {
      if (original) Object.defineProperty(globalThis, "FileReader", original);
      else Reflect.deleteProperty(globalThis, "FileReader");
    }
  });
}

test("another pending picker's success does not hide a failed clipboard import", async () => {
  const { app, bridge } = await ready();
  const store = app.attachments;
  let select!: () => void;
  bridge.handlers["media.pickPhotos"] = () => new Promise(resolve => { select = () => resolve({ files: [image] }); });
  const picking = store.import("c1", "photos");
  bridge.mediaFiles["media.clipboardImage"] = [];
  expect(await store.import("c1", "paste")).toBe(0);
  select();
  expect(await picking).toBe(1);
  expect(store.errorFor("c1").peek()).toBe("There is no image on the clipboard.");
});

// The recorder has started, but its reply has not reached the web page yet.
function delayStart(bridge: FakeBridge) {
  let release!: () => void;
  bridge.handlers["audio.start"] = () => new Promise(resolve => {
    bridge.recordingId = "delayed";
    release = () => resolve({ recordingId: "delayed" });
  });
  return () => release();
}

test("switching chats before audio.start answers preserves the original recording", async () => {
  const { voice, bridge, app } = await ready();
  const release = delayStart(bridge);
  const starting = voice.start("c1");
  await until(() => bridge.recordingId === "delayed");
  app.openConversation("c2");
  release();
  await starting;
  await until(() => !voice.busy);
  expect(voice.savedFor("c1")?.segments.map(s => s.recordingId)).toEqual(["delayed"]);
  expect(bridge.recordings.has("delayed")).toBe(true);
  expect(bridge.recordingId).toBeNull();
  expect(voice.savedFor("c2")).toBeUndefined();
});

test("finishing during resume includes the new segment and stops the mic", async () => {
  const { voice, bridge, daemon } = await ready();
  daemon.on("transcribe_audio", (cmd, d) => d.reply(cmd, { type: "transcription_result", text: "both" } as Event));
  await voice.start("c1");
  await voice.pause();
  const release = delayStart(bridge);
  const resuming = voice.resume();
  const done = voice.finish("c1");
  release();
  await Promise.all([resuming, done]);
  expect(bridge.calls.filter(c => c.method === "audio.read")).toHaveLength(2);
  expect(bridge.recordingId).toBeNull();
  expect(bridge.recordings.size).toBe(0);
});

test("pausing during resume cannot leave an active microphone behind a paused strip", async () => {
  const { voice, bridge } = await ready();
  await voice.start("c1");
  await voice.pause();
  const release = delayStart(bridge);
  const resuming = voice.resume();
  const pausing = voice.pause();
  release();
  await Promise.all([resuming, pausing]);
  expect(bridge.recordingId).toBeNull();
  expect(voice.phaseFor("c1")).toBe("paused");
  expect(voice.live.peek()?.segments).toHaveLength(2);
});

test("interruption before audio.start replies still reaches the saved recording bar", async () => {
  const { voice, bridge } = await ready();
  const release = delayStart(bridge);
  const starting = voice.start("c1");
  await until(() => bridge.recordingId === "delayed");
  bridge.stopFakeRecording();
  const interrupted = voice.onInterrupted({ recordingId: "delayed" });
  release();
  await Promise.all([starting, interrupted]);
  expect(voice.busy).toBe(false);
  expect(voice.savedFor("c1")?.segments.map(s => s.recordingId)).toEqual(["delayed"]);
});

test("cancelling while audio.start replies still deletes the interrupted recording", async () => {
  const { voice, bridge } = await ready();
  const release = delayStart(bridge);
  const starting = voice.start("c1");
  await until(() => bridge.recordingId === "delayed");
  bridge.stopFakeRecording();
  const cancel = voice.cancel("c1");
  release();
  await Promise.all([starting, cancel]);
  expect(bridge.recordings.size).toBe(0);
  expect(voice.savedFor("c1")).toBeUndefined();
});

test("a transcript arriving after background flush reaches storage before audio deletion", async () => {
  const { app, voice, bridge, daemon } = await ready();
  let reply!: () => void;
  daemon.on("transcribe_audio", (cmd, d) => {
    reply = () => d.reply(cmd, { type: "transcription_result", text: "from voice" } as Event);
  });
  app.drafts.set("c1", "prefix");
  await voice.start("c1");
  const done = voice.finish("c1");
  await until(() => !!reply);
  bridge.emit({ type: "app.state", state: "background" });
  await until(() => app.appState.peek() === "background" && !app.persist.hasPendingDrafts);
  let atDelete: string | undefined;
  bridge.handlers["audio.delete"] = () => {
    atDelete = JSON.parse(bridge.storage.get("drafts/c1")!).text;
  };
  reply();
  await done;
  expect(atDelete).toBe("prefix from voice");
  expect(bridge.recordings.size).toBe(0);
});

test("draft write failure keeps the recording retryable without duplicating text", async () => {
  const { app, voice, bridge, daemon } = await ready();
  daemon.on("transcribe_audio", (cmd, d) => d.reply(cmd, { type: "transcription_result", text: "hello" } as Event));
  app.drafts.set("c1", "prefix");
  await app.persist.flush();
  await voice.start("c1");
  const id = bridge.recordingId!;
  bridge.handlers["storage.set"] = bridge.handlers["storage.setMany"] = ({ key, entries }) => {
    if (key === "drafts/c1" || entries?.["drafts/c1"]) throw new Error("locked");
  };
  await voice.finish("c1");
  expect(voice.savedFor("c1")?.segments.map(s => s.recordingId)).toEqual([id]);
  expect(bridge.recordings.has(id)).toBe(true);
  expect(voice.errorFor("c1").peek()).toBeTruthy();
  expect(app.drafts.get("c1")).toBe("prefix");
  delete bridge.handlers["storage.set"];
  delete bridge.handlers["storage.setMany"];
  await voice.finish("c1");
  expect(app.drafts.get("c1")).toBe("prefix hello");
  expect(JSON.parse(bridge.storage.get("drafts/c1")!).text).toBe("prefix hello");
  expect(bridge.recordings.size).toBe(0);
});

test("an unreadable draft retains both the saved recording and on-disk text", async () => {
  const { app, voice, bridge, daemon } = await ready();
  bridge.storage.set("drafts/c1", JSON.stringify({ text: "older", updatedAt: 0 }));
  bridge.handlers["storage.list"] = ({ prefix }) => {
    if (prefix === "drafts/") throw new Error("locked");
  };
  await app.drafts.load();
  expect(app.drafts.loadState.peek()).toBe("failed");
  daemon.on("transcribe_audio", (cmd, d) => d.reply(cmd, { type: "transcription_result", text: "hello" } as Event));
  await voice.start("c1");
  await voice.finish("c1");
  expect(bridge.recordings.size).toBe(1);
  expect(JSON.parse(bridge.storage.get("drafts/c1")!).text).toBe("older");
  delete bridge.handlers["storage.list"];
  await app.drafts.load();
  await voice.finish("c1");
  expect(app.drafts.get("c1")).toBe("older hello");
});

test("cancel while the draft is being saved preserves the audio and prior text", async () => {
  const { app, voice, bridge, daemon } = await ready();
  daemon.on("transcribe_audio", (cmd, d) => d.reply(cmd, { type: "transcription_result", text: "hello" } as Event));
  app.drafts.set("c1", "prior");
  await app.persist.flush();
  await voice.start("c1");
  let release: (() => void) | undefined;
  bridge.handlers["storage.set"] = ({ key }) => {
    if (key === "drafts/c1") return new Promise<void>(resolve => { release = resolve; });
  };
  const done = voice.finish("c1");
  await until(() => !!release || !bridge.recordings.size);
  await voice.cancel("c1");
  delete bridge.handlers["storage.set"];
  release?.();
  await done;
  // The foreground flush can already be over by the time storage replies.
  expect(app.drafts.get("c1")).toBe("prior");
  expect(JSON.parse(bridge.storage.get("drafts/c1")!).text).toBe("prior");
  expect(bridge.recordings.size).toBe(1);
});

test("a repeated Retry callback cannot restart a subsequent failed image request", async () => {
  const { app, daemon } = await ready();
  daemon.on("get_image", (cmd, d) => d.reply(cmd, { type: "error", message: "unsupported image" }));
  const preview = app.images.preview("image", "c1", 2048, 2048);
  const stop = preview.subscribe(() => {});
  try {
    await until(() => preview.peek().status === "error");
    const first = preview.peek();
    if (first.status !== "error") throw new Error("expected image failure");
    first.retry();
    await until(() => preview.peek().status === "error");
    const second = preview.peek();
    first.retry();
    expect(preview.peek()).toBe(second);
  } finally { stop(); }
});

test("offline image requests discarded on a memory warning stay discarded upon reconnect", async () => {
  const { app, daemon, bridge } = await ready();
  app.client.stop();
  daemon.on("get_image", (cmd, d) => {
    if (cmd.type === "get_image") d.reply(cmd, {
      type: "image_data", reqId: cmd.reqId, imageId: cmd.imageId, format: "png", width: 1, height: 1, base64: "AQID",
    });
  });
  for (const id of ["old1", "old2", "old3"]) app.images.preview(id, "c1", 256, 256);
  bridge.emit({ type: "memory.warning" });
  await until(() => bridge.calls.some(c => c.method === "shell.log" && (c.params as { message: string }).message === "memory warning"));
  const visible = app.images.preview("visible", "c2", 256, 256);
  const stop = visible.subscribe(() => {});
  try {
    app.client.start();
    await until(() => visible.peek().status === "ready");
    expect(daemon.received.flatMap(cmd => cmd.type === "get_image" ? [cmd.imageId] : [])).toEqual(["visible"]);
  } finally { stop(); }
});

test("cancelled offline transcription does not read voice files when service returns", async () => {
  const { app, bridge, voice } = await ready();
  await voice.start("c1");
  app.client.stop();
  const done = voice.finish("c1");
  await until(() => voice.phaseFor("c1") === "transcribing");
  await voice.cancel("c1");
  voice.discard("c1");
  app.client.start();
  await done;
  expect(bridge.calls.filter(c => c.method === "audio.read")).toHaveLength(0);
});

test("a picker answering after the background flush promptly saves the selected photo", async () => {
  const { app, bridge } = await ready();
  let select!: () => void;
  bridge.handlers["media.pickPhotos"] = () => new Promise(resolve => { select = () => resolve({ files: [image] }); });
  const picking = app.attachments.import("c1", "photos");
  bridge.emit({ type: "app.state", state: "background" });
  await until(() => app.appState.peek() === "background" && !app.persist.hasPendingDrafts);
  select();
  expect(await picking).toBe(1);
  expect(bridge.storage.has("attachments/c1")).toBe(true);
});

for (const step of ["stop", "read", "retry", "handoff", "reply", "save"] as const) {
  test(`a changed daemon during voice ${step} keeps the recording for explicit Retry`, async () => {
    const { app, voice, bridge, daemon } = await ready();
    app.drafts.set("c1", "before");
    await voice.start("c1");
    await app.flush();
    const gate = Promise.withResolvers<void>();
    let held = false;
    const block = () => {
      if (!held) { held = true; return gate.promise; }
    };
    if (step === "stop") bridge.handlers["audio.stop"] = block;
    if (step === "retry") await voice.suspend();
    if (step === "read" || step === "retry") bridge.handlers["audio.read"] = block;
    if (step === "save") bridge.handlers["storage.set"] = ({ key }) => key === "drafts/c1" ? block() : undefined;
    if (step === "handoff") {
      bridge.handlers["channel.write"] = block;
      app.client.send({ type: "list_tasks" });
      await until(() => held);
    }
    daemon.on("transcribe_audio", async (cmd, d) => {
      if (step === "reply") await block();
      d.reply(cmd, { type: "transcription_result", text: "words" });
    });
    const done = voice.finish("c1");
    try {
      await until(() => held && (step !== "handoff" || bridge.calls.some(c => c.method === "audio.read")));
      if (step === "stop" || step === "read" || step === "retry") bridge.dropSSH();
      // The shell can also report its new target before channel.closed.
      bridge.setSSH({ state: "connected", hostKeyFingerprint: "SHA256:other" });
      await until(() => app.client.status.peek() === "ready");
    } finally {
      gate.resolve();
    }
    await done;
    const sent = step === "reply" || step === "save" ? 1 : 0;
    const uploads = () => daemon.types().filter(t => t === "transcribe_audio").length;
    expect(uploads()).toBe(sent);
    expect(voice.savedFor("c1")?.segments).toHaveLength(1);
    expect(bridge.recordings.size).toBe(1);
    expect(app.drafts.get("c1")).toBe("before");
    expect(voice.errorFor("c1").peek()).toBeTruthy();
    await app.flush();
    expect(JSON.parse(bridge.storage.get("drafts/c1")!).text).toBe("before");
    bridge.dropSSH();
    bridge.setSSH({ state: "connected", hostKeyFingerprint: "SHA256:fake" });
    await until(() => app.client.status.peek() === "ready");
    expect(uploads()).toBe(sent);
    await voice.finish("c1");
    expect(uploads()).toBe(sent + 1);
    expect(app.drafts.get("c1")).toBe("before words");
    expect(bridge.recordings.size).toBe(0);
  });
}

test("a replacement recording outlives the first recording’s late transcript and delayed draft save", async () => {
  const { app, voice, bridge, daemon } = await ready();
  const gate = Promise.withResolvers<void>();
  let held = false;
  bridge.handlers["storage.set"] = ({ key }) => {
    if (key === "drafts/c1" && !held) { held = true; return gate.promise; }
  };
  daemon.on("transcribe_audio", (cmd, d) => d.reply(cmd, { type: "transcription_result", text: "stale" }));
  await voice.start("c1");
  const done = voice.finish("c1");
  await until(() => held);
  const first = daemon.received.find(c => c.type === "transcribe_audio")!;
  await voice.cancel("c1");
  voice.discard("c1");
  await voice.start("c1");
  await voice.suspend();
  const newer = voice.savedFor("c1")!.segments[0]!.recordingId;
  daemon.reply(first, { type: "transcription_result", text: "stale again" });
  gate.resolve();
  await done;
  await app.flush();
  expect(voice.savedFor("c1")?.segments[0]?.recordingId).toBe(newer);
  expect([...bridge.recordings.keys()]).toEqual([newer]);
  expect(JSON.parse(bridge.storage.get("voice/c1")!).segments[0].recordingId).toBe(newer);
  expect(app.drafts.get("c1")).toBe("");
});

test("the same daemon can reconnect during audio.read without another tap", async () => {
  const { app, voice, bridge, daemon } = await ready();
  daemon.on("transcribe_audio", (cmd, d) => d.reply(cmd, { type: "transcription_result", text: "heard" }));
  await voice.start("c1");
  bridge.handlers["audio.read"] = () => {
    bridge.dropSSH();
    bridge.setSSH({ state: "connected" });
  };
  await voice.finish("c1");
  expect(daemon.types().filter(t => t === "transcribe_audio")).toHaveLength(1);
  expect(app.drafts.get("c1")).toBe("heard");
  expect(bridge.recordings.size).toBe(0);
});

test("a link drop during audio.read cannot upload discarded audio on reconnect", async () => {
  const { app, bridge, daemon, voice } = await ready();
  daemon.on("transcribe_audio", (cmd, d) => d.reply(cmd, { type: "transcription_result", text: "stale" } as Event));
  await voice.start("c1");
  bridge.handlers["audio.read"] = () => { app.client.stop(); };
  const done = voice.finish("c1");
  await until(() => app.client.status.peek() === "offline");
  await voice.cancel("c1");
  voice.discard("c1");
  app.client.start();
  await done;
  await until(() => app.client.status.peek() === "ready");
  await app.client.probe();
  expect(daemon.types()).not.toContain("transcribe_audio");
  expect(app.drafts.get("c1")).toBe("");
});

for (const action of ["discard", "retry", "wait", "expire"]) {
  test(`voice behind a blocked write: ${action}`, async () => {
    const { app, voice, daemon, bridge } = await ready();
    daemon.on("transcribe_audio", (cmd, d) => d.reply(cmd, { type: "transcription_result", text: "once" } as Event));
    await voice.start("c1");
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    bridge.handlers["channel.write"] = () => blocked;
    app.client.send({ type: "list_tasks" });
    const done = voice.finish("c1");
    await until(() => bridge.calls.some(c => c.method === "audio.read"));
    if (action === "expire") {
      // The phone wakes up past the deadline before the timeout callback runs.
      const now = Date.now;
      try {
        Date.now = () => now() + 120_000;
        release();
        await done;
      } finally {
        Date.now = now;
      }
      expect(voice.errorFor("c1").peek()).toBe("Voice transcription took too long. Try again.");
      expect(voice.savedFor("c1")?.segments).toHaveLength(1);
      expect(bridge.recordings.size).toBe(1);
    }
    if (action === "discard" || action === "retry") await voice.cancel("c1");
    if (action === "discard") voice.discard("c1");
    const again = (action === "retry" || action === "expire") && voice.finish("c1");
    release();
    await Promise.all([done, again]);
    await app.client.probe();
    expect(daemon.types().filter(t => t === "transcribe_audio")).toHaveLength(action === "discard" ? 0 : 1);
    expect(app.drafts.get("c1")).toBe(action === "discard" ? "" : "once");
    expect(bridge.recordings.size).toBe(0);
  });
}

test("double finish then immediately sending a photo preserves both on refusal", async () => {
  const { app, voice, daemon, bridge } = await ready();
  bridge.mediaFiles["media.pickPhotos"] = [image];
  await app.attachments.import("c1", "photos");
  daemon.on("transcribe_audio", (cmd, d) => d.reply(cmd, { type: "transcription_result", text: "describe this" } as Event));
  daemon.on("send_message", (cmd, d) => d.reply(cmd, { type: "error", message: "refused", convId: "c1" }));
  await voice.start("c1");
  await Promise.all([voice.finish("c1"), voice.finish("c1")]);
  expect(await app.submit(app.drafts.get("c1"))).toBe(false);
  expect(daemon.types().filter(type => type === "transcribe_audio")).toHaveLength(1);
  expect(daemon.types().filter(type => type === "send_message")).toHaveLength(1);
  expect(app.drafts.get("c1")).toBe("describe this");
  expect(app.attachments.get("c1")).toHaveLength(1);
  expect(bridge.recordings.size).toBe(0);
});

for (const phase of ["recording", "paused", "saved", "transcribing", "starting"] as const) {
  test(`a ${phase} voice follow-up survives failed chat creation`, async () => {
    const { app, voice, bridge, daemon } = await ready();
    app.openConversation(null, { folderId: "f" });
    const draft = app.currentDraftId();
    const send = app.submit("first");
    await until(() => daemon.types().includes("new_conversation"));
    const provisional = app.currentDraftId();
    const release = phase === "starting" ? delayStart(bridge) : null;
    const starting = voice.start(provisional);
    await until(() => !!bridge.recordingId);
    if (!release) await starting;
    const id = bridge.recordingId!;
    expect(id).toBeTruthy();
    if (phase === "paused") await voice.pause();
    if (phase === "saved") await voice.suspend();
    const transcription = phase === "transcribing" ? voice.finish(provisional) : undefined;
    if (transcription) await until(() => daemon.types().includes("transcribe_audio"));
    daemon.reply(daemon.received.find(c => c.type === "new_conversation")!, { type: "error", message: "refused" });
    expect(await send).toBe(false);
    release?.();
    await starting;
    if (transcription) {
      daemon.reply(daemon.received.find(c => c.type === "transcribe_audio")!, { type: "transcription_result", text: "follow-up" } as Event);
      await transcription;
    }
    await until(() => !voice.busy);
    expect(app.currentDraftId()).toBe(draft);
    expect(voice.savedFor(provisional)).toBeUndefined();
    expect(app.drafts.get(provisional)).toBe("");
    expect(voice.savedFor(draft)?.segments.map(s => s.recordingId)).toEqual([id]);
    daemon.on("transcribe_audio", (cmd, d) => d.reply(cmd, { type: "transcription_result", text: "follow-up" } as Event));
    await voice.finish(draft);
    expect(bridge.storage.has(`voice/${provisional}`)).toBe(false);
    expect(app.drafts.get(draft)).toBe("first follow-up");
    expect(bridge.recordings.size).toBe(0);
  });
}

test("a recovered clip and an older saved draft recording stay separate after reload", async () => {
  const { app, voice, bridge, daemon } = await ready();
  app.openConversation(null);
  const draft = app.currentDraftId();
  await voice.start(draft);
  const first = bridge.recordingId;
  await voice.suspend();
  const send = app.submit("typed");
  await until(() => daemon.types().includes("new_conversation"));
  const provisional = app.currentDraftId();
  await voice.start(provisional);
  const second = bridge.recordingId;
  await voice.suspend();
  daemon.reply(daemon.received.find(c => c.type === "new_conversation")!, { type: "error", message: "refused" });
  expect(await send).toBe(false);
  const restored = new App(bridge);
  try {
    await restored.voice.load();
    expect(restored.voice.savedFor(draft)?.segments.map(s => s.recordingId)).toEqual([first!]);
    restored.voice.discard(draft);
    expect(restored.voice.savedFor(draft)?.segments.map(s => s.recordingId)).toEqual([second!]);
    expect(restored.voice.savedFor(provisional)).toBeUndefined();
    restored.voice.discard(draft);
    expect(bridge.recordings.size).toBe(0);
  } finally {
    restored.dispose();
  }
});

test("recovery is durable while the provisional microphone is still stopping", async () => {
  const { app, voice, bridge, daemon } = await ready();
  app.openConversation(null);
  const draft = app.currentDraftId();
  const send = app.submit("typed");
  await until(() => daemon.types().includes("new_conversation"));
  const provisional = app.currentDraftId();
  await voice.start(provisional);
  const id = bridge.recordingId;
  let release!: () => void;
  bridge.handlers["audio.stop"] = () => {
    const recording = bridge.stopFakeRecording();
    return new Promise(resolve => { release = () => resolve(recording); });
  };
  daemon.reply(daemon.received.find(c => c.type === "new_conversation")!, { type: "error", message: "refused" });
  expect(await send).toBe(false);
  const restored = new App(bridge);
  try {
    await restored.voice.load();
    expect(restored.voice.savedFor(draft)?.segments.map(s => s.recordingId)).toEqual([id!]);
  } finally {
    release();
    restored.dispose();
  }
});

for (const action of ["apply", "rollback"] as const) {
  test(`manual ${action} protects a saved recording whose index failed to write`, async () => {
    const { app, bridge, voice } = await ready();
    const reloaded = () => bridge.calls.some(c => c.method === "updates." + action);
    bridge.handlers["storage.set"] = bridge.handlers["storage.setMany"] = ({ key, entries }) => {
      if (key === "voice/c1" || entries?.["voice/c1"]) throw new Error("locked");
    };
    await voice.start("c1");
    const id = bridge.recordingId!;
    await voice.suspend();
    expect(voice.savedFor("c1")?.segments[0]?.recordingId).toBe(id);
    await app.updates[action]();
    expect(reloaded()).toBe(false);
    expect(bridge.storage.has("voice/c1")).toBe(false);
    delete bridge.handlers["storage.set"];
    delete bridge.handlers["storage.setMany"];
    await app.updates[action]();
    expect(reloaded()).toBe(true);
    expect(JSON.parse(bridge.storage.get("voice/c1")!).segments).toMatchObject([{ recordingId: id }]);
  });

  test(`manual ${action} cannot strand a recording before audio.start replies`, async () => {
    const { app, bridge, voice } = await ready();
    let release!: () => void;
    bridge.handlers["audio.start"] = () => new Promise<void>(resolve => { release = resolve; });
    const starting = voice.start("c1");
    await until(() => !!release);
    await app.updates[action]();
    release();
    await starting;
    expect(bridge.calls.some(c => c.method === "updates." + action)).toBe(false);
    expect(app.updates.error.peek()).toContain("recording");
    await voice.suspend();
    await app.updates[action]();
    expect(bridge.calls.some(c => c.method === "updates." + action)).toBe(true);
    expect(bridge.storage.has("voice/c1")).toBe(true);
  });

  test(`manual ${action} cannot drop a pending voice transcription`, async () => {
    const { app, bridge, daemon, voice } = await ready();
    await voice.start("c1");
    const done = voice.finish("c1");
    await until(() => daemon.types().includes("transcribe_audio"));
    await app.updates[action]();
    const early = bridge.calls.some(c => c.method === "updates." + action);
    daemon.reply(daemon.received.find(c => c.type === "transcribe_audio")!, { type: "transcription_result", text: "kept" });
    await done;
    expect(early).toBe(false);
    await app.updates[action]();
    expect(bridge.calls.some(c => c.method === "updates." + action)).toBe(true);
    expect(JSON.parse(bridge.storage.get("drafts/c1")!).text).toBe("kept");
  });
}

test("a pending removal cannot erase the next saved recording in the same draft", async () => {
  const { app, bridge, voice } = await ready();
  await voice.start("c1");
  await voice.suspend();
  await app.persist.flush();
  let release!: () => void;
  bridge.handlers["storage.remove"] = ({ key }) => {
    if (key === "voice/c1") return new Promise<void>(resolve => { release = resolve; });
  };
  voice.discard("c1");
  await until(() => !!release);
  await voice.start("c1");
  const id = bridge.recordingId!;
  await voice.suspend();
  delete bridge.handlers["storage.remove"];
  release();
  await app.persist.flush();
  expect(voice.savedFor("c1")?.segments[0]?.recordingId).toBe(id);
  expect(bridge.storage.has("voice/c1")).toBe(true);
  expect(JSON.parse(bridge.storage.get("voice/c1")!).segments).toMatchObject([{ recordingId: id }]);
});

for (const second of ["saved", "cancelled", "imported"] as const) {
  test(`a chat found after losing its creation reply can have a separate ${second} recording`, async () => {
    const { app, voice, bridge, daemon } = await ready();
    app.openConversation(null);
    const draft = app.currentDraftId();
    const send = app.submit("open");
    await until(() => daemon.types().includes("new_conversation"));
    const id = app.currentDraftId();
    await voice.start(id);
    const first = bridge.recordingId!;
    await voice.suspend();
    bridge.dropSSH();
    expect(await send).toBe(false);
    expect(voice.savedFor(draft)?.segments[0]?.recordingId).toBe(first);
    // Creation actually succeeded. Its sidebar row arrives on the next connection.
    daemon.on("ping", (c, d) => {
      d.reply(c, { type: "pong" });
      d.push({ type: "conversations_list", conversations: [summary(id)], folders: [] });
    });
    bridge.setSSH({ state: "connected" });
    await until(() => app.client.status.peek() === "ready" && app.sidebar.conversations.peek().has(id));
    app.openConversation(id);
    let other: string;
    if (second === "imported") {
      await bridge.call("audio.start");
      const imported = bridge.stopFakeRecording();
      other = imported.recordingId;
      expect(voice.adopt(id, imported)).toBe(true);
    } else {
      await voice.start(id);
      other = bridge.recordingId!;
      expect(other).toBeTruthy();
      if (second === "cancelled") await voice.cancel(id);
      else await voice.suspend();
    }
    await app.persist.flush();
    expect(voice.savedFor(draft)?.segments[0]?.recordingId).toBe(first);
    const restored = new App(bridge);
    try {
      await restored.voice.load();
      expect(restored.voice.savedFor(draft)?.segments[0]?.recordingId).toBe(first);
      restored.voice.discard(draft);
      expect(restored.voice.savedFor(id)?.segments[0]?.recordingId).toBe(second === "cancelled" ? undefined : other);
      restored.voice.discard(id);
      expect(bridge.recordings.size).toBe(0);
    } finally {
      restored.dispose();
    }
  });
}

for (const end of ["cancel", "interrupt"] as const) {
  test(`a delayed stop after ${end} cannot leave the next mic running when leaving its chat`, async () => {
    const { voice, app, bridge } = await ready();
    await voice.start("c1");
    const first = bridge.recordingId!;
    let release!: () => void;
    bridge.handlers["audio.stop"] = () => {
      const rec = bridge.stopFakeRecording();
      return new Promise(resolve => { release = () => resolve(rec); });
    };
    const pending = voice.suspend();
    if (end === "cancel") await voice.cancel("c1");
    else await voice.onInterrupted({ recordingId: first });
    delete bridge.handlers["audio.stop"];
    app.openConversation("c2");
    await voice.start("c2");
    const second = bridge.recordingId!;
    expect(second).toBeTruthy();
    app.openConversation("c1");
    release();
    await pending;
    expect(bridge.recordingId).toBeNull();
    await until(() => !voice.busy);
    expect(voice.savedFor("c2")?.segments.map(s => s.recordingId)).toEqual([second]);
    expect(voice.savedFor("c1")?.segments.map(s => s.recordingId)).toEqual(end === "cancel" ? undefined : [first]);
    expect(bridge.calls.filter(c => c.method === "audio.stop")).toHaveLength(2);
  });
}

for (const action of ["save", "cancel", "fail"] as const) {
  test(`pulling a queue entry into a saving transcript respects ${action} without a duplicate`, async () => {
    const { app, voice, bridge, daemon } = await ready();
    daemon.on("transcribe_audio", (cmd, d) => d.reply(cmd, { type: "transcription_result", text: "spoken" }));
    daemon.on("unqueue_message", (cmd, d) => d.reply(cmd, { type: "ack" }));
    const q = { id: "q", text: "queued", convId: "c1", timing: "message-end" as const, source: "daemon" as const, createdAt: 1 };
    app.handleEvent({ type: "queue_updated", messages: [q] });
    if (action === "cancel") app.drafts.set("c1", "prefix");
    await voice.start("c1");
    let release: (() => void) | undefined;
    bridge.handlers["storage.set"] = ({ key }) => {
      if (key === "drafts/c1") return new Promise<void>(resolve => { release = resolve; });
    };
    const saving = voice.finish("c1");
    await until(() => !!release);
    expect(await app.queueOps.pullBack(q)).toBe(true);
    if (action === "cancel") await voice.cancel("c1");
    delete bridge.handlers["storage.set"];
    if (action === "fail") {
      // The pullback also tries an immediate combined caption/photo flush.
      bridge.handlers["storage.set"] = bridge.handlers["storage.setMany"] = ({ key, entries }) => {
        if (key === "drafts/c1" || entries?.["drafts/c1"]) throw new Error("full");
      };
    }
    release!();
    await saving;
    delete bridge.handlers["storage.set"];
    delete bridge.handlers["storage.setMany"];
    const prefix = action === "cancel" ? "queued\nprefix" : "queued";
    if (action !== "save") {
      expect(voice.savedFor("c1")).toBeDefined();
      expect(app.drafts.get("c1")).toBe(prefix);
      await voice.finish("c1");
    }
    const final = action === "save" ? "queued\nspoken" : prefix + " spoken";
    expect(app.drafts.get("c1")).toBe(final);
    expect(voice.savedFor("c1")).toBeUndefined();
    expect(voice.errorFor("c1").peek()).toBeNull();
    expect(JSON.parse(bridge.storage.get("drafts/c1")!).text).toBe(final);
  });
}

test("rewind refuses an edit that would erase the tail of the draft before daemon handoff", async () => {
  const { app, daemon } = await ready();
  const store = app.transcripts.peek("c1")!;
  app.handleEvent({ type: "history_updated", convId: "c1", entries: [{
    type: "user", text: "prompt", unwindFingerprint: "one", metadata: { startedAt: 10, endedAt: 10, model: "m", tokens: 0 },
  }], historyTotalEntries: 1 } as Event);
  const row = store.current.messages[0];
  if (row?.kind !== "user") throw new Error("missing prompt");
  daemon.on("unwind_conversation", (cmd, d) => d.reply(cmd, { type: "error", message: "unexpected unwind" }));
  app.drafts.set("c1", "a".repeat(MAX_DRAFT_CHARS - 4) + "tail");
  const error = await app.turns.rewind("c1", row, "edit").catch((e: Error) => e.message);
  expect(daemon.types()).not.toContain("unwind_conversation");
  expect(error).toContain("shorten");
  expect(app.drafts.get("c1").endsWith("tail")).toBe(true);
  app.drafts.clear("c1");
});

test("a queue pullback waiting behind an upload checks for enough room in the draft before removing anything", async () => {
  const { app, bridge, daemon } = await ready();
  const q = { id: "q", text: "queued", convId: "c1", timing: "message-end" as const, source: "daemon" as const, createdAt: 1 };
  app.handleEvent({ type: "queue_updated", messages: [q] });
  daemon.on("unqueue_message", (cmd, d) => d.reply(cmd, { type: "ack" }));
  let release!: () => void;
  bridge.handlers["channel.write"] = p => {
    if (p.data.includes("list_tasks")) return new Promise<void>(resolve => { release = resolve; });
  };
  app.client.send({ type: "list_tasks" });
  await until(() => !!release);
  const pulling = app.queueOps.pullBack(q);
  app.drafts.set("c1", "a".repeat(MAX_DRAFT_CHARS - 4) + "tail");
  release();
  const ok = await pulling;
  expect(daemon.types()).not.toContain("unqueue_message");
  expect(ok).toBe(false);
  expect(app.queueOps.entry("q")).toBeDefined();
  expect(app.drafts.get("c1").endsWith("tail")).toBe(true);
  app.drafts.set("c1", "shorter");
  expect(await app.queueOps.pullBack(q)).toBe(true);
  expect(app.drafts.get("c1")).toBe("queued\nshorter");
});

for (const action of ["pullback", "refusal"] as const) {
  test(`a late ${action} preserves both texts if newer typing filled the draft after handoff`, async () => {
    const { app, bridge, daemon } = await ready();
    const q = { id: "q", text: "earlier", convId: "c1", timing: "message-end" as const, source: "daemon" as const, createdAt: 1 };
    app.handleEvent({ type: "queue_updated", messages: [q] });
    const pull = action === "pullback";
    const command = pull ? "unqueue_message" : "send_message";
    const pending = pull ? app.queueOps.pullBack(q) : app.sendMessage("c1", q.text, undefined, { fromChat: false });
    await until(() => daemon.types().includes(command));
    const newer = "x".repeat(MAX_DRAFT_CHARS - 4) + "tail";
    app.drafts.set("c1", newer);
    daemon.reply(daemon.received.find(c => c.type === command)!, pull ? { type: "ack" } : { type: "error", message: "declined" });
    expect(await pending).toBe(pull);
    const recovered = app.drafts.get("c1");
    expect(recovered.length).toBe(newer.length + q.text.length + 1);
    expect(recovered.startsWith("earlier\n")).toBe(true);
    expect(recovered.endsWith("tail")).toBe(true);
    app.drafts.set("c1", "insertion" + recovered);
    expect(app.drafts.get("c1") === recovered).toBe(true);
    app.drafts.set("c1", recovered.slice(1));
    expect(app.drafts.get("c1").length).toBe(recovered.length - 1);
    expect(app.drafts.get("c1").endsWith("tail")).toBe(true);
    if (pull) {
      await app.flush();
      const cold = new FakeBridge();
      cold.storage.set("drafts/c1", bridge.storage.get("drafts/c1")!);
      await cold.start();
      const next = new App(cold);
      try {
        await next.loadDraftStorage();
        expect(next.drafts.get("c1") === recovered.slice(1)).toBe(true);
        next.deliver = async () => { throw new Error("oversized draft reached delivery"); };
        expect(await next.submit(next.drafts.get("c1"))).toBe(false);
      } finally { next.dispose(); }
    }
    app.drafts.set("c1", "short");
    app.drafts.set("c1", "short enough to edit");
    expect(app.drafts.get("c1")).toBe("short enough to edit");
  });
}

test("a paste over the draft cap is refused as a whole, even when inserted before existing text", async () => {
  const { app } = await ready();
  app.drafts.set("c1", "tail");
  app.drafts.set("c1", "x".repeat(MAX_DRAFT_CHARS) + "tail");
  expect(app.drafts.get("c1").length).toBe(4);
  expect(app.drafts.get("c1")).toBe("tail");
});

test("a transcript too large for the remaining draft space keeps the recording and never inserts a fragment", async () => {
  const { app, voice, bridge, daemon } = await ready();
  const before = "a".repeat(MAX_DRAFT_CHARS - 3);
  app.drafts.set("c1", before);
  daemon.on("transcribe_audio", (cmd, d) => d.reply(cmd, { type: "transcription_result", text: "spoken" }));
  await voice.start("c1");
  const id = bridge.recordingId!;
  await voice.finish("c1");
  expect(bridge.recordings.has(id)).toBe(true);
  expect(voice.savedFor("c1")?.segments.map(s => s.recordingId)).toEqual([id]);
  expect(voice.errorFor("c1").peek()).toContain("shorten");
  expect(app.drafts.get("c1").length).toBe(before.length);
  app.drafts.set("c1", "short");
  await voice.finish("c1");
  expect(app.drafts.get("c1")).toBe("short spoken");
  expect(bridge.recordings.has(id)).toBe(false);
});

for (const action of ["cancel", "save failed", "saved"] as const) {
  test(`pullback owns an identical caption even if a dictation is still saving (${action})`, async () => {
    const { app, voice, daemon, bridge } = await ready();
    app.drafts.set("c1", "same");
    const q = { id: "q", text: "same words", convId: "c1", timing: "message-end" as const, source: "daemon" as const, createdAt: 1 };
    app.handleEvent({ type: "queue_updated", messages: [q] });
    daemon.on("unqueue_message", (cmd, d) => d.reply(cmd, { type: "ack", removedQueueId: q.id }));
    daemon.on("transcribe_audio", (cmd, d) => d.reply(cmd, { type: "transcription_result", text: "words" }));
    await app.flush();
    await voice.start("c1");
    let release!: () => void;
    bridge.handlers["storage.set"] = ({ key }) => {
      if (key === "drafts/c1") return new Promise<void>((ok, no) => {
        release = () => action === "save failed" ? no(Error("full")) : ok();
      });
    };
    const saving = voice.finish("c1");
    await until(() => !!release);
    expect(await app.queueOps.pullBack(q)).toBe(true);
    expect(app.queueOps.entry(q.id)).toBeUndefined();
    if (action === "cancel") await voice.cancel("c1");
    if (action === "save failed") bridge.handlers["storage.setMany"] = () => { throw Error("full"); };
    delete bridge.handlers["storage.set"];
    release();
    await saving;
    delete bridge.handlers["storage.setMany"];
    await app.flush();
    expect(app.drafts.get("c1")).toBe(q.text);
    expect(JSON.parse(bridge.storage.get("drafts/c1")!).text).toBe(q.text);
    expect(!!voice.savedFor("c1")).toBe(action !== "saved");
    expect(daemon.types().filter(t => t === "transcribe_audio")).toHaveLength(1);
  });
}

test("cancelling dictation cannot remove an identical caption restored by a late refusal", async () => {
  const { app, voice, daemon, bridge } = await ready();
  const sending = app.sendMessage("c1", "same words", undefined, { fromChat: false });
  await until(() => daemon.types().includes("send_message"));
  daemon.on("transcribe_audio", (cmd, d) => d.reply(cmd, { type: "transcription_result", text: "same words" }));
  await voice.start("c1");
  let release!: () => void;
  bridge.handlers["storage.set"] = ({ key }) => {
    if (key === "drafts/c1") return new Promise<void>(done => { release = done; });
  };
  const saving = voice.finish("c1");
  await until(() => !!release);
  daemon.reply(daemon.received.find(c => c.type === "send_message")!, { type: "error", message: "refused" });
  expect(await sending).toBe(false);
  await voice.cancel("c1");
  delete bridge.handlers["storage.set"];
  release();
  await saving;
  await app.flush();
  expect(app.drafts.get("c1")).toBe("same words");
  expect(JSON.parse(bridge.storage.get("drafts/c1")!).text).toBe("same words");
  expect(voice.savedFor("c1")).toBeDefined();
});

for (const action of ["discard", "insert", "cancel"] as const) {
  test(`a refused manifest deletion cannot revive a clip whose audio was already cleared (${action})`, async () => {
    const { app, daemon, voice, bridge } = await ready();
    daemon.on("transcribe_audio", (cmd, d) => d.reply(cmd, { type: "transcription_result", text: "voice" }));
    await voice.start("c1");
    if (action !== "cancel") await voice.suspend();
    await app.flush();
    expect(bridge.storage.has("voice/c1")).toBe(true);
    bridge.handlers["storage.remove"] = ({ key }) => {
      if (key !== "voice/c1") return;
      // Storage.remove can also report success when removal failed.
      if (action === "insert") return null;
      throw Error("locked");
    };
    if (action === "insert") await voice.finish("c1");
    else if (action === "cancel") await voice.cancel("c1");
    else voice.discard("c1");
    await app.flush();
    expect(bridge.recordings.size).toBe(0);
    expect(voice.savedFor("c1")).toBeUndefined();
    const coldBridge = new FakeBridge();
    for (const [key, value] of bridge.storage) coldBridge.storage.set(key, value);
    await coldBridge.start();
    const cold = new App(coldBridge);
    try {
      await cold.loadDraftStorage();
      await cold.voice.load();
      expect(cold.drafts.get("c1")).toBe(action === "insert" ? "voice" : "");
      expect(cold.voice.savedFor("c1")).toBeUndefined();
    } finally {
      cold.dispose();
    }
  });
}

test("a late empty recording manifest cannot delete the next clip", async () => {
  const { app, bridge, voice } = await ready();
  await voice.start("c1");
  await voice.suspend();
  await app.flush();
  let release!: () => void;
  bridge.handlers["storage.set"] = ({ key, value }) => {
    if (key === "voice/c1" && !JSON.parse(value).segments.length) return new Promise<void>(done => { release = done; });
  };
  voice.discard("c1");
  await until(() => !!release);
  await voice.start("c1");
  const id = bridge.recordingId!;
  await voice.suspend();
  delete bridge.handlers["storage.set"];
  release();
  await app.flush();
  expect(JSON.parse(bridge.storage.get("voice/c1")!).segments).toMatchObject([{ recordingId: id }]);
  expect(bridge.recordings.has(id)).toBe(true);
});

test("a discarded recording can still be removed on a full device", async () => {
  const { app, bridge, voice } = await ready();
  await voice.start("c1");
  await voice.suspend();
  await app.flush();
  bridge.handlers["storage.set"] = bridge.handlers["storage.setMany"] = () => { throw Error("full"); };
  voice.discard("c1");
  await app.flush();
  expect(bridge.storage.has("voice/c1")).toBe(false);
  expect(bridge.recordings.size).toBe(0);
});
