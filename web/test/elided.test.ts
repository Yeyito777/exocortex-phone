/**
 * Folded history pages without the work they hide (Exocortex
 * history-folded-elision, TUI tui/src/events/elided-blocks.ts): the pure
 * helpers, the reducer, and the App's opens, prefetch, Show all work and fills
 * against a fake daemon.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { FakeBridge } from "../src/bridge/fake";
import type { Block, ConversationLoadedEvent, DisplayEntry, LoadDisplayBlocksCommand } from "../src/daemon/types";
import { App } from "../src/state/app";
import { applyDisplayBlocks, bottomScreenRefs, elidedRefs, rangesFor, refsFromView, stillElided } from "../src/state/transcript/elided";
import { emptyTranscript, entriesToMsgs, type AssistantMsg, type Msg } from "../src/state/transcript/model";
import { reduceTranscript } from "../src/state/transcript/reducer";
import { FakeDaemon, summary, type Handler } from "./fake-daemon";
import { tick, until } from "./helpers";

const C = "c1";
const md = (startedAt: number) => ({ startedAt, endedAt: startedAt + 1, model: "m", tokens: 1 });
const user = (t: number): DisplayEntry => ({ type: "user", text: `prompt ${t}`, metadata: md(t) });
const call = (id: string, command: string): Block => ({ type: "tool_call", toolCallId: id, toolName: "bash", input: { command }, summary: command });
const result = (id: string): Block => ({ type: "tool_result", toolCallId: id, toolName: "bash", output: "", isError: false });
const think = (text: string): Block => ({ type: "thinking", text });
const text = (s: string): Block => ({ type: "text", text: s });

/** The daemon's elideFoldedWork: every tool call and thinking up to the entry's last tool call, emptied. */
function elide(entry: DisplayEntry, index: number): DisplayEntry {
  if (entry.type !== "ai") return entry;
  let last = -1;
  entry.blocks.forEach((b, i) => { if (b.type === "tool_call") last = i; });
  return {
    ...entry,
    blocks: entry.blocks.map((b, block) => {
      if (block > last) return b;
      if (b.type === "tool_call") return { type: "tool_call", toolCallId: b.toolCallId, toolName: b.toolName, input: {}, summary: "", elided: { entry: index, block } };
      if (b.type === "thinking" && b.text) return { type: "thinking", text: "", elided: { entry: index, block } };
      return b;
    }),
  };
}

/** Two turns, each with thinking and two tool calls before its reply. */
const FULL: DisplayEntry[] = [
  user(10),
  { type: "ai", blocks: [think("plan one"), call("a1", "ls"), result("a1"), call("a2", "cat x"), result("a2"), text("first reply")], metadata: md(11) },
  user(20),
  { type: "ai", blocks: [think("plan two"), call("b1", "git status"), result("b1"), call("b2", "bun test"), result("b2"), text("second reply")], metadata: md(21) },
];
const FOLDED = FULL.map(elide);

function loadedEvent(entries: DisplayEntry[], extra: Partial<ConversationLoadedEvent> = {}): ConversationLoadedEvent {
  return {
    type: "conversation_loaded", convId: C, provider: "anthropic", model: "m", effort: "low", fastMode: false,
    entries, contextTokens: 10, toolOutputsIncluded: false, historyStartIndex: 0, historyTotalEntries: entries.length,
    hasOlderHistory: false, ...extra,
  };
}

function answer(cmd: LoadDisplayBlocksCommand, full = FULL) {
  return {
    type: "display_blocks_loaded" as const, convId: cmd.convId,
    ranges: cmd.ranges.flatMap((r) => {
      const entry = full[r.entry];
      if (entry?.type !== "ai") return [];
      return [{ entry: r.entry, start: r.start, blocks: entry.blocks.slice(r.start, r.end) }];
    }),
  };
}

const msgsOf = (entries: DisplayEntry[]): Msg[] => entriesToMsgs(entries, 0).msgs;

