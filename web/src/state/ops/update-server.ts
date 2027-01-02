/**
 * Read-only queries to the hot-update server on whale (127.0.0.1:46283,
 * docs/UPDATES.md) over a raw SSH channel: one HTTP/1.1 GET per channel, the
 * server closes after the response. Used for the release history (notes) and
 * recent device reports on the diagnostics screens.
 */
import type { Bridge } from "../../bridge/types";

export const UPDATE_SERVER_PORT = 46283;

export interface ReleaseInfo {
  version: string;
  createdAt: string;
  notes?: string;
  applyImmediately?: boolean;
  minShellBuild?: number;
  files?: number;
}

export interface DeviceReport {
  at: string;
  event: string;
  bundleVersion?: string;
  message?: string;
  device?: string;
  deviceId?: string;
  shellBuild?: number;
}

function decodeBase64(b64: string): Uint8Array {
  const fast = (Uint8Array as unknown as { fromBase64?: (s: string) => Uint8Array }).fromBase64;
  if (fast) return fast(b64);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Split a raw HTTP/1.1 response (Content-Length bodies, never chunked). */
export function parseHttpResponse(bytes: Uint8Array): { status: number; body: string } {
  const text = new TextDecoder().decode(bytes);
  const sep = text.indexOf("\r\n\r\n");
  if (sep < 0) throw new Error("Malformed response from the update server.");
  const status = Number(/^HTTP\/1\.[01] (\d{3})/.exec(text)?.[1] ?? 0);
  return { status, body: text.slice(sep + 4) };
}

/** The same for a binary body. */
export function parseHttpBytes(bytes: Uint8Array): { status: number; body: Uint8Array } {
  let sep = -1;
  for (let i = 0; i + 3 < bytes.length; i++) {
    if (bytes[i] === 13 && bytes[i + 1] === 10 && bytes[i + 2] === 13 && bytes[i + 3] === 10) { sep = i; break; }
  }
  if (sep < 0) throw new Error("Malformed response from the update server.");
  const status = Number(/^HTTP\/1\.[01] (\d{3})/.exec(new TextDecoder().decode(bytes.subarray(0, sep)))?.[1] ?? 0);
  return { status, body: bytes.subarray(sep + 4) };
}

export async function httpGet(bridge: Bridge, path: string, timeoutMs = 15_000): Promise<{ status: number; body: string }> {
  return parseHttpResponse(await httpRaw(bridge, path, timeoutMs));
}

export async function httpGetBytes(bridge: Bridge, path: string, timeoutMs = 60_000): Promise<{ status: number; body: Uint8Array }> {
  return parseHttpBytes(await httpRaw(bridge, path, timeoutMs));
}

/** The whole response, head and all. */
async function httpRaw(bridge: Bridge, path: string, timeoutMs: number, method = "GET", body?: string): Promise<Uint8Array> {
  const { channelId } = await bridge.call("channel.open", { port: UPDATE_SERVER_PORT, framing: "raw" });
  const chunks: Uint8Array[] = [];
  return new Promise<Uint8Array>((resolve, reject) => {
    let done = false;
    const finish = (err?: Error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      offData();
      offClosed();
      if (err) { bridge.send("channel.close", { channelId }); reject(err); return; }
      const total = chunks.reduce((n, c) => n + c.length, 0);
      const all = new Uint8Array(total);
      let o = 0;
      for (const c of chunks) { all.set(c, o); o += c.length; }
      resolve(all);
    };
    const timer = setTimeout(() => finish(new Error("The update server did not answer.")), timeoutMs);
    const offData = bridge.on("channel.data", (e) => { if (e.channelId === channelId) chunks.push(decodeBase64(e.base64)); });
    const offClosed = bridge.on("channel.closed", (e) => { if (e.channelId === channelId) finish(chunks.length ? undefined : new Error(e.error ?? "The update server closed the connection.")); });
    const head = `${method} ${path} HTTP/1.1\r\nHost: 127.0.0.1:${UPDATE_SERVER_PORT}\r\nConnection: close\r\n`;
    const req = body === undefined ? `${head}\r\n` : `${head}Content-Type: application/json\r\nContent-Length: ${new TextEncoder().encode(body).length}\r\n\r\n${body}`;
    bridge.call("channel.write", { channelId, data: req }).catch((err: unknown) => finish(err instanceof Error ? err : new Error(String(err))));
  });
}

/** POST one JSON report to the update server's log (`/v1/report`, docs/UPDATES.md). */
export async function postReport(bridge: Bridge, report: Record<string, unknown>, timeoutMs = 15_000): Promise<void> {
  const r = parseHttpResponse(await httpRaw(bridge, "/v1/report", timeoutMs, "POST", JSON.stringify(report)));
  if (r.status !== 200) throw new Error(`Update server answered ${r.status}.`);
}

/** Saves a secret on whale (`PUT /v1/secret/<NAME>`); false when the name is taken and `replace` is off. */
export async function saveSecret(bridge: Bridge, name: string, value: string, replace: boolean): Promise<boolean> {
  const { status } = parseHttpResponse(await httpRaw(bridge, `/v1/secret/${name}${replace ? "?replace=1" : ""}`, 25_000, "PUT", value));
  if (status === 409) return false;
  if (status !== 200) throw new Error(`${name} could not be saved (${status}).`);
  return true;
}

/** Where whale pushes messages for the owner (`/v1/push/device`, docs/PUSH.md). */
export async function registerPushDevice(bridge: Bridge, device: { token: string; environment: string; device: string }): Promise<void> {
  const { status } = parseHttpResponse(await httpRaw(bridge, "/v1/push/device", 15_000, "PUT", JSON.stringify(device)));
  if (status !== 200) throw new Error(`Update server answered ${status}.`);
}

export async function forgetPushDevice(bridge: Bridge, device: string): Promise<void> {
  const { status } = parseHttpResponse(await httpRaw(bridge, `/v1/push/device?device=${encodeURIComponent(device)}`, 15_000, "DELETE"));
  if (status !== 200) throw new Error(`Update server answered ${status}.`);
}

export async function fetchReleases(bridge: Bridge): Promise<ReleaseInfo[]> {
  const r = await httpGet(bridge, "/v1/releases");
  if (r.status !== 200) throw new Error(`Update server answered ${r.status}.`);
  const list = JSON.parse(r.body) as (ReleaseInfo & { files?: unknown[] })[];
  return list.map((m) => ({
    version: m.version,
    createdAt: m.createdAt,
    ...(m.notes ? { notes: m.notes } : {}),
    ...(m.applyImmediately ? { applyImmediately: true } : {}),
    ...(m.minShellBuild ? { minShellBuild: m.minShellBuild } : {}),
    ...(Array.isArray(m.files) ? { files: m.files.length } : {}),
  }));
}

export async function fetchReports(bridge: Bridge, n = 40): Promise<DeviceReport[]> {
  const r = await httpGet(bridge, `/v1/reports?n=${n}`);
  if (r.status !== 200) throw new Error(`Update server answered ${r.status}.`);
  return JSON.parse(r.body) as DeviceReport[];
}
