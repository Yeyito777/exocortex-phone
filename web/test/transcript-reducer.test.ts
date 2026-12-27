import { describe, expect, test } from "bun:test";
import type { Block, ConversationLoadedEvent, DisplayEntry, Event } from "../src/daemon/types";
import { emptyTranscript, subtractCommitted, type AssistantMsg, type TranscriptState } from "../src/state/transcript/model";
import { reduceTranscript, type TranscriptInput } from "../src/state/transcript/reducer";
import { loadFixture } from "./helpers";

const C = "conv-1";

function run(state: TranscriptState, inputs: TranscriptInput[]): TranscriptState {
  return inputs.reduce(reduceTranscript, state);
}

function loaded(entries: DisplayEntry[], extra: Partial<ConversationLoadedEvent> = {}): ConversationLoadedEvent {
  return {
    type: "conversation_loaded", convId: C, provider: "anthropic", model: "m", effort: "low", fastMode: false,
    entries, contextTokens: 10, toolOutputsIncluded: false, historyStartIndex: 0, historyTotalEntries: entries.filter((e) => e.type !== "system_instructions").length,
    hasOlderHistory: false, ...extra,
  };
}

const md = (startedAt: number, endedAt: number | null = startedAt + 1) => ({ startedAt, endedAt, model: "m", tokens: 1 });
const user = (t: number, text = `u${t}`): DisplayEntry => ({ type: "user", text, metadata: md(t, t) });
const ai = (t: number, blocks: Block[]): DisplayEntry => ({ type: "ai", blocks, metadata: md(t) });
const text = (s: string): Block => ({ type: "text", text: s });

describe("fixture replay: stream-basic (real daemon traffic)", () => {
  test("live stream assembles the same blocks as the canonical history, with stable keys", () => {
    const lines = loadFixture("stream-basic");
    const send = lines.find((l) => l.type === "__local_send") as { convId: string; text: string; startedAt: number };
    let s = emptyTranscript(send.convId);
    s = reduceTranscript(s, { type: "local_send", text: send.text, startedAt: send.startedAt, model: "claude-haiku-5-5" });
    const userKey = s.messages[0]!.key;
    const liveKey = s.pending!.key;
    let sawText = false;
    for (const l of lines) {
      if (l.type === "__local_send" || l.type === "conversation_loaded" || l.type === "history_updated") continue;
      s = reduceTranscript(s, l as Event);
      if (s.pending?.blocks.some((b) => b.type === "text" && b.text.length > 0)) sawText = true;
    }
    expect(sawText).toBe(true);
    expect(s.pending).toBeNull();
    const assistant = s.messages.find((m) => m.kind === "assistant") as AssistantMsg;
    // The tail lives in its own namespace; finished, it takes the key canonical history gives it.
    expect(liveKey.startsWith("live:")).toBe(true);
    const doneKey = assistant.key;
    expect(doneKey).toBe(`a:${assistant.metadata!.startedAt}`);
    const complete = lines.find((l) => l.type === "message_complete") as Extract<Event, { type: "message_complete" }>;
    expect(assistant.blocks).toEqual(complete.blocks);

    // Canonical refresh keeps the identity of both messages (no remount).
    const hu = lines.find((l) => l.type === "history_updated") as Event | undefined;
    const before = s.messages;
    if (hu) s = reduceTranscript(s, hu);
    const cl0 = lines.find((l) => l.type === "conversation_loaded") as Event;
    s = reduceTranscript(s, cl0);
    expect(s.messages.map((m) => m.key)).toEqual([userKey, doneKey]);
    expect(s.messages[0]).not.toHaveProperty("optimistic");
    // Structurally identical canonical messages are reused (no re-render).
    expect((s.messages[1] as AssistantMsg).blocks).toBe((before[1] as AssistantMsg).blocks);
    expect(s.messages[1]!.idx).toBe(1);
    const cl = lines.find((l) => l.type === "conversation_loaded") as Event;
    s = reduceTranscript(s, cl);
    expect(s.messages.map((m) => m.key)).toEqual(before.map((m) => m.key));
  });

  test("block_start keeps adjacent same-type blocks separate (thinking → text)", () => {
    const lines = loadFixture("stream-basic");
    const send = lines.find((l) => l.type === "__local_send") as { convId: string; text: string; startedAt: number };
    let s = reduceTranscript(emptyTranscript(send.convId), { type: "local_send", text: send.text, startedAt: send.startedAt });
    for (const l of lines) {
      if (l.type === "message_complete") break;
      if (l.type === "__local_send") continue;
      s = reduceTranscript(s, l as Event);
    }
    expect(s.pending!.blocks.map((b) => b.type)).toEqual(["thinking", "text"]);
  });
});