describe("elided blocks: helpers", () => {
  test("one range per entry, spanning its first to last elided block", () => {
    const refs = elidedRefs(msgsOf(FOLDED));
    expect(refs.length).toBe(6);
    expect(rangesFor(refs)).toEqual([{ entry: 1, start: 0, end: 4 }, { entry: 3, start: 0, end: 4 }]);
  });

  test("fetched blocks replace the elided ones they answer; a mismatched call stays elided", () => {
    const msgs = msgsOf(FOLDED);
    const patched = applyDisplayBlocks(msgs, [{ entry: 1, start: 0, blocks: (FULL[1] as { blocks: Block[] }).blocks.slice(0, 4) }]);
    expect((patched[1] as AssistantMsg).blocks).toEqual((FULL[1] as { blocks: Block[] }).blocks);
    // Untouched messages keep their identity.
    expect(patched[3]).toBe(msgs[3]);
    const wrong = applyDisplayBlocks(msgs, [{ entry: 3, start: 1, blocks: [call("zz", "other")] }]);
    expect(wrong).toBe(msgs);
  });

  test("the newest screen's work, newest first", () => {
    const refs = bottomScreenRefs(msgsOf(FOLDED), 4, 40);
    expect(refs.map((r) => `${r.entry}:${r.block}`)).toEqual(["3:3", "3:1", "3:0"]);
  });

  test("Show all work fetches the stretch around the view first", () => {
    const msgs = msgsOf(FOLDED);
    // At the bottom: everything within the block budget (all of it here).
    expect(refsFromView(msgs, null).length).toBe(6);
    // From the second prompt down when it is the first message in view and the budget is spent above it.
    expect(stillElided(msgs, refsFromView(msgs, msgs[2]!.key)).length).toBe(6);
  });
});

describe("elided blocks: reducer", () => {
  test("after an offline trim the surviving fold fetches its work at its new history index", () => {
    let s = reduceTranscript(emptyTranscript(C), loadedEvent(FOLDED));
    const trimmed = FULL.slice(2);
    s = reduceTranscript(s, loadedEvent(trimmed.map(elide)));
    const ranges = rangesFor(elidedRefs(s.messages));
    expect(ranges).toEqual([{ entry: 1, start: 0, end: 4 }]);
    s = reduceTranscript(s, answer({ type: "load_display_blocks", convId: C, ranges }, trimmed));
    expect((s.messages[1] as AssistantMsg).blocks).toEqual((FULL[3] as { blocks: Block[] }).blocks);
  });

  for (const clock of ["missing", "reused"]) {
    test(`a reconnect with a ${clock} clock cannot reuse work or prefix from a replaced turn`, () => {
      const metadata = clock === "missing" ? null : md(12);
      const turn = (id: string): DisplayEntry => ({
        type: "ai", metadata, blocks: [think("plan " + id), call(id, "ls"), result(id), text("done")],
      });
      const previous = reduceTranscript(emptyTranscript(C), loadedEvent([user(10), turn("old")]));
      const replacement = turn("new");
      const current = reduceTranscript(previous, loadedEvent([elide(replacement, 1)], {
        historyStartIndex: 1, historyStartUserIndex: 1, historyTotalEntries: 2, hasOlderHistory: true,
      }));
      expect(current.window.startIndex).toBe(1);
      expect(current.messages).toHaveLength(1);
      const ranges = rangesFor(elidedRefs(current.messages));
      expect(ranges).toEqual([{ entry: 1, start: 0, end: 2 }]);
      const filled = reduceTranscript(current, answer({ type: "load_display_blocks", convId: C, ranges }, [user(20), replacement]));
      expect(filled.messages[0]).toMatchObject({ blocks: [{ type: "thinking", text: "plan new" }, call("new", "ls"), result("new"), text("done")] });
    });
  }

  test("a reset at the same position does not graft old thinking onto new tool calls", () => {
    const previous = reduceTranscript(emptyTranscript(C), loadedEvent(FULL));
    const replacement: DisplayEntry = {
      type: "ai", metadata: md(11), blocks: [think("new plan"), call("new", "ls"), result("new"), text("done")],
    };
    const current = reduceTranscript(previous, { ...loadedEvent([user(10), elide(replacement, 1)]), type: "history_updated", resetHistoryWindow: true });
    expect(elidedRefs(current.messages).map(r => r.block)).toEqual([0, 1]);
  });

  test("a folded reload with identical calls keeps the loaded prefix and work even on a legacy turn", () => {
    const legacy: DisplayEntry = { type: "ai", metadata: null, blocks: [think("plan"), call("a", "ls"), result("a"), text("done")] };
    const previous = reduceTranscript(emptyTranscript(C), loadedEvent([user(10), legacy]));
    const current = reduceTranscript(previous, loadedEvent([elide(legacy, 1)], {
      historyStartIndex: 1, historyStartUserIndex: 1, historyTotalEntries: 2, hasOlderHistory: true,
    }));
    expect(current.messages).toEqual(previous.messages);
    expect(current.window.startIndex).toBe(0);
  });

  test("display_blocks_loaded fills the transcript; a reload keeps what was fetched", () => {
    let s = reduceTranscript(emptyTranscript(C), loadedEvent(FOLDED));
    s = reduceTranscript(s, { type: "display_blocks_loaded", convId: C, ranges: [{ entry: 3, start: 0, blocks: (FULL[3] as { blocks: Block[] }).blocks.slice(0, 4) }] });
    expect(elidedRefs(s.messages).map((r) => r.entry)).toEqual([1, 1, 1]);
    const filled = s.messages[3];
    // Reconnect: the same folded page again. The fetched turn keeps its work (and its object).
    s = reduceTranscript(s, loadedEvent(FOLDED));
    expect(s.messages[3]).toBe(filled);
    expect(elidedRefs(s.messages).map((r) => r.entry)).toEqual([1, 1, 1]);
  });
});

