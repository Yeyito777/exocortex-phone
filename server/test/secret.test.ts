import { afterEach, expect, test } from "bun:test";
import { chmod, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { startServer } from "../src/app.ts";
import { commandSecretSaver, type SecretSaver } from "../src/secret.ts";
import { Store } from "../src/store.ts";
import { rawRequest, tempStateDir } from "./helpers.ts";

let stop: (() => void) | undefined;
let dir = "";
afterEach(async () => { stop?.(); stop = undefined; if (dir) await rm(dir, { recursive: true, force: true }); });

async function start(saveSecret?: SecretSaver): Promise<(method: string, name: string, body: string) => Promise<number>> {
  dir = await tempStateDir();
  const app = await startServer({ store: new Store(dir), port: 0, ...(saveSecret ? { saveSecret } : {}) });
  stop = app.stop;
  return async (method, name, body) =>
    (await rawRequest(app.port, `${method} /v1/secret/${name} HTTP/1.1\r\nHost: x\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`)).status;
}

test("a secret reaches the command on stdin, never in its arguments", async () => {
  const bin = join(await tempStateDir(), "fake-secrets");
  await writeFile(bin, `#!/bin/sh\n[ "$2" = TAKEN ] && { echo "secret already exists: TAKEN" >&2; exit 1; }\n[ "$2" = BROKEN ] && exit 1\necho "$@" > ${bin}.args; cat > ${bin}.value\n`);
  await chmod(bin, 0o755);
  const send = await start(commandSecretSaver([bin]));
  expect(await send("PUT", "MY_KEY", 'pä"$ss`')).toBe(200);
  expect(await readFile(`${bin}.args`, "utf8")).toBe("add MY_KEY --stdin\n");
  expect(await readFile(`${bin}.value`, "utf8")).toBe('pä"$ss`');
  expect(await send("PUT", "MY_KEY?replace=1", "new")).toBe(200);
  expect(await readFile(`${bin}.args`, "utf8")).toBe("add MY_KEY --stdin --replace\n");
  expect(await send("PUT", "TAKEN", "x")).toBe(409);
  expect(await send("PUT", "BROKEN", "x")).toBe(500);
});

test("bad requests never run the command", async () => {
  let runs = 0;
  const send = await start(async () => { runs++; return "saved"; });
  expect(await send("PUT", "lower", "x")).toBe(400);
  expect(await send("PUT", "--help", "x")).toBe(400);
  expect(await send("PUT", "MY_KEY", "")).toBe(400);
  expect(await send("GET", "MY_KEY", "")).toBe(405);
  expect(runs).toBe(0);
});

test("without a command the route is off", async () => {
  expect(await (await start())("PUT", "MY_KEY", "x")).toBe(503);
});