describe("fixture replay: stream-tool", () => {
  test("tool call + result stream into the live tail and complete", () => {
    const lines = loadFixture("stream-tool");
    const send = lines.find((l) => l.type === "__local_send") as { convId: string; text: string; startedAt: number };
    let s = reduceTranscript(emptyTranscript(send.convId), { type: "local_send", text: send.text, startedAt: send.startedAt });
    let sawTool = false;
    for (const l of lines) {
      if (l.type === "__local_send") continue;
      s = reduceTranscript(s, l as Event);
      if (s.pending?.blocks.some((b) => b.type === "tool_result")) sawTool = true;
    }
    expect(sawTool).toBe(true);
    expect(s.pending).toBeNull();
    const a = s.messages.find((m) => m.kind === "assistant") as AssistantMsg;
    expect(a.blocks.map((b) => b.type)).toContain("tool_call");
  });
});

describe("history windows", () => {
  test("older page prepends and joins a split AI entry", () => {
    let s = reduceTranscript(emptyTranscript(C), loaded([ai(5, [text("b2"), text("b3")]), user(6), ai(6, [text("x")])], {
      historyStartIndex: 4, historyStartBlockIndex: 2, historyStartUserIndex: 2, historyTotalEntries: 7, hasOlderHistory: true,
    }));
    expect((s.messages[0] as AssistantMsg).blockStart).toBe(2);
    const firstObj = s.messages[1];
    s = reduceTranscript(s, {
      type: "conversation_history_loaded", convId: C, entries: [user(4), ai(5, [text("b0"), text("b1")])],
      historyStartIndex: 3, historyStartUserIndex: 1, historyEndIndex: 4, historyEndBlockIndex: 2, historyTotalEntries: 7, hasOlderHistory: true,
    });
    expect(s.messages.map((m) => m.kind)).toEqual(["user", "assistant", "user", "assistant"]);
    expect((s.messages[1] as AssistantMsg).blocks.map((b) => (b as { text: string }).text)).toEqual(["b0", "b1", "b2", "b3"]);
    expect((s.messages[1] as AssistantMsg).blockStart).toBeUndefined();
    expect(s.window).toMatchObject({ startIndex: 3, startBlockIndex: 0, startUserIndex: 1, hasOlder: true });
    // Untouched messages keep their object identity.
    expect(s.messages[2]).toBe(firstObj);
  });

  test("stale page (cursor mismatch) is ignored", () => {
    const s0 = reduceTranscript(emptyTranscript(C), loaded([user(6)], { historyStartIndex: 6, historyTotalEntries: 7, hasOlderHistory: true }));
    const s1 = reduceTranscript(s0, {
      type: "conversation_history_loaded", convId: C, entries: [user(1)],
      historyStartIndex: 0, historyStartUserIndex: 0, historyEndIndex: 3, historyTotalEntries: 7, hasOlderHistory: false,
    });
    expect(s1).toBe(s0);
  });

  test("history_updated keeps a loaded older prefix unless resetHistoryWindow", () => {
    let s = reduceTranscript(emptyTranscript(C), loaded([user(1), ai(1, [text("a")]), user(2), ai(2, [text("b")])], { historyStartIndex: 0, historyTotalEntries: 4 }));
    const upd = (reset: boolean): Event => ({
      type: "history_updated", convId: C, entries: [user(2), ai(2, [text("b!")])], historyStartIndex: 2, historyStartUserIndex: 1,
      historyTotalEntries: 4, hasOlderHistory: true, contextTokens: 5, toolOutputsIncluded: false, pendingAI: null, resetHistoryWindow: reset,
    });
    const kept = reduceTranscript(s, upd(false));
    expect(kept.messages.length).toBe(4);
    expect((kept.messages[3] as AssistantMsg).blocks).toEqual([text("b!")]);
    expect(kept.messages[0]).toBe(s.messages[0]);
    const reset = reduceTranscript(s, upd(true));
    expect(reset.messages.length).toBe(2);
    expect(reset.window.startIndex).toBe(2);
  });
});

