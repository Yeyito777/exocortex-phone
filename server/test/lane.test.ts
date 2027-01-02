import { afterEach, describe, expect, test } from "bun:test";
import { connect, createServer, type Server, type Socket } from "node:net";
import { constants, createInflateRaw } from "node:zlib";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer } from "../src/app.ts";
import { ChatFirst } from "../src/lane.ts";
import { Store } from "../src/store.ts";

const list = '{"type":"conversations_list","conversations":[{"id":"c1"}]}';
const loaded = (reqId: string) => `{"type":"conversation_loaded","convId":"c1","reqId":"${reqId}"}`;
const ask = (reqId: string) => `{"type":"load_conversation","reqId":"${reqId}","convId":"c1"}`;

describe("the chat goes before the conversation list", () => {
  const run = () => {
    const out: string[] = [];
    return { out, order: new ChatFirst((lines) => out.push(...lines)) };
  };

  test("asked for before the list: the load overtakes the list and what followed it", () => {
    const { out, order } = run();
    order.up(ask("r1"));
    for (const l of [list, '{"type":"queue_updated","messages":[{"convId":"c1"}]}', '{"type":"conversation_updated","convId":"c1"}']) order.down(l);
    expect(order.waiting).toBe(true);
    expect(out).toEqual([]);
    order.down(loaded("r1"));
    order.down('{"type":"pong"}');
    expect(out.map((l) => JSON.parse(l).type)).toEqual(["conversation_loaded", "conversations_list", "queue_updated", "conversation_updated", "pong"]);
  });

  test("an event of that chat ends the wait, in the daemon's order", () => {
    const { out, order } = run();
    order.up(ask("r1"));
    for (const l of [list, '{"type":"text_chunk","convId":"c1","text":"a"}', loaded("r1")]) order.down(l);
    expect(out.map((l) => JSON.parse(l).type)).toEqual(["conversations_list", "text_chunk", "conversation_loaded"]);
  });

  test("nothing waits without a chat asked for, once it is in, or for a later list", () => {
    const { out, order } = run();
    order.down(list);
    expect(out.length).toBe(1);
    order.up(ask("r2"));
    order.down(list);
    expect(out.length).toBe(2);
    const second = run();
    second.order.up(ask("r1"));
    second.order.down(loaded("r1"));
    second.order.down(list);
    expect(second.out.length).toBe(2);
  });

  test("the caller's deadline lets the list go", () => {
    const { out, order } = run();
    order.up(ask("r1"));
    order.down(list);
    order.release();
    expect(out).toEqual([list]);
    expect(order.waiting).toBe(false);
  });
});

