import { afterEach, expect, test } from "bun:test";
import { FakeBridge } from "../src/bridge/fake";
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
function resumeHoursLater(client: DaemonClient) {
  const now = Date.now;
  try {
    Date.now = () => now() - 3 * 60 * 60 * 1000;
    client.setAppState("background");
  } finally {
    Date.now = now;
  }
  client.setAppState("active");
}

test("a pre-suspension probe and its delayed pong cannot verify a resumed connection", async () => {
  const { client, daemon } = await setup();
  client.start();
  await client.waitForReady();
  daemon.on("ping", () => {});
  const oldProbe = client.probe();
  await until(() => daemon.received.length === 3);
  const oldPing = daemon.received.at(-1)!;
  resumeHoursLater(client);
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
  const { client, daemon } = await setup({ probeTimeoutMs: 100 });
  client.start();
  await client.waitForReady();
  daemon.on("ping", (cmd, d) => {
    if (d.opens > 1) d.reply(cmd, { type: "pong" });
    else d.push({ type: "text_chunk", convId: "c", text: "buffered before suspension" });
  });
  resumeHoursLater(client);
  await until(() => client.connections.value === 2, 4600);
  expect(daemon.opens).toBe(2);
});

test("brief inactive/active transitions after foreground do not keep probing", async () => {
  const { client, daemon } = await setup();
  client.start();
  await client.waitForReady();
  resumeHoursLater(client);
  await until(() => daemon.types().filter((x) => x === "ping").length === 2);
  client.setAppState("inactive");
  client.setAppState("active");
  client.send({ type: "list_tasks" });
  await until(() => daemon.types().includes("list_tasks"));
  expect(daemon.types().filter((x) => x === "ping")).toHaveLength(2);
});