describe("streaming reconciliation", () => {
  const start = (extra: object = {}): Event => ({ type: "streaming_started", convId: C, provider: "anthropic", model: "m", startedAt: 100, snapshotKind: "start", ...extra } as Event);

  test("late joiner adopts streaming_started snapshot; heartbeat never rewinds live text", () => {
    let s = reduceTranscript(emptyTranscript(C), start({ snapshotKind: "catchup", blocks: [text("Hello")], blockOffset: 0 }));
    expect(s.pending!.blocks).toEqual([text("Hello")]);
    s = reduceTranscript(s, { type: "text_chunk", convId: C, text: " world" });
    s = reduceTranscript(s, start({ snapshotKind: "heartbeat", blocks: [text("Hello")] }));
    expect(s.pending!.blocks).toEqual([text("Hello world")]);
    s = reduceTranscript(s, start({ snapshotKind: "heartbeat", blocks: [text("Hello world, more")] }));
    expect(s.pending!.blocks).toEqual([text("Hello world, more")]);
  });

  test("streaming_sync replaces only the trailing text/thinking run", () => {
    let s = reduceTranscript(emptyTranscript(C), start());
    s = run(s, [
      { type: "text_chunk", convId: C, text: "a" },
      { type: "tool_call", convId: C, toolCallId: "t1", toolName: "bash", input: {}, summary: "ls" },
      { type: "tool_result", convId: C, toolCallId: "t1", toolName: "bash", output: "x", isError: false },
      { type: "text_chunk", convId: C, text: "garbled" },
      { type: "streaming_sync", convId: C, blocks: [text("clean")] },
    ]);
    expect(s.pending!.blocks.map((b) => b.type)).toEqual(["text", "tool_call", "tool_result", "text"]);
    expect(s.pending!.blocks[3]).toEqual(text("clean"));
  });

  test("a typed message mid-stream keeps the run's work timer (daemon dd48021a)", () => {
    let s = reduceTranscript(emptyTranscript(C), loaded([user(100)]));
    s = run(s, [start({ workTimerStartedAt: 90 }), { type: "text_chunk", convId: C, text: "part one" }]);
    expect(s.pending!.metadata.workTimerStartedAt).toBe(90);
    s = reduceTranscript(s, { type: "user_message", convId: C, text: "typed mid-stream", startedAt: 150 });
    expect(s.pending!.metadata.workTimerStartedAt).toBe(90);
    // a later streaming_started for the same run (the handed-off turn) still carries the run's start
    s = reduceTranscript(s, start({ startedAt: 160, workTimerStartedAt: 90 }));
    expect(s.pending!.metadata.workTimerStartedAt).toBe(90);
    // an automated prompt joining the run does not move it either
    s = reduceTranscript(s, { type: "user_message", convId: C, text: "[notification] x", startedAt: 170, automation: { kind: "external_notification" } });
    expect(s.pending!.metadata.workTimerStartedAt).toBe(90);
  });

  test("injected user turn commits the live segment; completion does not duplicate it", () => {
    let s = reduceTranscript(emptyTranscript(C), loaded([user(100)]));
    s = run(s, [start(), { type: "text_chunk", convId: C, text: "part one" }, { type: "user_message", convId: C, text: "steer", startedAt: 150 }]);
    expect(s.messages.map((m) => m.kind)).toEqual(["user", "assistant", "user"]);
    expect(s.pending!.blocks).toEqual([]);
    s = run(s, [
      { type: "text_chunk", convId: C, text: "part two" },
      { type: "message_complete", convId: C, blocks: [text("part one"), text("part two")], endedAt: 200, tokens: 9 },
    ]);
    const texts = s.messages.filter((m): m is AssistantMsg => m.kind === "assistant").map((m) => m.blocks);
    expect(texts).toEqual([[text("part one")], [text("part two")]]);
    expect(new Set(s.messages.map((m) => m.key)).size).toBe(s.messages.length);
  });

  test("streaming_stopped with persistedBlocks replaces the local tail; without keeps it", () => {
    let s = run(emptyTranscript(C), [start(), { type: "text_chunk", convId: C, text: "partial" }]);
    const kept = reduceTranscript(s, { type: "streaming_stopped", convId: C });
    expect((kept.messages[0] as AssistantMsg).blocks).toEqual([text("partial")]);
    const replaced = reduceTranscript(s, { type: "streaming_stopped", convId: C, persistedBlocks: [text("saved")] });
    expect((replaced.messages[0] as AssistantMsg).blocks).toEqual([text("saved")]);
    expect(replaced.pending).toBeNull();
  });

  test("stream_retry drops the unfinished round but keeps completed tool rounds", () => {
    const s = run(emptyTranscript(C), [
      start(),
      { type: "tool_call", convId: C, toolCallId: "t1", toolName: "bash", input: {}, summary: "ls" },
      { type: "tool_result", convId: C, toolCallId: "t1", toolName: "bash", output: "x", isError: false },
      { type: "text_chunk", convId: C, text: "half a sent" },
      { type: "stream_retry", convId: C, attempt: 1, maxAttempts: 3, errorMessage: "overloaded", delaySec: 2 },
    ]);
    expect((s.messages[0] as AssistantMsg).blocks.map((b) => b.type)).toEqual(["tool_call", "tool_result"]);
    expect(s.retry?.attempt).toBe(1);
    expect(s.pending!.committed.length).toBe(2);
  });

  test("a replacement or terminal history snapshot cannot strand a retry indicator", () => {
    const s = run(emptyTranscript(C), [
      start({ streamTurnId: "first" }),
      { type: "stream_retry", convId: C, attempt: 1, maxAttempts: 3, errorMessage: "busy", delaySec: 30 },
    ]);
    const history = { type: "history_updated", convId: C, contextTokens: 0, toolOutputsIncluded: false } as const;
    expect(reduceTranscript(s, { ...history, entries: [], pendingAI: null }).retry).toBeNull();
    expect(reduceTranscript(s, start({ snapshotKind: "heartbeat", streamTurnId: "next" })).retry).toBeNull();
  });

  test("history_updated pendingAI: null ends the stream, object rehydrates, absent keeps local", () => {
    const s = run(emptyTranscript(C), [start(), { type: "text_chunk", convId: C, text: "live" }]);
    const base = { type: "history_updated" as const, convId: C, entries: [] as DisplayEntry[], contextTokens: null, toolOutputsIncluded: false };
    expect(reduceTranscript(s, { ...base, pendingAI: null }).pending).toBeNull();
    expect(reduceTranscript(s, { ...base }).pending!.blocks).toEqual([text("live")]);
    const re = reduceTranscript(s, { ...base, pendingAI: { blocks: [text("live!")], metadata: md(100, null), blockOffset: 2 } });
    expect(re.pending!.blocks).toEqual([text("live!")]);
    expect(re.pending!.blockOffset).toBe(2);
    expect(re.pending!.key).toBe(s.pending!.key);
  });

  test("blockOffset slices canonical completion", () => {
    const s = run(emptyTranscript(C), [
      start({ snapshotKind: "catchup", blocks: [text("tail")], blockOffset: 2 }),
      { type: "message_complete", convId: C, blocks: [text("h1"), text("h2"), text("tail!")], endedAt: 5, tokens: 1 },
    ]);
    expect((s.messages[0] as AssistantMsg).blocks).toEqual([text("tail!")]);
  });

  test("failed send rolls back the optimistic echo; conversation_loaded keeps an in-flight one", () => {
    let s = reduceTranscript(emptyTranscript(C), { type: "local_send", text: "hi", startedAt: 7 });
    expect(s.messages[0]).toMatchObject({ kind: "user", optimistic: true });
    const reloaded = reduceTranscript(s, loaded([user(1)]));
    expect(reloaded.messages.map((m) => m.kind === "user" && m.text)).toEqual(["u1", "hi"]);
    expect(reloaded.pending).not.toBeNull();
    s = reduceTranscript(s, { type: "local_send_failed", startedAt: 7 });
    expect(s.messages).toEqual([]);
    expect(s.pending).toBeNull();
  });

  test("user_message echo of our own send is deduplicated", () => {
    let s = reduceTranscript(emptyTranscript(C), { type: "local_send", text: "hi", startedAt: 7 });
    s = reduceTranscript(s, { type: "user_message", convId: C, text: "hi", startedAt: 7 });
    expect(s.messages.length).toBe(1);
    expect(s.messages[0]).not.toHaveProperty("optimistic");
  });

  test("compaction divider is added once and locks checkpoints", () => {
    let s = reduceTranscript(emptyTranscript(C), loaded([{ type: "user", text: "x", metadata: md(1, 1), contextCheckpoint: { contextTokens: 1, editable: true } }]));
    const ev: Event = { type: "context_compaction_status", convId: C, active: false, completedAt: 50 };
    s = reduceTranscript(reduceTranscript(s, ev), ev);
    expect(s.messages.filter((m) => m.kind === "system").length).toBe(1);
    expect(s.messages[0]).toMatchObject({ contextCheckpoint: { editable: false } });
  });
});

