import { afterEach, expect, test } from "bun:test";
import { FakeBridge } from "../src/bridge/fake";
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
    provider: "anthropic", model: "m", entries: [], historyStartIndex: 0, historyTotalEntries: 0, hasOlderHistory: false,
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
  expect(voice.savedFor("c1")?.segments.map(s => s.recordingId)).toEqual([id]);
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
