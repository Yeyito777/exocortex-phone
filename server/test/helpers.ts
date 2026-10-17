import { mkdtemp, mkdir, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";

export type RawResponse = {
  status: number;
  headers: Map<string, string>;
  rawHead: string;
  body: Uint8Array;
  /** Server closed the connection after the response. */
  closedByServer: boolean;
  ms: number;
};

/** Send raw bytes over a fresh TCP connection and read until the server closes it. */
export function rawRequest(
  port: number,
  request: string | Uint8Array,
  opts: { halfClose?: boolean; timeoutMs?: number } = {},
): Promise<RawResponse> {
  const t0 = performance.now();
  return new Promise((resolve, reject) => {
    const chunks: Uint8Array[] = [];
    let closedByServer = false;
    const timer = setTimeout(() => reject(new Error("raw request timed out (server never closed)")), opts.timeoutMs ?? 10_000);
    Bun.connect({
      hostname: "127.0.0.1",
      port,
      allowHalfOpen: true,
      socket: {
        open(s) {
          s.write(request);
          if (opts.halfClose) s.shutdown();
        },
        data(_s, d) {
          chunks.push(new Uint8Array(d));
        },
        end(s) {
          closedByServer = true;
          s.end();
        },
        close() {
          clearTimeout(timer);
          const all = Buffer.concat(chunks);
          const sep = all.indexOf("\r\n\r\n");
          if (sep < 0) return reject(new Error(`no response head: ${all.toString()}`));
          const rawHead = all.subarray(0, sep).toString("latin1");
          const [statusLine, ...lines] = rawHead.split("\r\n");
          const headers = new Map<string, string>();
          for (const l of lines) {
            const i = l.indexOf(":");
            headers.set(l.slice(0, i).trim().toLowerCase(), l.slice(i + 1).trim());
          }
          resolve({
            status: Number(statusLine!.split(" ")[1]),
            headers,
            rawHead,
            body: new Uint8Array(all.subarray(sep + 4)),
            closedByServer,
            ms: performance.now() - t0,
          });
        },
        error(_s, err) {
          clearTimeout(timer);
          reject(err);
        },
      },
    }).catch(reject);
  });
}

export function get(port: number, path: string, opts?: { halfClose?: boolean; timeoutMs?: number }) {
  return rawRequest(port, `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n`, opts);
}

export function post(port: number, path: string, body: string | Uint8Array, extraHeaders = "") {
  const bytes = typeof body === "string" ? new TextEncoder().encode(body) : body;
  const head = `POST ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: ${bytes.length}\r\n${extraHeaders}\r\n`;
  return rawRequest(port, Buffer.concat([Buffer.from(head, "latin1"), Buffer.from(bytes)]));
}

export const json = (r: RawResponse) => JSON.parse(new TextDecoder().decode(r.body));

export function sha256(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

export async function tempStateDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "exo-phone-test-"));
}

/** Write a release straight into a state dir (bypassing publish.ts). */
export async function writeRelease(dir: string, version: string, files: Record<string, string>, opts: { current?: boolean } = {}) {
  await mkdir(join(dir, "objects"), { recursive: true });
  await mkdir(join(dir, "releases"), { recursive: true });
  const entries = [];
  for (const [path, content] of Object.entries(files)) {
    const h = sha256(content);
    await writeFile(join(dir, "objects", h), content);
    entries.push({ path, sha256: h, size: Buffer.byteLength(content) });
  }
  const manifest = {
    schema: 1,
    version,
    createdAt: new Date().toISOString(),
    minShellBuild: 1,
    applyImmediately: false,
    notes: `test ${version}`,
    entry: "index.html",
    files: entries,
  };
  await writeFile(join(dir, "releases", `${version}.json`), JSON.stringify(manifest, null, 2));
  if (opts.current) await setCurrent(dir, version);
  return manifest;
}

export async function setCurrent(dir: string, version: string) {
  const tmp = join(dir, `.current.json.tmp.${process.pid}`);
  await writeFile(tmp, JSON.stringify({ version }) + "\n");
  await rename(tmp, join(dir, "current.json"));
}