// ── App against a fake daemon ───────────────────────────────────────

let app: App | null = null;
afterEach(() => { app?.dispose(); app = null; });

/** Open C folded; `hold` keeps load_display_blocks replies until `release` (the open's prefetch included). */
async function openFolded(opts: { push?: boolean; showAll?: boolean; hold?: boolean; blocks?: Handler } = {}) {
  const bridge = new FakeBridge();
  bridge.storage.set("ui", JSON.stringify({ page: "chat", openConvId: C, anchors: {}, expanded: [] }));
  if (opts.showAll) bridge.storage.set("settings", JSON.stringify({ showTurnWork: true }));
  await bridge.start();
  const daemon = new FakeDaemon(bridge);
  const blockRequests: LoadDisplayBlocksCommand[] = [];
  const held: Array<() => void> = [];
  let hold = opts.hold ?? false;
  daemon.on("load_display_blocks", opts.blocks ?? ((cmd, d) => {
    const c = cmd as LoadDisplayBlocksCommand;
    blockRequests.push(c);
    const send = () => d.reply(cmd, answer(c));
    if (hold) held.push(send); else send();
  }));
  daemon.on("load_conversation", (cmd, d) => {
    const c = cmd as { viewport?: { folded?: boolean }; initialBackfill?: { reqId: string } };
    const entries = c.viewport?.folded ? FOLDED : FULL;
    d.reply(cmd, loadedEvent(entries.slice(2), {
      historyStartIndex: 2, historyTotalEntries: 4, hasOlderHistory: true,
      ...(opts.push !== false && c.initialBackfill ? { initialBackfillReqId: c.initialBackfill.reqId } : {}),
    }));
    if (opts.push !== false && c.initialBackfill) {
      d.push({ type: "conversation_history_loaded", reqId: c.initialBackfill.reqId, convId: C, entries: entries.slice(0, 2), historyStartIndex: 0, historyStartUserIndex: 0, historyEndIndex: 2, historyTotalEntries: 4, hasOlderHistory: false } as never);
    }
  });
  daemon.on("ping", (cmd, d) => {
    d.reply(cmd, { type: "pong" });
    d.push({ type: "conversations_list", conversations: [summary(C)], folders: [] }, { type: "queue_updated", messages: [] });
  });
  app = new App(bridge);
  await app.hydrate();
  app.openConversation(C);
  app.start();
  const store = app.transcripts.get(C);
  await until(() => store.current.loaded && store.current.messages.length === (opts.push === false ? 2 : 4));
  return { app, daemon, store, blockRequests, setHold: (v: boolean) => { hold = v; }, release: () => { for (const f of held.splice(0)) f(); } };
}

