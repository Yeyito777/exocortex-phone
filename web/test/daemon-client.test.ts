import { afterEach, describe, expect, test } from "bun:test";
import { FakeBridge } from "../src/bridge/fake";
import { ConnectionLostError, DaemonClient, DaemonError, RequestTimeoutError } from "../src/daemon/client";
import type { Event } from "../src/daemon/types";
import { FakeDaemon } from "./fake-daemon";
import { until } from "./helpers";

let client: DaemonClient | null = null;
afterEach(() => { client?.stop(); client = null; });

async function setup(opts: ConstructorParameters<typeof DaemonClient>[1] = {}) {
  const bridge = new FakeBridge();
  await bridge.start();
  const daemon = new FakeDaemon(bridge);
  client = new DaemonClient(bridge, { backoffMs: [5, 10, 20], ...opts });
  return { bridge, daemon, client };
}

describe("DaemonClient", () => {
  test("handshake: client_capabilities, connect hooks, then the bootstrap ping", async () => {
    const { daemon, client } = await setup();
    client.onConnected((ctx) => ctx.send({ type: "load_conversation", convId: "c1" }));
    client.start();
    await until(() => client.status.value === "ready");
    expect(daemon.types().slice(0, 3)).toEqual(["client_capabilities", "load_conversation", "ping"]);
    const caps = daemon.received[0] as { capabilities: string[] };
    expect(caps.capabilities).toContain("history-block-pagination");
    expect(caps.capabilities).toContain("sidebar-state-patch");
  });

  test("events reach listeners before the request resolves; error rejects by reqId", async () => {
    const { daemon, client } = await setup();
    const seen: string[] = [];
    client.onEvents((evs) => { for (const e of evs) seen.push(e.type); });
    daemon.on("load_conversation", (cmd, d) => d.reply(cmd, { type: "error", message: "nope" } as Event));
    daemon.on("list_conversations", (cmd, d) => d.reply(cmd, { type: "conversations_list", conversations: [] }));
    client.start();
    await until(() => client.status.value === "ready");
    const list = await client.request({ type: "list_conversations" });
    expect(list.type).toBe("conversations_list");
    expect(seen).toContain("conversations_list");
    await expect(client.request({ type: "load_conversation", convId: "x" })).rejects.toBeInstanceOf(DaemonError);
  });

  test("resolveOn matches uncorrelated acknowledgements (send_message → streaming_started)", async () => {
    const { daemon, client } = await setup();
    daemon.on("send_message", (cmd, d) => {
      const c = cmd as { convId: string; startedAt: number };
      d.push({ type: "streaming_started", convId: c.convId, provider: "anthropic", model: "m", startedAt: c.startedAt });
    });
    client.start();
    await until(() => client.status.value === "ready");
    const e = await client.request({ type: "send_message", convId: "c", text: "hi", startedAt: 42 }, {
      resolveOn: (ev) => ev.type === "streaming_started" && ev.startedAt === 42,
    });
    expect(e.type).toBe("streaming_started");
  });

  test("timeouts reject with RequestTimeoutError", async () => {
    const { client } = await setup();
    client.start();
    await until(() => client.status.value === "ready");
    await expect(client.request({ type: "list_tasks" }, { timeoutMs: 30 })).rejects.toBeInstanceOf(RequestTimeoutError);
  });

  test("channel close fails pending requests, reconnects and re-runs the handshake", async () => {
    const { bridge, daemon, client } = await setup();
    let hooks = 0;
    client.onConnected(() => { hooks += 1; });
    client.start();
    await until(() => client.status.value === "ready");
    const pending = client.request({ type: "list_tasks" });
    daemon.channel!.close("boom");
    await expect(pending).rejects.toBeInstanceOf(ConnectionLostError);
    await until(() => client.status.value === "ready" && daemon.opens === 2);
    expect(hooks).toBe(2);
    expect(client.connections.value).toBe(2);
    void bridge;
  });

  test("SSH drop waits for ssh.state connected, then reconnects immediately", async () => {
    const { bridge, daemon, client } = await setup();
    client.start();
    await until(() => client.status.value === "ready");
    bridge.dropSSH();
    await until(() => client.status.value === "offline");
    await new Promise((r) => setTimeout(r, 50));
    expect(daemon.opens).toBe(1);
    bridge.setSSH({ state: "connected" });
    await until(() => client.status.value === "ready");
    expect(daemon.opens).toBe(2);
  });

  test("a silent daemon fails the liveness probe and the client reconnects", async () => {
    const { daemon, client } = await setup({ idleProbeMs: 2000, probeTimeoutMs: 40 });
    client.start();
    await until(() => client.status.value === "ready");
    daemon.on("ping", () => {}); // stop answering
    const ok = await client.probe(40);
    expect(ok).toBe(false);
    daemon.handlers.delete("ping");
    await until(() => client.status.value === "ready" && daemon.opens === 2, 3000);
  });

  test("unparseable lines are skipped without dropping the connection", async () => {
    const { daemon, client } = await setup();
    const seen: string[] = [];
    client.onEvents((evs) => { for (const e of evs) seen.push(e.type); });
    client.start();
    await until(() => client.status.value === "ready");
    daemon.channel!.push("{not json", "", JSON.stringify({ type: "connectivity_status", online: true, offlineSince: null, nextProbeAt: null }));
    await until(() => seen.includes("connectivity_status"));
    expect(client.status.value).toBe("ready");
  });
});
