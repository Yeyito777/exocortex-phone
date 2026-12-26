import { afterEach, expect, test } from "bun:test";
import { FakeBridge } from "../src/bridge/fake";
import { ATTACH_ERRORS, fromMediaFile } from "../src/state/attachments";
import { onComposerPaste } from "../src/ui/media/ComposerMedia";
import type { Event } from "../src/daemon/types";
import { App } from "../src/state/app";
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
