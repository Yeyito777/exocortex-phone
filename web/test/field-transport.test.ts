import { afterEach, expect, test } from "bun:test";
import { FakeBridge } from "../src/bridge/fake";
import type { Block, ConversationLoadedEvent, Event, MessageMetadata } from "../src/daemon/types";
import { TranscriptStore } from "../src/state/transcripts";
import { DaemonClient, RequestTimeoutError, type DaemonClientOptions } from "../src/daemon/client";
import { FakeDaemon } from "./fake-daemon";
import { until } from "./helpers";

let running: DaemonClient | undefined;
afterEach(() => { running?.stop(); running = undefined; });

async function setup(options: DaemonClientOptions = {}) {
  const bridge = new FakeBridge();
  await bridge.start();
  const daemon = new FakeDaemon(bridge);
  const client = running = new DaemonClient(bridge, { backoffMs: [5], ...options });
  return { bridge, daemon, client };
}

function gate() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  return { wait, release };
}

test("a send that timed out behind a slow upload never goes out alongside its retry", async () => {
  const { bridge, daemon, client } = await setup();
  client.start();
  await client.waitForReady();
  const upload = gate();
  bridge.handlers["channel.write"] = () => upload.wait;
  client.send({ type: "list_tasks" });
  const send = { type: "send_message", convId: "c", text: "only once", startedAt: 1 } as const;
  await expect(client.request(send, { timeoutMs: 25 })).rejects.toBeInstanceOf(RequestTimeoutError);
  daemon.on("send_message", (cmd, d) => d.reply(cmd, { type: "ack" }));
  const retry = client.request({ ...send, startedAt: 2 });
  upload.release();
  await retry;
  expect(daemon.received.filter((c) => c.type === "send_message")).toEqual([expect.objectContaining({ startedAt: 2 })]);
});

test("a queued mutation past its deadline cannot escape before suspended timers resume", async () => {
  const { bridge, daemon, client } = await setup();
  client.start();
  await client.waitForReady();
  const upload = gate();
  bridge.handlers["channel.write"] = () => upload.wait;
  client.send({ type: "list_tasks" });
  daemon.on("abort", (cmd, d) => d.reply(cmd, { type: "ack" }));
  const stop = client.request({ type: "abort", convId: "c", reason: "user", expectedTurnId: "old" }, { timeoutMs: 500 });
  const now = Date.now;
  try {
    Date.now = () => now() + 3 * 60 * 60 * 1000;
    upload.release();
    await expect(stop).rejects.toBeInstanceOf(RequestTimeoutError);
    await client.probe();
    expect(daemon.types()).not.toContain("abort");
  } finally {
    Date.now = now;
  }
});

/** Suspend wall time without running any of the page's timers. */
function resumeLater(client: DaemonClient, awayMs: number) {
  const now = Date.now;
  try {
    Date.now = () => now() - awayMs;
    client.setAppState("background");
  } finally {
    Date.now = now;
  }
  client.setAppState("active");
}

test("back after a long time, the link is replaced without asking the old one, as the app slides in", async () => {
  const { client, daemon, bridge } = await setup();
  client.start();
  await client.waitForReady();
  const pings = daemon.types().filter((x) => x === "ping").length;
  const now = Date.now;
  Date.now = () => now() - 60 * 60_000;
  client.setAppState("background");
  Date.now = now;
  client.setAppState("inactive");
  await until(() => client.connections.value === 2, 300);
  client.setAppState("active");
  await client.probe();
  expect(daemon.opens).toBe(2);
  expect(bridge.calls.filter((c) => c.method === "ssh.disconnect")).toHaveLength(1);
  // One handshake ping on the new link and the probe just made.
  expect(daemon.types().filter((x) => x === "ping")).toHaveLength(pings + 2);
  expect(client.resumed).toMatchObject({ fresh: true });
});