test("subtractCommitted removes committed prefixes and falls back on mismatch", () => {
  expect(subtractCommitted([text("hello world"), text("x")], [text("hello ")])).toEqual([text("world"), text("x")]);
  expect(subtractCommitted([text("abc")], [text("zzz")])).toEqual([text("abc")]);
});

test("hidden system messages (API-credit route moves) leave no notice, shown ones do (Exocortex 438ac89f)", () => {
  const base = reduceTranscript(emptyTranscript(C), loaded([user(1)]));
  const hidden: Event = { type: "system_message", convId: C, streamSeq: 1, text: "Running on Claude API credits", color: "muted", hidden: true, route: { kind: "api_credits", creditKey: "k" } };
  expect(reduceTranscript(base, hidden)).toBe(base);
  const shown = reduceTranscript(base, { ...hidden, hidden: undefined, text: "Moved to account b", route: { kind: "account", account: "b" } });
  expect(shown.messages.filter((m) => m.kind === "system").length).toBe(1);
});

describe("switching back to a running chat (owner report Nov 25)", () => {
  const call = (id: string): Block[] => [
    { type: "tool_call", toolCallId: id, toolName: "bash", input: {}, summary: id },
    { type: "tool_result", toolCallId: id, toolName: "bash", output: "", isError: false },
  ];
  const live = (blocks: Block[], blockOffset: number) => ({ blocks, metadata: md(100, null), blockOffset });
  const keys = (s: TranscriptState) => s.messages.map((m) => m.key);

  test("a reload whose history holds the turn's committed part gives the live tail its own key", () => {
    // Opened before the turn committed anything: the live tail is a:100.
    let s = run(emptyTranscript(C), [loaded([user(100)], { pendingAI: live([], 0) })]);
    expect(s.pending!.key).toBe("live:100");
    // Back from another chat: the turn's first rounds are history now, the rest is live.
    s = reduceTranscript(s, loaded([user(100), ai(100, call("t1"))], { pendingAI: live(call("t2").slice(0, 1), 2) }));
    expect(keys(s)).toEqual(["u:100", "a:100"]);
    // Was a:100 too: the transcript took the live tail for the completed message and showed nothing.
    expect(keys(s)).not.toContain(s.pending!.key);
  });

  test("a shorter live page keeps matching tool output but drops invalidated text", () => {
    const full = call("t1");
    if (full[1]!.type === "tool_result") full[1]!.output = "ready";
    const s = reduceTranscript(emptyTranscript(C), loaded([user(100)], { pendingAI: live([...full, text("old")], 0) }));
    const fresh = reduceTranscript(s, loaded([user(100)], { pendingAI: live(call("t1"), 0) }));
    expect(fresh.pending?.blocks).toEqual(full);
  });

  test("a local tail already ahead of the snapshot keeps its blocks but not a taken key", () => {
    let s = run(emptyTranscript(C), [loaded([user(100)], { pendingAI: live([], 0) })]);
    s = reduceTranscript(s, { type: "tool_call", convId: C, toolCallId: "t1", toolName: "bash", input: {}, summary: "t1" } as Event);
    s = reduceTranscript(s, loaded([user(100), ai(100, call("t1"))], { pendingAI: live([], 2) }));
    expect(keys(s)).not.toContain(s.pending!.key);
  });

  test("an older page of a long run renumbers its pieces: the live tail never ends up with one's key (owner report Nov 26)", () => {
    // A goal run delivered messages into itself: its pieces are separate history entries, all keyed by the run's start.
    const piece = () => ai(100, call(`t${Math.random()}`));
    let s = reduceTranscript(emptyTranscript(C), loaded([piece(), user(201), piece(), user(202), piece()], {
      historyStartIndex: 3, historyTotalEntries: 8, hasOlderHistory: true, pendingAI: live([], 99),
    }));
    expect(keys(s)).toEqual(["a:100", "u:201", "a:100#2", "u:202", "a:100#3"]);
    expect(s.pending!.key).toBe("live:100");
    // The opening's backfill: the run's prompt and its first pieces.
    s = reduceTranscript(s, {
      type: "conversation_history_loaded", convId: C, entries: [user(100), piece(), user(150)],
      historyStartIndex: 0, historyStartUserIndex: 0, historyEndIndex: 3, historyTotalEntries: 8, hasOlderHistory: false,
    } as Event);
    expect(keys(s)).toContain("a:100#4");
    // Was a:100#4 too: the transcript took the tail for that history piece and showed nothing but the instructions.
    expect(keys(s)).not.toContain(s.pending!.key);
  });

  test("history_updated with the turn's committed part does the same", () => {
    let s = run(emptyTranscript(C), [loaded([user(100)], { pendingAI: live([], 0) })]);
    s = reduceTranscript(s, { type: "history_updated", convId: C, entries: [user(100), ai(100, call("t1"))], historyStartIndex: 0, historyTotalEntries: 2, hasOlderHistory: false, pendingAI: live([], 2) } as unknown as Event);
    expect(keys(s)).not.toContain(s.pending!.key);
  });
});