describe("elided blocks: app", () => {
  test("a folded open declares the capability, asks for the next page with it and folded pages", async () => {
    const { daemon, store } = await openFolded();
    const caps = daemon.received.find((c) => c.type === "client_capabilities") as { capabilities: string[] };
    expect(caps.capabilities).toContain("history-folded-elision");
    const load = daemon.received.find((c) => c.type === "load_conversation") as { viewport: { folded?: boolean }; initialBackfill?: { turns: number } };
    expect(load.viewport.folded).toBe(true);
    expect(load.initialBackfill?.turns).toBeGreaterThan(0);
    // The pushed page answered the backfill: no second request.
    await tick(20);
    expect(daemon.types()).not.toContain("load_conversation_history");
    expect(store.loadingOlder.value).toBe(false);
    expect(store.current.window.startIndex).toBe(0);
  });

  test("an older daemon that does not push the page is asked for it, folded", async () => {
    const { daemon } = await openFolded({ push: false });
    await until(() => daemon.types().includes("load_conversation_history"));
    const page = daemon.received.find((c) => c.type === "load_conversation_history") as { folded?: boolean };
    expect(page.folded).toBe(true);
  });

  test("after an open, the newest screen's work is prefetched: one block per range, newest first, 32 KB", async () => {
    const { blockRequests, store } = await openFolded();
    await until(() => blockRequests.length > 0);
    const first = blockRequests[0]!;
    expect(first.maxBytes).toBe(32 * 1024);
    expect(first.ranges[0]).toEqual({ entry: 3, start: 3, end: 4 });
    expect(first.ranges.every((r) => r.end - r.start === 1)).toBe(true);
    await until(() => !elidedRefs([store.current.messages[3]!]).length);
  });

  test("Show all work stays folded until the work around the view is in", async () => {
    const { app, store, blockRequests, release } = await openFolded({ hold: true });
    await until(() => blockRequests.length > 0);
    app.settings.update({ showTurnWork: true });
    expect(store.unfolding.value).toBe(true);
    await tick(20);
    expect(store.unfolding.value).toBe(true);
    release();
    await until(() => !store.unfolding.value);
    expect(elidedRefs(store.current.messages)).toEqual([]);
  });

  test("Show all work with nothing left out shows at once", async () => {
    const { app, store } = await openFolded({ showAll: true });
    expect(elidedRefs(store.current.messages)).toEqual([]);
    app.settings.update({ showTurnWork: false });
    app.settings.update({ showTurnWork: true });
    expect(store.unfolding.value).toBe(false);
  });

  test("blocks the daemon no longer has are not asked for again; an error ends the fill", async () => {
    let asked = 0;
    // The history changed: the daemon answers nothing.
    const { app, daemon, store } = await openFolded({ blocks: (cmd, d) => { asked++; d.reply(cmd, { type: "display_blocks_loaded", convId: C, ranges: [] }); } });
    await until(() => store.elidedUnavailable.size === 6);
    await tick(20);
    const before = asked;
    await app.elided.fillAll(C);
    expect(asked).toBe(before);
    // An older daemon refuses the command: the blocks stay elided, nothing loops.
    store.elidedUnavailable.clear();
    daemon.on("load_display_blocks", (cmd, d) => { asked++; d.reply(cmd, { type: "error", message: "Unknown command" } as never); });
    await app.elided.fillAll(C);
    expect(asked).toBe(before + 1);
    expect(store.elidedUnavailable.size).toBe(6);
    expect(elidedRefs(store.current.messages).length).toBe(6);
  });

  for (const delayed of [true, false]) {
    test(`a replaced turn cannot inherit an earlier ${delayed ? "in-flight reply" : "missing-block marker"} at the same history index`, async () => {
      const { app, store, daemon, blockRequests, release } = await openFolded(delayed ? { hold: true } : {
        blocks: (cmd, d) => d.reply(cmd, { type: "display_blocks_loaded", convId: C, ranges: [] }),
      });
      await until(() => delayed ? blockRequests.length > 0 : store.elidedUnavailable.size === 6);
      const replacement: DisplayEntry = {
        type: "ai", metadata: md(52),
        blocks: [think("fresh plan"), call("c1", "new command"), result("c1"), text("new reply")],
      };
      const current = [...FULL.slice(0, 2), user(51), replacement];
      app.handleEvent({ ...loadedEvent(current.map(elide)), type: "history_updated", resetHistoryWindow: true });
      daemon.on("load_display_blocks", (cmd, d) => d.reply(cmd, answer(cmd as LoadDisplayBlocksCommand, current)));
      release();
      await until(() => store.elidedInflight.size === 0);
      await app.elided.fillAll(C);
      const newest = store.current.messages[3] as AssistantMsg;
      expect(newest.blocks).toEqual(replacement.blocks);
      if (!delayed) expect(elidedRefs(store.current.messages.slice(0, 2))).toHaveLength(3);
    });
  }

  test("a pending Share cannot substitute another response with the same clock", async () => {
    const { app, store, blockRequests, release } = await openFolded({ hold: true });
    await until(() => blockRequests.length > 0);
    const selected = store.current.messages[3]!;
    const shared = app.elided.fillMessage(C, selected);
    const replacement: DisplayEntry = {
      type: "ai", metadata: md(21), blocks: [think("different"), call("fresh", "ls"), result("fresh"), text("other reply")],
    };
    app.handleEvent({ ...loadedEvent([...FULL.slice(0, 3), replacement]), type: "history_updated", resetHistoryWindow: true });
    release();
    expect(await shared).toBe(selected);
  });

  test("a message's work comes in before it is copied", async () => {
    const { app, store, release } = await openFolded({ hold: true });
    const first = store.current.messages[1]!;
    expect(elidedRefs([first]).length).toBe(3);
    const copied = app.elided.fillMessage(C, first);
    release();
    await tick(5);
    release();
    const full = await copied;
    expect((full as AssistantMsg).blocks).toEqual((FULL[1] as { blocks: Block[] }).blocks);
  });
});