test("back after a moment, a link that answers stays", async () => {
  const { client, daemon } = await setup();
  client.start();
  await client.waitForReady();
  resumeLater(client, 20_000);
  await until(() => client.resumed?.answeredMs !== undefined);
  expect(daemon.opens).toBe(1);
  expect(client.resumed?.fresh).toBeUndefined();
});

test("another network replaces a silent link, and the same one is left alone", async () => {
  const { client, daemon, bridge } = await setup();
  client.start();
  await client.waitForReady();
  const network = (interface_: "wifi" | "cellular") => bridge.emit({ type: "network", status: "satisfied", expensive: false, constrained: false, interface: interface_ });
  network("wifi");
  network("wifi");
  await client.probe();
  daemon.on("ping", (cmd, d) => { if (d.opens > 1) d.reply(cmd, { type: "pong" }); });
  network("cellular");
  await until(() => client.connections.value === 2);
  expect(daemon.opens).toBe(2);
});

test("a pre-suspension probe and its delayed pong cannot verify a resumed connection", async () => {
  const { client, daemon } = await setup();
  client.start();
  await client.waitForReady();
  daemon.on("ping", () => {});
  const oldProbe = client.probe();
  await until(() => daemon.received.length === 3);
  const oldPing = daemon.received.at(-1)!;
  resumeLater(client, 60_000);
  daemon.reply(oldPing, { type: "pong" });
  await oldProbe;
  // Barrier on the same write chain after any foreground probe.
  client.send({ type: "list_tasks" });
  await until(() => daemon.types().includes("list_tasks"));
  const pings = daemon.received.filter((c) => c.type === "ping");
  expect(pings).toHaveLength(3);
  expect(pings.at(-1)?.reqId).not.toBe(oldPing.reqId);
  daemon.reply(pings.at(-1)!, { type: "pong" });
});

test("queued inbound traffic cannot conceal a blackholed foreground ping", async () => {
  const { client, daemon } = await setup();
  client.start();
  await client.waitForReady();
  daemon.on("ping", (cmd, d) => {
    if (d.opens > 1) d.reply(cmd, { type: "pong" });
    else d.push({ type: "text_chunk", convId: "c", text: "buffered before suspension" });
  });
  resumeLater(client, 5 * 60_000);
  await until(() => client.connections.value === 2, 1000);
  expect(daemon.opens).toBe(2);
});

test("brief inactive/active transitions after foreground do not keep probing", async () => {
  const { client, daemon } = await setup();
  client.start();
  await client.waitForReady();
  resumeLater(client, 20_000);
  await until(() => daemon.types().filter((x) => x === "ping").length === 2);
  client.setAppState("inactive");
  client.setAppState("active");
  client.send({ type: "list_tasks" });
  await until(() => daemon.types().includes("list_tasks"));
  expect(daemon.types().filter((x) => x === "ping")).toHaveLength(2);
});

const metadata: MessageMetadata = { startedAt: 1, endedAt: null, model: "m", tokens: 0, streamTurnId: "turn" };
const call = { toolCallId: "tool-1", toolName: "send_user_message", input: {}, summary: "send" };
const result = { toolCallId: call.toolCallId, toolName: call.toolName, output: "sent", isError: false };
const round: Block[] = [{ type: "tool_call", ...call }, { type: "tool_result", ...result }];

