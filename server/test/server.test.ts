import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { startServer } from "../src/app.ts";
import { Store } from "../src/store.ts";
import { get, json, post, rawRequest, setCurrent, sha256, tempStateDir, writeRelease } from "./helpers.ts";

let dir: string;
let app: Awaited<ReturnType<typeof startServer>>;
let store: Store;

async function boot(opts: { pollMs?: number; maxReports?: number } = {}) {
  store = new Store(dir, { maxReports: opts.maxReports });
  app = await startServer({ store, hostname: "127.0.0.1", port: 0, pollMs: opts.pollMs ?? 60_000 });
  return app.port;
}

beforeEach(async () => {
  dir = await tempStateDir();
});

afterEach(async () => {
  app?.stop();
  await rm(dir, { recursive: true, force: true });
});

function expectWireRules(r: Awaited<ReturnType<typeof get>>) {
  expect(r.headers.get("connection")).toBe("close");
  expect(r.headers.get("content-length")).toBe(String(r.body.length));
  expect(r.headers.has("transfer-encoding")).toBe(false);
  expect(r.closedByServer).toBe(true);
}

describe("wire format", () => {
  test("every response has Content-Length, Connection: close, and the server closes", async () => {
    const port = await boot();
    await writeRelease(dir, "v1", { "index.html": "<p>1</p>" }, { current: true });
    await store.refresh();
    const m = json(await get(port, "/v1/current"));
    for (const path of ["/v1/health", "/v1/current", "/v1/releases", "/v1/reports", "/nope", `/v1/objects/${m.files[0].sha256}`]) {
      expectWireRules(await get(port, path));
    }
    const w = await get(port, "/v1/wait?have=v1&timeout=0");
    expect(w.status).toBe(204);
    expectWireRules(w);
  });

  test("bad request line → 400 and close", async () => {
    const port = await boot();
    const r = await rawRequest(port, "garbage\r\n\r\n");
    expect(r.status).toBe(400);
    expectWireRules(r);
  });

  test("chunked request bodies are refused", async () => {
    const port = await boot();
    const r = await rawRequest(port, "POST /v1/report HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n");
    expect(r.status).toBe(411);
  });

  test("request split across many tiny writes", async () => {
    const port = await boot();
    const r = await new Promise<string>((resolve) => {
      let out = "";
      const req = "GET /v1/health HTTP/1.1\r\nHost: x\r\n\r\n";
      Bun.connect({
        hostname: "127.0.0.1",
        port,
        socket: {
          async open(s) {
            for (const ch of req) {
              s.write(ch);
              await Bun.sleep(1);
            }
          },
          data(_s, d) {
            out += d.toString();
          },
          close() {
            resolve(out);
          },
        },
      });
    });
    expect(r.startsWith("HTTP/1.1 200 OK")).toBe(true);
  });
});

describe("releases", () => {
  test("no current release → 404", async () => {
    const port = await boot();
    expect((await get(port, "/v1/current")).status).toBe(404);
    expect(json(await get(port, "/v1/health"))).toMatchObject({ ok: true, current: null });
  });

  test("current, releases newest first", async () => {
    await writeRelease(dir, "20261017.100000-aaaaaaa", { "index.html": "a" });
    await writeRelease(dir, "20261017.120000-ccccccc", { "index.html": "c" });
    await writeRelease(dir, "20261017.110000-bbbbbbb", { "index.html": "b" }, { current: true });
    const port = await boot();
    const cur = json(await get(port, "/v1/current"));
    expect(cur.version).toBe("20261017.110000-bbbbbbb");
    expect(cur.schema).toBe(1);
    const rel = json(await get(port, "/v1/releases"));
    expect(rel.map((m: any) => m.version)).toEqual([
      "20261017.120000-ccccccc",
      "20261017.110000-bbbbbbb",
      "20261017.100000-aaaaaaa",
    ]);
  });

  test("current.json pointing at a missing release keeps serving the previous one", async () => {
    await writeRelease(dir, "v1", { "index.html": "1" }, { current: true });
    const port = await boot();
    await setCurrent(dir, "missing");
    await store.refresh();
    expect(json(await get(port, "/v1/current")).version).toBe("v1");
  });
});