describe("the live part is always rendered, whatever order history arrives in", () => {
  /** Small seeded PRNG so a failing seed replays exactly. */
  const rng = (seed: number) => () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  const RUN = 100;

  test("random interleavings of tool rounds, mid-turn deliveries, reloads, older pages and history updates", async () => {
    const { planFold } = await import("../src/ui/chat/fold");
    for (let seed = 1; seed <= 300; seed++) {
      const r = rng(seed);
      // The daemon's side: canonical history (the run's prompt, then its pieces split by deliveries) and the live piece.
      const history: DisplayEntry[] = [user(RUN, "run the lab")];
      let liveBlocks: Block[] = [];
      let committedBlocks = 0, n = 0, at = RUN;
      const pendingAI = () => ({ blocks: liveBlocks, metadata: md(RUN, null), blockOffset: committedBlocks });
      const page = (from: number, to: number) => history.slice(from, to);
      let s = reduceTranscript(emptyTranscript(C), loaded(page(0, history.length), { pendingAI: pendingAI() }));
      const trace: string[] = [];
      for (let step = 0; step < 60; step++) {
        const roll = r();
        let ev: TranscriptInput;
        if (roll < 0.35) {
          const id = `t${n++}`;
          const [c, res] = [{ type: "tool_call", toolCallId: id, toolName: "bash", input: {}, summary: id }, { type: "tool_result", toolCallId: id, toolName: "bash", output: "", isError: false }] as Block[];
          liveBlocks = [...liveBlocks, c!];
          s = reduceTranscript(s, { type: "tool_call", convId: C, toolCallId: id, toolName: "bash", input: {}, summary: id } as Event);
          liveBlocks = [...liveBlocks, res!];
          ev = { type: "tool_result", convId: C, toolCallId: id, toolName: "bash", output: "", isError: false } as Event;
          trace.push("round");
        } else if (roll < 0.55) {
          // A message delivered into the run: the daemon commits the live piece, then the message.
          if (liveBlocks.length) { history.push(ai(RUN, liveBlocks)); committedBlocks += liveBlocks.length; liveBlocks = []; }
          at += 10;
          const note = r() < 0.5;
          const entry: DisplayEntry = { type: "user", text: note ? `[notification] done ${at}` : `also ${at}`, metadata: { ...md(at, at), queueEntryId: `q${at}`, ...(note ? { automation: { kind: "subagent_completion" } } : {}) } } as DisplayEntry;
          history.push(entry);
          ev = { type: "user_message", convId: C, text: (entry as { text: string }).text, startedAt: at, queueId: `q${at}`, ...(note ? { automation: { kind: "subagent_completion" } } : {}) } as Event;
          trace.push(note ? "note" : "message");
        } else if (roll < 0.7) {
          // A reload (opening, switching back, a reconnect): the newest entries only.
          const k = 1 + Math.floor(r() * history.length);
          ev = loaded(page(history.length - k, history.length), { historyStartIndex: history.length - k, historyTotalEntries: history.length, hasOlderHistory: history.length - k > 0, pendingAI: pendingAI() });
          trace.push(`reload ${k}`);
        } else if (roll < 0.88) {
          // The next older page, newest-first paging.
          const end = s.window.startIndex;
          if (end <= 0) continue;
          const from = Math.max(0, end - 1 - Math.floor(r() * 4));
          ev = { type: "conversation_history_loaded", convId: C, entries: page(from, end), historyStartIndex: from, historyStartUserIndex: 0, historyEndIndex: end, historyTotalEntries: history.length, hasOlderHistory: from > 0 } as Event;
          trace.push(`older ${from}-${end}`);
        } else {
          ev = { type: "history_updated", convId: C, entries: page(s.window.startIndex, history.length), historyStartIndex: s.window.startIndex, historyTotalEntries: history.length, hasOlderHistory: s.window.startIndex > 0, contextTokens: 1, toolOutputsIncluded: false, pendingAI: pendingAI() } as unknown as Event;
          trace.push("update");
        }
        s = reduceTranscript(s, ev);
        const keys = s.messages.map((m) => m.key);
        const where = `seed ${seed}: ${trace.join(", ")}`;
        expect(s.pending, where).not.toBeNull();
        expect(new Set(keys).size, where).toBe(keys.length);
        expect(keys, where).not.toContain(s.pending!.key);
        expect(planFold(s.messages, s.pending!.blocks, () => false, "gutter", true, s.pending!.metadata.startedAt).live, where).not.toBeNull();
      }
    }
  });
});

