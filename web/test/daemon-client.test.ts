import { afterEach, describe, expect, test } from "bun:test";
import { FakeBridge } from "../src/bridge/fake";
import { ConnectionLostError, DaemonClient, DaemonError, RequestTimeoutError, UNPARSED_CLOSE_GRACE_MS } from "../src/daemon/client";
import type { Event } from "../src/daemon/types";
import { FakeDaemon, summary } from "./fake-daemon";
import { tick, until } from "./helpers";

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

  test("sidebar undo acknowledgements are negotiated per channel at bootstrap", async () => {
    const { bridge, daemon, client } = await setup();
    daemon.on("ping", (cmd, d) => d.reply(cmd, { type: "pong", sidebarUndoAck: true }));
    client.start();
    await until(() => client.status.peek() === "ready");
    expect(client.sidebarUndoAck).toBe(true);
    daemon.handlers.delete("ping");
    await client.probe(); // Ordinary status-only pongs omit the capability.
    expect(client.sidebarUndoAck).toBe(true);
    bridge.dropSSH();
    await until(() => client.status.peek() === "offline");
    expect(client.sidebarUndoAck).toBe(false);
    bridge.setSSH({ state: "connected" });
    await until(() => client.connections.peek() === 2);
    expect(client.sidebarUndoAck).toBe(false);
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

  describe("lines split by the shell's framing", () => {
    type Logged = { level: string; message: string; data?: unknown };
    /** A conversations_list of a few hundred KB with multi-byte text, like the real (MB) one. */
    function bigList(): string {
      const conversations = Array.from({ length: 1500 }, (_, i) => summary(`conv-${i}`, { title: `chat ${i} — café 🦊 ${"x".repeat(i % 50)}` }));
      return JSON.stringify({ type: "conversations_list", conversations, folders: [] });
    }
    /** Bytes in uneven chunks, cutting through multi-byte characters. */
    function chunks(bytes: Uint8Array, size = 4093): Uint8Array[] {
      const out: Uint8Array[] = [];
      for (let i = 0; i < bytes.length; i += size) out.push(bytes.subarray(i, i + size));
      return out;
    }
    async function setupLogged() {
      const logs: Logged[] = [];
      const ctx = await setup({ log: (level, message, data) => logs.push({ level, message, data }) });
      const lists: number[] = [];
      ctx.client.onEvents((evs) => { for (const e of evs) if (e.type === "conversations_list") lists.push(e.conversations.length); });
      ctx.client.start();
      await until(() => ctx.client.status.value === "ready");
      return { ...ctx, logs, lists };
    }

    test("a large line arriving in chunks (UTF-8 split across them) parses whole", async () => {
      const { daemon, logs, lists } = await setupLogged();
      const bytes = new TextEncoder().encode(bigList() + "\n" + JSON.stringify({ type: "queue_updated", messages: [] }) + "\n");
      for (const chunk of chunks(bytes)) daemon.channel!.pushBytes(chunk);
      await until(() => lists.includes(1500));
      expect(logs.filter((l) => l.level === "warn")).toEqual([]);
    });

    test("a channel that closes mid-line: the cut-off tail is not reported as a bad line, and the list comes back on reconnect", async () => {
      const { daemon, logs, lists, client } = await setupLogged();
      daemon.on("ping", (cmd, d) => {
        d.reply(cmd, { type: "pong" });
        if (d.opens > 1) d.channel!.pushBytes(bigList() + "\n");
      });
      const bytes = new TextEncoder().encode(bigList() + "\n");
      // The link dies a third of the way into the list: the shell hands the held bytes over, then channel.closed.
      for (const chunk of chunks(bytes.subarray(0, Math.floor(bytes.length / 3)))) daemon.channel!.pushBytes(chunk);
      daemon.channel!.close("connection reset");
      await until(() => client.status.value === "ready" && daemon.opens === 2 && lists.includes(1500));
      expect(logs.filter((l) => l.message === "unparseable daemon line")).toEqual([]);
      expect(logs.find((l) => l.message === "daemon channel closed mid-line")?.data).toMatchObject({ type: "conversations_list" });
    });

    test("a bad line on a channel that stays open is reported with its shape, and the list is asked for again", async () => {
      const { daemon, logs } = await setupLogged();
      const asked = () => daemon.types().filter((t) => t === "list_conversations").length;
      const full = bigList();
      const next = JSON.stringify({ type: "queue_updated", messages: [] });
      // Two messages run together: the first cut short, the second whole.
      daemon.channel!.push(full.slice(0, 5000) + next);
      await until(() => asked() === 1, UNPARSED_CLOSE_GRACE_MS + 1000);
      const warn = logs.find((l) => l.message === "unparseable daemon line");
      expect(warn?.level).toBe("warn");
      expect(warn?.data).toMatchObject({ type: "conversations_list", chars: 5000 + next.length, embedded: 5000 });
    });

    test("a bad line followed by more lines is reported at once, not held for the grace", async () => {
      const { daemon, logs } = await setupLogged();
      daemon.channel!.push(bigList().slice(0, 300), JSON.stringify({ type: "queue_updated", messages: [] }));
      await tick(20);
      expect(logs.some((l) => l.message === "unparseable daemon line")).toBe(true);
    });
  });
});
