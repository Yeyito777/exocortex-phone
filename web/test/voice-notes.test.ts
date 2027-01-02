/** Voice messages: sent in one step without touching the draft, kept until the daemon has them, shown from history. */
import { afterEach, expect, test } from "bun:test";
import { FakeBridge } from "../src/bridge/fake";
import type { Event } from "../src/daemon/types";
import { voiceMarker } from "../src/daemon/protocol/messages";
import { readVoiceWav } from "../src/daemon/protocol/voice-audio";
import { App } from "../src/state/app";
import type { VoiceItem } from "../src/state/attachments";
import { messageVoice, sameSentText, voiceItem, voiceWords } from "../src/state/voice-notes";
import { base64ToBytes } from "../src/util/wav";
import { FakeDaemon, summary } from "./fake-daemon";
import { until } from "./helpers";

let running: App | undefined;
afterEach(() => { running?.dispose(); running = undefined; });

const ID = "0b1c2d3e-4f50-4a61-8b72-9c83ad94be05";
/** A second of a 440 Hz tone, as the phone records it. */
function recording(id = ID): VoiceItem {
  const samples = Int16Array.from({ length: 16_000 }, (_, i) => Math.round(8_000 * Math.sin(i * 440 * 2 * Math.PI / 16_000)));
  return voiceItem(id, { samples, sampleRate: 16_000 });
}

async function phone(opts: { saved?: ReadonlyMap<string, string>; voice?: boolean; entries?: unknown[] } = {}) {
  const bridge = new FakeBridge();
  for (const [key, value] of opts.saved ?? []) bridge.storage.set(key, value);
  await bridge.start();
  const daemon = new FakeDaemon(bridge);
  daemon.on("ping", (cmd, d) => {
    d.reply(cmd, { type: "pong", directSendIds: true, ...(opts.voice === false ? {} : { voiceMessages: true }) } as Event);
    d.push({ type: "conversations_list", conversations: [summary("c1", { ownerChat: true })], folders: [] }, { type: "queue_updated", messages: [] });
  });
  daemon.on("load_conversation", (cmd, d) => d.reply(cmd, {
    type: "conversation_loaded", convId: "c1", provider: "anthropic", model: "m", effort: "low", fastMode: false, toolOutputsIncluded: false,
    entries: opts.entries ?? [], historyStartIndex: 0, historyTotalEntries: opts.entries?.length ?? 0, hasOlderHistory: false, contextTokens: 0,
  } as Event));
  const app = running = new App(bridge);
  await app.hydrate();
  app.start();
  await until(() => app.client.status.value === "ready" && app.sidebar.conversations.value.has("c1"));
  app.openConversation("c1");
  await until(() => !!app.transcripts.peek("c1")?.current.loaded);
  return { app, daemon, bridge };
}

const users = (app: App) => app.transcripts.peek("c1")!.current.messages.filter((m) => m.kind === "user");

test("a recording goes as its own message and leaves the draft alone", async () => {
  const { app, daemon } = await phone();
  app.drafts.set("c1", "half a thought");
  let kept = 0;
  const sending = app.sendVoice("c1", recording(), () => kept++);
  await until(() => daemon.types().includes("send_message"));
  const cmd = daemon.received.find((c) => c.type === "send_message") as { text: string; voiceClips?: { id: string; base64: string }[]; startedAt: number };
  expect(cmd.text).toBe(voiceMarker(ID));
  expect(cmd.voiceClips?.map((c) => c.id)).toEqual([ID]);
  const wire = base64ToBytes(cmd.voiceClips![0]!.base64);
  expect(wire.length).toBeLessThan(32_000 / 3);
  expect(readVoiceWav(wire)?.sampleRate).toBe(16_000);
  expect(users(app)).toHaveLength(1);
  expect(app.voiceNotes.note(ID).peek()).toMatchObject({ ms: 1000 });
  expect(kept).toBe(1);
  expect(app.drafts.get("c1")).toBe("half a thought");
  daemon.reply(cmd as never, { type: "ack" } as Event);
  expect(await sending).toBe(true);
  expect(app.drafts.get("c1")).toBe("half a thought");
  expect(daemon.types()).not.toContain("get_voice_clip");
});

test("offline, a recording waits and goes once, also after a relaunch", async () => {
  const first = await phone();
  first.bridge.dropSSH();
  await until(() => first.app.client.status.peek() !== "ready");
  let kept = 0;
  void first.app.sendVoice("c1", recording(), () => kept++);
  await until(() => kept === 1);
  expect(first.daemon.types()).not.toContain("send_message");
  await first.app.flush();
  const saved = new Map(first.bridge.storage);
  first.app.dispose();

  const { daemon } = await phone({ saved });
  await until(() => daemon.types().includes("send_message"));
  const sent = daemon.received.filter((c) => c.type === "send_message") as unknown as { text: string; voiceClips?: { id: string }[] }[];
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({ text: voiceMarker(ID), voiceClips: [{ id: ID }] });
});

test("history shows the words in the text and the player beside them, and settles the send", () => {
  const voice = [{ id: ID, ms: 1000, levels: "0a".repeat(20) }];
  expect(messageVoice("bring the blue folder", { voice })).toEqual([ID]);
  expect(messageVoice(voiceMarker(ID))).toEqual([ID]);
  expect(sameSentText(voiceMarker(ID), { text: "bring the blue folder", metadata: { voice } })).toBe(true);
  expect(sameSentText(voiceMarker(ID), { text: "bring the blue folder" })).toBe(false);
  expect(sameSentText("bring", { text: "bring", metadata: null })).toBe(true);
});

test("the words replace the marker everywhere once the daemon has them", async () => {
  const { app, daemon } = await phone();
  const id = "1b1c2d3e-4f50-4a61-8b72-9c83ad94be06";
  void app.sendVoice("c1", recording(id), () => {});
  await until(() => daemon.types().includes("send_message"));
  expect(voiceWords(voiceMarker(id), "Voice message")).toBe("Voice message");
  // Back in the composer before its words are known, it is the recording itself.
  expect(app.voiceNotes.toDraft(voiceMarker(id))).toMatchObject({ text: "", items: [{ id, kind: "voice", ms: 1000 }] });
  daemon.push({ type: "voice_transcript", id, text: "Bring the blue folder." } as Event);
  await until(() => voiceWords(voiceMarker(id)) === "Bring the blue folder.");
  expect(app.voiceNotes.toDraft(voiceMarker(id))).toEqual({ text: "Bring the blue folder.", items: [] });
});

test("an older daemon is never sent a recording", async () => {
  const { app } = await phone({ voice: false });
  expect(app.client.voiceMessages).toBe(false);
  expect(app.voice.modeFor("c1")).toBe("dictation");
});
