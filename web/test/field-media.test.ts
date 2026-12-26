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