describe("the lane", () => {
  const open: { stop(): void }[] = [];
  afterEach(() => { for (const o of open.splice(0)) o.stop(); });

  type Lane = { port: number };
  async function laneTo(port: number): Promise<Lane> {
    const dir = mkdtempSync(join(tmpdir(), "exo-lane-"));
    const app = await startServer({ store: new Store(dir), port: 0, laneTo: { host: "127.0.0.1", port } });
    open.push(app, { stop: () => rmSync(dir, { recursive: true, force: true }) });
    return app;
  }

  async function rig(onLine: (line: string, daemon: Socket) => void): Promise<{ lane: Lane; daemons: Socket[] }> {
    const daemons: Socket[] = [];
    const server: Server = createServer((s) => {
      daemons.push(s);
      let buf = "";
      s.setEncoding("utf8");
      s.on("data", (d: string) => { buf += d; let i; while ((i = buf.indexOf("\n")) >= 0) { onLine(buf.slice(0, i), s); buf = buf.slice(i + 1); } });
      s.on("error", () => {});
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const lane = await laneTo((server.address() as { port: number }).port);
    open.push({ stop: () => { server.close(); for (const d of daemons) d.destroy(); } });
    return { lane, daemons };
  }

  const HEAD = "GET /v1/lane HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: exocortex-lane\r\n\r\n";
  /** Writes its first command together with the head, as the phone does. */
  function phone(lane: Lane, first = "") {
    const socket = connect(lane.port, "127.0.0.1");
    socket.write(HEAD + first);
    let head = Buffer.alloc(0);
    let status = "";
    const inflate = createInflateRaw();
    let text = "";
    let wire = 0;
    const decoder = new TextDecoder();
    inflate.on("data", (d: Buffer) => { text += decoder.decode(d, { stream: true }); });
    socket.on("data", (d: Buffer) => {
      wire += d.length;
      if (!status) {
        head = Buffer.concat([head, d]);
        const end = head.indexOf("\r\n\r\n");
        if (end < 0) return;
        status = head.subarray(0, head.indexOf("\r\n")).toString();
        d = head.subarray(end + 4);
      }
      if (d.length && status.includes(" 101 ")) { inflate.write(d); inflate.flush(constants.Z_SYNC_FLUSH); }
    });
    const until = async (done: () => boolean) => { for (let i = 0; i < 400 && !done(); i++) await Bun.sleep(5); };
    return { socket, until, get status() { return status; }, get text() { return text; }, get wire() { return wire; }, closed: new Promise<void>((r) => socket.on("close", () => r())) };
  }

  test("carries lines both ways, whole and compressed, and each batch at once", async () => {
    const rows = Array.from({ length: 4000 }, (_, i) => ({ id: `conv-${i}`, title: `Chat número ${i} ✓`, model: "m", provider: "p", unread: false }));
    const big = JSON.stringify({ type: "history_updated", rows });
    const { lane } = await rig((line, s) => { s.write(JSON.parse(line).type === "ping" ? '{"type":"pong"}\n' : `${big}\n`); });
    const p = phone(lane, '{"type":"ping"}\n');
    await p.until(() => p.text.length > 0);
    expect(p.status).toBe("HTTP/1.1 101 Switching Protocols");
    expect(p.text).toBe('{"type":"pong"}\n');
    p.socket.write('{"type":"more"}\n');
    await p.until(() => p.text.endsWith("]}\n"));
    expect(p.text).toBe(`{"type":"pong"}\n${big}\n`);
    expect(p.wire).toBeLessThan(Buffer.byteLength(big) / 5);
    p.socket.destroy();
  });

  test("the daemon going away closes the phone's side after its last line, and the phone's leaving closes the daemon's", async () => {
    const { lane, daemons } = await rig((_line, s) => { s.end('{"type":"bye"}\n'); });
    const p = phone(lane);
    p.socket.write('{"type":"x"}\n');
    await p.closed;
    expect(p.text).toBe('{"type":"bye"}\n');
    const q = phone(lane);
    await q.until(() => daemons.length === 2);
    const gone = new Promise<void>((r) => daemons[1]!.on("close", () => r()));
    q.socket.destroy();
    await gone;
  });

  test("a list waiting for a chat that never comes goes after the deadline", async () => {
    const { lane } = await rig((_line, s) => { s.write(`${list}\n`); });
    const p = phone(lane);
    const t0 = performance.now();
    p.socket.write(`${ask("r1")}\n`);
    await p.until(() => p.text.length > 0);
    await Bun.sleep(0);
    for (let i = 0; i < 400 && !p.text; i++) await Bun.sleep(10);
    expect(p.text).toBe(`${list}\n`);
    expect(performance.now() - t0).toBeGreaterThan(2000);
    p.socket.destroy();
  }, 10_000);

  test("a slow reader gets everything, and what it sends meanwhile arrives", async () => {
    const line = JSON.stringify({ type: "x", noise: Array.from({ length: 60_000 }, () => Math.random().toString(36)).join("") });
    const got: string[] = [];
    const { lane } = await rig((l, s) => { got.push(l); if (l === '{"type":"go"}') for (let i = 0; i < 20; i++) s.write(`${line}\n`); });
    const p = phone(lane, '{"type":"go"}\n');
    await p.until(() => p.text.length > 0);
    p.socket.pause();
    p.socket.write(`{"type":"big","data":"${"y".repeat(3_000_000)}"}\n`);
    await p.until(() => got.length === 2);
    expect(got[1]!.length).toBeGreaterThan(3_000_000);
    p.socket.resume();
    await p.until(() => p.text.length === 20 * (line.length + 1));
    expect(p.text).toBe(`${line}\n`.repeat(20));
    p.socket.destroy();
  }, 20_000);

  test("a server with no daemon to offer answers 404", async () => {
    const dir = mkdtempSync(join(tmpdir(), "exo-lane-"));
    const app = await startServer({ store: new Store(dir), port: 0 });
    open.push(app, { stop: () => rmSync(dir, { recursive: true, force: true }) });
    const p = phone(app);
    await p.closed;
    expect(p.status).toBe("HTTP/1.1 404 Not Found");
  });

  test("without a daemon the phone's side closes", async () => {
    const lane = await laneTo(1);
    const p = phone(lane);
    await p.closed;
    expect(p.text).toBe("");
  });
});