async function runningTurn() {
  const { bridge, client, daemon } = await setup();
  const store = new TranscriptStore("c");
  const page: ConversationLoadedEvent = {
    type: "conversation_loaded", convId: "c", provider: "anthropic", model: "m", effort: "low", fastMode: false,
    entries: [{ type: "user", text: "check in", metadata }], contextTokens: 0, toolOutputsIncluded: false,
    pendingAI: { metadata, blocks: [], blockOffset: 0 },
  };
  client.onEvents((events) => {
    for (const e of events) if ("convId" in e && e.convId === "c") store.dispatch(e);
  });
  client.onConnected((ctx) => ctx.send({ type: "load_conversation", convId: "c" }));
  // The daemon follows the requested page with a catch-up snapshot, then live chunks.
  daemon.on("load_conversation", (_, d) => d.push(page, {
    type: "streaming_started", convId: "c", snapshotKind: "catchup", provider: "anthropic", model: "m",
    startedAt: page.pendingAI!.metadata!.startedAt, streamTurnId: page.pendingAI!.metadata!.streamTurnId, blocks: page.pendingAI!.blocks,
    compactionStartedAt: null, connectionWaitStartedAt: null,
    blockOffset: page.pendingAI!.blockOffset,
  }));
  client.start();
  await client.waitForReady();
  const old = daemon.channel!;
  async function reconnect() {
    old.close();
    await until(() => client.connections.value === 2);
    const late: Event = { type: "text_chunk", convId: "c", text: "old channel" };
    bridge.emit({ type: "channel.lines", channelId: old.channelId, lines: [JSON.stringify(late)] });
    await client.probe();
    expect(bridge.channels.size).toBe(1);
  }
  return { daemon, store, page, reconnect };
}

test("reconnect during send_user_message keeps exactly one copy after the tool returns", async () => {
  const { daemon, store, page, reconnect } = await runningTurn();
  const sent: MessageMetadata = { startedAt: 2, endedAt: 2, model: "m", tokens: 0, kind: "sent_message", sent: { route: "chat", id: "notice" } };
  const text = "Still working";
  daemon.push({ type: "tool_call", convId: "c", ...call }, { type: "system_message", convId: "c", text, metadata: sent });
  await until(() => store.current.tail.length === 1);
  // The core persists the marker before broadcasting it, even when the tool hasn't returned.
  page.entries.push({ type: "system", text, metadata: sent });
  page.pendingAI!.blocks = round.slice(0, 1);
  await reconnect();
  daemon.push({ type: "tool_result", convId: "c", ...result }, {
    type: "message_complete", convId: "c", blocks: round, endedAt: 3, tokens: 1,
  });
  await until(() => !store.current.pending);
  expect(store.current.messages.filter((m) => m.kind === "system" && m.metadata?.sent?.id === "notice")).toHaveLength(1);
});

test("a completed tool round that moved into history while offline leaves the live tail", async () => {
  const { daemon, store, page, reconnect } = await runningTurn();
  daemon.push({ type: "tool_call", convId: "c", ...call }, { type: "tool_result", convId: "c", ...result });
  await until(() => store.current.pending?.blocks.length === 2);
  page.entries.push({ type: "ai", blocks: round, metadata: { ...metadata, endedAt: 2 } });
  page.pendingAI!.blockOffset = round.length;
  await reconnect();
  daemon.push({ type: "text_chunk", convId: "c", text: "next round" });
  await until(() => store.current.pending?.blocks.at(-1)?.type === "text");
  expect(store.current.pending?.blocks).toEqual([{ type: "text", text: "next round" }]);
  expect(store.current.messages.filter((m) => m.kind === "assistant")).toHaveLength(1);
});

for (const change of ["different body", "error", "name", "input", "later round", "compact"] as const) {
  test(`a repeated call id in a live snapshot keeps only compatible local output (${change})`, async () => {
    const { daemon, store, page, reconnect } = await runningTurn();
    const old = "sent to an earlier destination";
    daemon.push({ type: "tool_call", convId: "c", ...call }, { type: "tool_result", convId: "c", ...result, output: old });
    await until(() => store.current.pending?.blocks.length === 2);
    const toolName = change === "name" ? "bash" : call.toolName;
    const output = change === "different body" ? "replaced" : "";
    const blocks: Block[] = [
      { type: "tool_call", ...call, toolName, input: change === "input" ? { text: "different" } : {} },
      { type: "tool_result", ...result, toolName, output, isError: change === "error" },
    ];
    if (change === "later round") {
      // The loaded page has the original full output, then a heartbeat
      // advances the committed offset before the next history refresh.
      page.pendingAI!.blocks = [{ type: "tool_call", ...call }, { type: "tool_result", ...result, output: old }];
      await reconnect();
      daemon.push({ type: "streaming_started", convId: "c", snapshotKind: "heartbeat", provider: "anthropic", model: "m",
        startedAt: 1, streamTurnId: "turn", blockOffset: 2, blocks });
      await until(() => store.current.pending?.blockOffset === 2);
    } else {
      page.pendingAI!.blocks = blocks;
      await reconnect();
    }
    const expected = change === "compact" ? old : output;
    expect(store.current.pending?.blocks[1]).toMatchObject({ toolName, output: expected, isError: change === "error" });
  });
}