describe("objects", () => {
  test("serves bytes by hash; validates hex; 404 when absent", async () => {
    const content = "<!doctype html><title>x</title>";
    await writeRelease(dir, "v1", { "index.html": content }, { current: true });
    const port = await boot();
    const r = await get(port, `/v1/objects/${sha256(content)}`);
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("application/octet-stream");
    expect(new TextDecoder().decode(r.body)).toBe(content);
    expect((await get(port, "/v1/objects/..%2Fcurrent.json")).status).toBe(400);
    expect((await get(port, `/v1/objects/${"A".repeat(64)}`)).status).toBe(400);
    expect((await get(port, `/v1/objects/${"0".repeat(64)}`)).status).toBe(404);
  });

  test("large object is fully delivered (backpressure path)", async () => {
    const big = "x".repeat(8 * 1024 * 1024);
    await writeRelease(dir, "v1", { "big.js": big }, { current: true });
    const port = await boot();
    const r = await get(port, `/v1/objects/${sha256(big)}`);
    expect(r.body.length).toBe(big.length);
    expect(sha256(r.body)).toBe(sha256(big));
  });
});

describe("wait", () => {
  test("returns immediately when have differs", async () => {
    await writeRelease(dir, "v1", { "index.html": "1" }, { current: true });
    const port = await boot();
    const r = await get(port, "/v1/wait?have=v0&timeout=30");
    expect(r.status).toBe(200);
    expect(json(r).version).toBe("v1");
    expect(r.ms).toBeLessThan(1000);
  });

  test("204 at timeout", async () => {
    await writeRelease(dir, "v1", { "index.html": "1" }, { current: true });
    const port = await boot();
    const r = await get(port, "/v1/wait?have=v1&timeout=1");
    expect(r.status).toBe(204);
    expect(r.ms).toBeGreaterThan(900);
    expect(r.ms).toBeLessThan(3000);
  });

  test("timeout is clamped to 55 s", async () => {
    await writeRelease(dir, "v1", { "index.html": "1" }, { current: true });
    const port = await boot();
    const pending = get(port, "/v1/wait?have=v1&timeout=9999", { timeoutMs: 1500 }).catch(() => "pending");
    expect(await pending).toBe("pending");
  });

  test("wakes immediately via fs watch when current.json is replaced (no polling)", async () => {
    await writeRelease(dir, "v1", { "index.html": "1" }, { current: true });
    await writeRelease(dir, "v2", { "index.html": "2" });
    const port = await boot({ pollMs: 60_000 });
    const pending = get(port, "/v1/wait?have=v1&timeout=30");
    await Bun.sleep(200);
    const t0 = performance.now();
    await setCurrent(dir, "v2");
    const r = await pending;
    expect(r.status).toBe(200);
    expect(json(r).version).toBe("v2");
    expect(performance.now() - t0).toBeLessThan(500);
  });

  test("fallback poll catches changes when the watcher is gone", async () => {
    await writeRelease(dir, "v1", { "index.html": "1" }, { current: true });
    await writeRelease(dir, "v2", { "index.html": "2" });
    const port = await boot({ pollMs: 100 });
    (store as any).watcher.close();
    const pending = get(port, "/v1/wait?have=v1&timeout=30");
    await Bun.sleep(100);
    await setCurrent(dir, "v2");
    const r = await pending;
    expect(json(r).version).toBe("v2");
    expect(r.ms).toBeLessThan(1500);
  });

  test("waits with no current release until one is published", async () => {
    const port = await boot();
    const pending = get(port, "/v1/wait?timeout=30");
    await Bun.sleep(100);
    await writeRelease(dir, "v1", { "index.html": "1" }, { current: true });
    expect(json(await pending).version).toBe("v1");
  });

  test("rollback (current goes to an older version) also wakes", async () => {
    await writeRelease(dir, "v1", { "index.html": "1" });
    await writeRelease(dir, "v2", { "index.html": "2" }, { current: true });
    const port = await boot();
    const pending = get(port, "/v1/wait?have=v2&timeout=30");
    await Bun.sleep(100);
    await setCurrent(dir, "v1");
    expect(json(await pending).version).toBe("v1");
  });

  test("500 concurrent long-polls all wake; disconnects drop their waiters", async () => {
    await writeRelease(dir, "v1", { "index.html": "1" }, { current: true });
    await writeRelease(dir, "v2", { "index.html": "2" });
    const port = await boot();
    const polls = Array.from({ length: 500 }, () => get(port, "/v1/wait?have=v1&timeout=30", { timeoutMs: 20_000 }));
    // A client that gives up mid-poll.
    const quitter = await Bun.connect({
      hostname: "127.0.0.1",
      port,
      socket: { data() {} },
    });
    quitter.write("GET /v1/wait?have=v1&timeout=30 HTTP/1.1\r\nHost: x\r\n\r\n");
    for (let i = 0; i < 100 && store.waiterCount() < 501; i++) await Bun.sleep(20);
    expect(store.waiterCount()).toBe(501);
    quitter.terminate(); // half-close alone keeps the poll alive (see next test)
    for (let i = 0; i < 100 && store.waiterCount() > 500; i++) await Bun.sleep(20);
    expect(store.waiterCount()).toBe(500);
    await setCurrent(dir, "v2");
    const results = await Promise.all(polls);
    expect(results.every((r) => r.status === 200 && json(r).version === "v2")).toBe(true);
    expect(store.waiterCount()).toBe(0);
  });

  test("a client that half-closes its write side still gets the long-poll reply", async () => {
    await writeRelease(dir, "v1", { "index.html": "1" }, { current: true });
    await writeRelease(dir, "v2", { "index.html": "2" });
    const port = await boot();
    const pending = get(port, "/v1/wait?have=v1&timeout=30", { halfClose: true });
    await Bun.sleep(150);
    await setCurrent(dir, "v2");
    expect(json(await pending).version).toBe("v2");
  });
});

