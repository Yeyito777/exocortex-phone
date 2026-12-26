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