for (const change of ["input", "offset", "compatible"] as const) {
  test(`a longer heartbeat cannot replace a newer live call from another occurrence (${change})`, async () => {
    const { daemon, store } = await runningTurn();
    const extra = { type: "text" as const, text: "more" };
    const blocks: Block[] = [
      { type: "tool_call", ...call, input: change === "input" ? { text: "different" } : {} },
      { type: "tool_result", ...result, output: "" }, extra,
    ];
    daemon.push({ type: "tool_call", convId: "c", ...call }, { type: "tool_result", convId: "c", ...result },
      { type: "streaming_started", convId: "c", snapshotKind: "heartbeat", provider: "anthropic", model: "m",
        startedAt: 1, streamTurnId: "turn", blockOffset: change === "offset" ? 2 : 0, blocks },
      { type: "context_update", convId: "c", contextTokens: 9 });
    await until(() => store.current.contextTokens === 9);
    expect(store.current.pending?.blocks).toEqual(change === "compatible" ? [...round, extra] : round);
  });
}

for (const prefix of ["", "first "]) {
  test(`a retry while offline can restart a turn with prefix ${JSON.stringify(prefix)}`, async () => {
    const { daemon, store, page, reconnect } = await runningTurn();
    daemon.push({ type: "text_chunk", convId: "c", text: "first unfinished attempt" });
    await until(() => store.current.pending?.blocks.length === 1);
    // The daemon retry cleared the accumulator. A fresh snapshot may be
    // shorter even with the same active job and block offset.
    if (prefix) page.pendingAI!.blocks = [{ type: "text", text: prefix }];
    await reconnect();
    daemon.push({ type: "text_chunk", convId: "c", text: "replacement" });
    await until(() => store.current.pending?.blocks.some(b => b.type === "text" && b.text.endsWith("replacement")) === true);
    expect(store.current.pending?.blocks).toEqual([{ type: "text", text: prefix + "replacement" }]);
  });
}

const retry: Event = { type: "stream_retry", convId: "c", attempt: 1, maxAttempts: 3, errorMessage: "busy", delaySec: 30 };

test("a different turn after reconnect cannot inherit an old retry countdown", async () => {
  const { daemon, store, page, reconnect } = await runningTurn();
  daemon.push(retry);
  await until(() => !!store.current.retry);
  page.pendingAI!.metadata = { ...metadata, streamTurnId: "new" };
  await reconnect();
  expect(store.current.pending?.metadata.streamTurnId).toBe("new");
  expect(store.current.retry).toBeNull();
});

test("a retry that resumes with tools clears the countdown without waiting for prose", async () => {
  const { daemon, store } = await runningTurn();
  daemon.push(retry);
  await until(() => !!store.current.retry);
  daemon.push({ type: "tool_call", convId: "c", ...call });
  await until(() => store.current.pending?.blocks.length === 1);
  expect(store.current.retry).toBeNull();
});

for (const resumed of [false, true]) {
  test(`rejoining a retry after it ${resumed ? "resumed" : "remained paused"}`, async () => {
    const { daemon, store, page, reconnect } = await runningTurn();
    daemon.push(retry);
    await until(() => !!store.current.retry);
    if (resumed) page.pendingAI!.blocks = [{ type: "text", text: "resumed" }];
    await reconnect();
    expect(!!store.current.retry).toBe(!resumed);
  });
}