describe("reports", () => {
  const report = (i: number, extra = {}) => ({
    at: new Date().toISOString(),
    device: "iPhone",
    shellBuild: 1,
    bundleVersion: `v${i}`,
    event: "booted",
    ...extra,
  });

  test("POST stores, GET returns newest first with receivedAt", async () => {
    const port = await boot();
    for (let i = 0; i < 3; i++) expect((await post(port, "/v1/report", JSON.stringify(report(i)))).status).toBe(200);
    const batch = await post(port, "/v1/report", JSON.stringify([report(3, { event: "log" }), report(4, { event: "js_error" })]));
    expect(json(batch)).toEqual({ ok: true, accepted: 2 });
    const r = json(await get(port, "/v1/reports?n=2"));
    expect(r.map((x: any) => x.bundleVersion)).toEqual(["v4", "v3"]);
    expect(typeof r[0].receivedAt).toBe("string");
    const lines = (await readFile(join(dir, "reports.jsonl"), "utf8")).trim().split("\n");
    expect(lines.length).toBe(5);
  });

  test("validation", async () => {
    const port = await boot();
    expect((await post(port, "/v1/report", "{not json")).status).toBe(400);
    expect((await post(port, "/v1/report", "[]")).status).toBe(400);
    expect((await post(port, "/v1/report", "42")).status).toBe(400);
    expect((await post(port, "/v1/report", JSON.stringify({ at: "x" }))).status).toBe(400);
    expect((await post(port, "/v1/report", "")).status).toBe(400);
    const huge = JSON.stringify(report(0, { message: "x".repeat(70 * 1024) }));
    expect((await post(port, "/v1/report", huge)).status).toBe(413);
    expect((await get(port, "/v1/report")).status).toBe(405);
    expect(json(await get(port, "/v1/reports"))).toEqual([]);
  });

  test("bounded: file is compacted to the newest maxReports", async () => {
    const port = await boot({ maxReports: 10 });
    for (let i = 0; i < 30; i++) await post(port, "/v1/report", JSON.stringify(report(i)));
    const lines = (await readFile(join(dir, "reports.jsonl"), "utf8")).trim().split("\n");
    expect(lines.length).toBeLessThanOrEqual(11);
    expect(JSON.parse(lines.at(-1)!).bundleVersion).toBe("v29");
    const r = json(await get(port, "/v1/reports?n=1000"));
    expect(r.length).toBe(10);
    expect(r[0].bundleVersion).toBe("v29");
    // Survives restart.
    app.stop();
    const port2 = await boot({ maxReports: 10 });
    expect(json(await get(port2, "/v1/reports?n=3")).map((x: any) => x.bundleVersion)).toEqual(["v29", "v28", "v27"]);
  });
});
