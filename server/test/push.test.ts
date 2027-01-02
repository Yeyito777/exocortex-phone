import { afterEach, expect, test } from "bun:test";
import { createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { rm } from "node:fs/promises";
import { createServer, type Http2Server, type IncomingHttpHeaders } from "node:http2";
import type { AddressInfo } from "node:net";
import { startServer } from "../src/app.ts";
import { plainText } from "../../web/src/util/plain-text.ts";
import { apnsToken, payload, pushAll, PushDevices, type PushDevice } from "../src/push.ts";
import { Store } from "../src/store.ts";
import { rawRequest, tempStateDir } from "./helpers.ts";

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const f of cleanup.splice(0).reverse()) await f(); });

const TOKEN = "ab".repeat(32);
const phone = (over: Partial<PushDevice> = {}) => ({ token: TOKEN, environment: "production", device: "phone", ...over });

async function devices(): Promise<PushDevices> {
  const dir = await tempStateDir();
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  return new PushDevices(dir);
}

function testKey() {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  return { key: { p8: privateKey.export({ type: "pkcs8", format: "pem" }) as string, keyId: "KEY", teamId: "TEAM" }, publicKey };
}

/** A stand-in for Apple: answers by token. */
async function apple(answer: (token: string) => { status: number; reason?: string }) {
  const seen: { headers: IncomingHttpHeaders; body: any }[] = [];
  const server: Http2Server = createServer((req, res) => {
    let text = "";
    req.on("data", (c) => { text += c; });
    req.on("end", () => {
      seen.push({ headers: req.headers, body: JSON.parse(text) });
      const { status, reason } = answer(String(req.headers[":path"]).split("/").pop()!);
      res.writeHead(status);
      res.end(reason ? JSON.stringify({ reason }) : undefined);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => server.close());
  return { seen, host: () => `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

test("a phone has one token; a new one replaces it, and only real ones are kept", async () => {
  const d = await devices();
  expect(await d.register(phone())).toBe(true);
  expect(await d.register(phone({ token: "cd".repeat(32) }))).toBe(true);
  expect(d.list().map((x) => x.token)).toEqual(["cd".repeat(32)]);
  expect(await d.register(phone({ token: "nope" }))).toBe(false);
  expect(await d.register(null)).toBe(false);
  await d.remove((x) => x.device === "phone");
  expect(d.list()).toEqual([]);
});

test("the message goes to Apple as the phone shows it, signed with the key", async () => {
  const d = await devices();
  await d.register(phone());
  const a = await apple(() => ({ status: 200 }));
  const { key, publicKey } = testKey();
  expect(await pushAll(d, { convId: "c1", title: "paramount", text: "**Gym** at [6pm](https://x.y)" }, key, a.host)).toEqual({ sent: 1, errors: [] });
  const { headers, body } = a.seen[0]!;
  expect(headers[":path"]).toBe(`/3/device/${TOKEN}`);
  expect(headers["apns-push-type"]).toBe("alert");
  expect(body.aps.alert).toEqual({ title: "paramount", body: "Gym at 6pm" });
  expect(body).toMatchObject({ convId: "c1", aps: { "thread-id": "c1", category: "message" } });
  const [head, claims, signature] = String(headers.authorization).replace("bearer ", "").split(".");
  expect(JSON.parse(Buffer.from(head!, "base64url").toString())).toEqual({ alg: "ES256", kid: "KEY" });
  expect(verify("sha256", Buffer.from(`${head}.${claims}`), { key: createPublicKey(publicKey.export({ type: "spki", format: "pem" })), dsaEncoding: "ieee-p1363" }, Buffer.from(signature!, "base64url"))).toBe(true);
});

test("a token Apple no longer knows is dropped, any other failure keeps it", async () => {
  const d = await devices();
  await d.register(phone({ device: "old" }));
  await d.register(phone({ token: "cd".repeat(32), device: "busy" }));
  const a = await apple((t) => (t === TOKEN ? { status: 410, reason: "Unregistered" } : { status: 503, reason: "Shutdown" }));
  const r = await pushAll(d, { convId: "c", title: "t", text: "x" }, testKey().key, a.host);
  expect(r.sent).toBe(0);
  expect(r.errors.sort()).toEqual(["410 Unregistered", "503 Shutdown"]);
  expect(d.list().map((x) => x.device)).toEqual(["busy"]);
});

test("long messages fit what Apple takes", () => {
  const big = payload({ convId: "c".repeat(20), title: "t", text: "señal 🎧 ".repeat(2000) });
  expect(Buffer.byteLength(JSON.stringify(big))).toBeLessThan(4096);
  expect((payload({ convId: "c", title: "t", text: "", files: 2 }) as any).aps.alert.body).toBe("2 files");
});

test("markdown reads as words", () => {
  expect(plainText("## Today\n- **MAT137** due *tonight*\n- run `git pull`\n\n\n> quoted\n2 * 3 * 4")).toBe("Today\n• MAT137 due tonight\n• run git pull\n\nquoted\n2 * 3 * 4");
});

test("apnsToken needs a real key", () => {
  expect(() => apnsToken({ p8: "no", keyId: "a", teamId: "b" })).toThrow();
});

test("the phone registers over the server, and a typed reply reaches its chat once per id", async () => {
  const dir = await tempStateDir();
  const queued: unknown[] = [];
  let fail = true;
  const app = await startServer({ store: new Store(dir), port: 0, push: new PushDevices(dir), daemon: { queue: async (m) => { if (fail) throw new Error("down"); queued.push(m); } } });
  cleanup.push(() => rm(dir, { recursive: true, force: true }), app.stop);
  const send = async (method: string, path: string, body = "") =>
    (await rawRequest(app.port, `${method} ${path} HTTP/1.1\r\nHost: x\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`)).status;
  expect(await send("PUT", "/v1/push/device", JSON.stringify(phone()))).toBe(200);
  expect(new PushDevices(dir).list()).toHaveLength(1);
  expect(await send("PUT", "/v1/push/device", "{")).toBe(400);
  expect(await send("DELETE", "/v1/push/device?device=phone")).toBe(200);
  expect(new PushDevices(dir).list()).toHaveLength(0);

  expect(await send("PUT", "/v1/reply/r1?conv=c-1", "yes, book it")).toBe(502);
  fail = false;
  expect(await send("PUT", "/v1/reply/r1?conv=c-1", "yes, book it")).toBe(200);
  expect(queued).toEqual([{ queueId: "push-reply-r1", convId: "c-1", text: "yes, book it", read: true }]);
  expect(await send("PUT", "/v1/reply/r1?conv=../x", "yes")).toBe(400);
  expect(await send("PUT", "/v1/reply/r1?conv=c-1", "  ")).toBe(400);
});
