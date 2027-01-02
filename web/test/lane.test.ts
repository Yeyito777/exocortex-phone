import { afterEach, describe, expect, test } from "bun:test";
import { constants, createDeflateRaw, type DeflateRaw } from "node:zlib";
import { FakeBridge } from "../src/bridge/fake";
import { DaemonClient } from "../src/daemon/client";
import { LANE_HEAD, LANE_PORT, LaneReader } from "../src/daemon/lane";
import { FakeDaemon } from "./fake-daemon";
import { until } from "./helpers";

/** The server's side of one lane (server/src/lane.ts): its answer, then a deflate stream flushed per batch. */
function lane(out: (chunk: Buffer) => void): { z: DeflateRaw; send(text: string): Promise<void> } {
  const z = createDeflateRaw({ level: 6, memLevel: 9 });
  out(Buffer.from("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\n\r\n"));
  z.on("data", out);
  return { z, send: (text) => new Promise((done) => { z.write(text); z.flush(constants.Z_SYNC_FLUSH, () => done()); }) };
}

describe("LaneReader", () => {
  test("any split of the stream gives the same lines, each batch as soon as it is in", async () => {
    let seed = 7;
    const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
    const batches = Array.from({ length: 60 }, (_, i) => Array.from({ length: 1 + rnd(5) }, () =>
      JSON.stringify({ type: "x", i, text: "à la carte 👍 ".repeat(rnd(i % 7 === 0 ? 4000 : 30)) + Math.random() })));
    const reader = new LaneReader();
    let bytes = Buffer.alloc(0);
    const { send } = lane((chunk) => { bytes = Buffer.concat([bytes, chunk]); });
    for (const batch of batches) {
      await send(batch.join("\n") + "\n");
      const got: string[] = [];
      for (let at = 0; at < bytes.length;) {
        const n = 1 + rnd(3000);
        got.push(...reader.push(bytes.subarray(at, at + n).toString("base64")));
        at += n;
      }
      expect(got).toEqual(batch);
      bytes = Buffer.alloc(0);
    }
  });

  test("a line over several batches comes whole; bytes that are no lane throw", async () => {
    const reader = new LaneReader();
    const got: string[] = [];
    const { send } = lane((chunk) => { got.push(...reader.push(chunk.toString("base64"))); });
    await send('{"type":');
    expect(got).toEqual([]);
    await send('"pong"}\n{"a"');
    expect(got).toEqual(['{"type":"pong"}']);
    expect(() => new LaneReader().push(Buffer.from("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n").toString("base64"))).toThrow("404");
    expect(() => new LaneReader().push(Buffer.from('{"type":"pong"}\n'.repeat(200)).toString("base64"))).toThrow();
  });
});

describe("DaemonClient on the lane", () => {
  let client: DaemonClient | null = null;
  afterEach(() => { client?.stop(); client = null; });

  test("talks over the lane when the server has one; unreadable bytes send it to the daemon's port", async () => {
    const bridge = new FakeBridge();
    await bridge.start();
    const daemon = new FakeDaemon(bridge);
    const ports: number[] = [];
    let wire: ReturnType<typeof lane> | null = null;
    bridge.handlers["channel.open"] = (p: { port: number; framing: string }) => {
      ports.push(p.port);
      if (p.port !== LANE_PORT) return undefined;
      expect(p.framing).toBe("raw");
      return { channelId: "lane1" };
    };
    const written: string[] = [];
    bridge.handlers["channel.write"] = async (p: { channelId: string; data: string }) => {
      if (p.channelId !== "lane1") return undefined;
      // The head goes with the first command, once; the server answers after it.
      wire ??= lane((chunk) => bridge.emit({ type: "channel.data", channelId: "lane1", base64: chunk.toString("base64") }));
      if (!written.length) expect(p.data.startsWith(LANE_HEAD)).toBe(true);
      const commands = written.length ? p.data : p.data.slice(LANE_HEAD.length);
      for (const line of commands.split("\n").filter(Boolean)) {
        const cmd = JSON.parse(line);
        written.push(cmd.type);
        if (cmd.type === "ping") await wire!.send(JSON.stringify({ type: "pong", reqId: cmd.reqId, directSendIds: true }) + "\n");
      }
      return null;
    };
    client = new DaemonClient(bridge, { backoffMs: [5, 10, 20] });
    client.start();
    await until(() => client!.status.peek() === "ready");
    expect(ports).toEqual([LANE_PORT]);
    expect(written).toEqual(["client_capabilities", "ping"]);
    expect(client.directSendIds).toBe(true);
    expect(client.inbound.wire).toBeGreaterThan(0);
    const seen: string[] = [];
    client.onEvents((evs) => { for (const e of evs) seen.push(e.type); });
    await wire!.send('{"type":"ack"}\n{"type":"connectivity_status"}\n');
    await until(() => seen.length === 2);

    bridge.emit({ type: "channel.data", channelId: "lane1", base64: Buffer.from("not deflate at all, whatever it says").toString("base64") });
    await until(() => client!.connections.peek() === 2);
    expect(ports).toEqual([LANE_PORT, 46281]);
    expect(daemon.types()).toContain("ping");
  });

  test("a lane that opens and never answers is given up after the handshake", async () => {
    const bridge = new FakeBridge();
    await bridge.start();
    new FakeDaemon(bridge);
    const ports: number[] = [];
    bridge.handlers["channel.open"] = (p: { port: number }) => { ports.push(p.port); return p.port === LANE_PORT ? { channelId: "dead" } : undefined; };
    bridge.handlers["channel.write"] = (p: { channelId: string }) => (p.channelId === "dead" ? null : undefined);
    client = new DaemonClient(bridge, { backoffMs: [5, 10, 20], handshakeTimeoutMs: 60 });
    client.start();
    await until(() => client!.status.peek() === "ready");
    expect(ports).toEqual([LANE_PORT, 46281]);
  });
});