test("warm history learns chat ids, quotes and rewind fingerprints without a text change", () => {
  const quote = { id: "quoted", author: "agent" as const, excerpt: "before", at: 2 };
  const old = loaded([
    { type: "user", text: "same", metadata: md(10), unwindFingerprint: "old" },
    { type: "system", text: "same reply", metadata: { ...md(11), kind: "sent_message", sent: { route: "chat" } } },
  ]);
  const fresh = loaded([
    { type: "user", text: "same", metadata: { ...md(10), messageId: "mine", replyTo: quote, queuedAt: 4, queueEntryId: "q" }, unwindFingerprint: "new" },
    { type: "system", text: "same reply", metadata: { ...md(11), kind: "sent_message", sent: { route: "chat", id: "reply", replyTo: quote, pushFailed: true } } },
  ]);
  const warm = run(emptyTranscript(C), [old, fresh]);
  const cold = reduceTranscript(emptyTranscript(C), fresh);
  expect(warm.messages).toEqual(cold.messages);
  const refreshed = reduceTranscript(warm, structuredClone(fresh));
  expect(refreshed.messages[0]).toBe(warm.messages[0]);
  expect(refreshed.messages[1]).toBe(warm.messages[1]);
});

for (const collision of ["peer", "automation", "photo"] as const) {
  test(`a legacy same-clock ${collision} page cannot confirm the phone's local send`, () => {
    const picture = { mediaType: "image/png" as const, base64: "AQID", sizeBytes: 3 };
    const local = { type: "local_send" as const, text: "phone", startedAt: 21, images: [picture] };
    const peer: DisplayEntry = {
      type: "user", text: collision === "peer" ? "tablet" : "phone",
      metadata: { ...md(21), ...(collision === "automation" ? { automation: { kind: "external_notification" as const } } : {}) },
      images: [collision === "photo" ? { ...picture, base64: "BAUG" } : picture],
    };
    const s = run(emptyTranscript(C), [local, loaded([peer])]);
    expect(s.messages).toHaveLength(2);
    expect(s.messages.at(-1)).toMatchObject({ kind: "user", text: "phone", optimistic: true });
    expect(s.pending?.metadata.startedAt).toBe(21);
    const refused = reduceTranscript(s, { type: "local_send_failed", startedAt: 21 });
    expect(refused.messages).toHaveLength(1);
    expect(refused.messages[0]).toMatchObject({ kind: "user", text: peer.text, images: peer.images });
  });
}
