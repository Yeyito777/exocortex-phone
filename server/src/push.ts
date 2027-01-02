// Messages to the owner as real push notifications (docs/PUSH.md). The phone
// registers its APNs token through the update server; Exocortex's push command
// runs src/push-send.ts, which reads the devices and talks to Apple. The signing
// key only ever exists in that short-lived process's environment.

import { createPrivateKey, randomUUID, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { rename, writeFile } from "node:fs/promises";
import { connect, constants } from "node:http2";
import { join } from "node:path";

export const PUSH_TOPIC = "dev.yeyito.exocortex-phone";
const TOKEN_RE = /^[0-9a-f]{32,200}$/;
/** APNs takes 4096 bytes; the rest is the envelope around the text. */
const MAX_BODY_BYTES = 3_000;
const MAX_DEVICES = 8;

export type PushDevice = { token: string; environment: "development" | "production"; device: string; at: number };

function isDevice(v: unknown): v is PushDevice {
  const d = v as Partial<PushDevice> | null;
  return typeof d?.token === "string" && TOKEN_RE.test(d.token) && typeof d.device === "string"
    && (d.environment === "development" || d.environment === "production");
}

/** The phones to push to, one file shared by the server (writes) and the sender (reads, drops dead tokens). */
export class PushDevices {
  private readonly path: string;

  constructor(dir: string) {
    this.path = join(dir, "push-devices.json");
  }

  list(): PushDevice[] {
    try {
      const value: unknown = JSON.parse(readFileSync(this.path, "utf8"));
      return Array.isArray(value) ? value.filter(isDevice) : [];
    } catch {
      return [];
    }
  }

  /** One token per phone: a new one replaces the one it had. */
  async register(body: unknown, now = Date.now()): Promise<boolean> {
    const device = { ...(body as object), at: now };
    if (!isDevice(device) || !device.device || device.device.length > 100) return false;
    const { token, environment, at } = device;
    const rest = this.list().filter((d) => d.token !== token && d.device !== device.device);
    await this.write([{ token, environment, device: device.device, at }, ...rest].slice(0, MAX_DEVICES));
    return true;
  }

  async remove(match: (d: PushDevice) => boolean): Promise<void> {
    const all = this.list();
    const kept = all.filter((d) => !match(d));
    if (kept.length !== all.length) await this.write(kept);
  }

  private async write(devices: PushDevice[]): Promise<void> {
    const tmp = `${this.path}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(devices), { mode: 0o600 });
    await rename(tmp, this.path);
  }
}

/** The message as a banner shows it: words, without Markdown's marks. */
export function plainText(markdown: string): string {
  return markdown
    .replace(/```[^\n]*\n?/g, "")
    .replace(/!?\[([^\]]*)\]\(([^)\s]+)[^)]*\)/g, (_, text: string, url: string) => text || url)
    .replace(/^[ \t]*#{1,6}[ \t]+/gm, "")
    .replace(/^([ \t]*)[-*+][ \t]+/gm, "$1• ")
    .replace(/^[ \t]*>[ \t]?/gm, "")
    .replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/g, "$2")
    .replace(/(^|[^\w*])\*(?=\S)([^*\n]*[^\s*])\*(?!\w)/g, "$1$2")
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function clipBytes(text: string, max: number): string {
  if (Buffer.byteLength(text) <= max) return text;
  let out = "";
  let size = Buffer.byteLength("…");
  for (const ch of text) {
    size += Buffer.byteLength(ch);
    if (size > max) break;
    out += ch;
  }
  return `${out.trimEnd()}…`;
}

export type PushMessage = { convId: string; title: string; text: string; files?: number };

export function payload(m: PushMessage): object {
  const files = m.files ? (m.files === 1 ? "1 file" : `${m.files} files`) : "";
  return {
    aps: {
      alert: { title: m.title || "Exocortex", body: clipBytes(plainText(m.text) || files || "New message", MAX_BODY_BYTES) },
      sound: "default",
      "thread-id": m.convId,
      category: "message",
      // Wakes the app to fetch the chat, so a tap opens it with the message there.
      "content-available": 1,
    },
    convId: m.convId,
    ownerChat: true,
  };
}

export type ApnsKey = { p8: string; keyId: string; teamId: string };

export function apnsToken(key: ApnsKey, now = Date.now()): string {
  const part = (v: object) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const head = `${part({ alg: "ES256", kid: key.keyId })}.${part({ iss: key.teamId, iat: Math.floor(now / 1000) })}`;
  const signature = sign("sha256", Buffer.from(head), { key: createPrivateKey(key.p8), dsaEncoding: "ieee-p1363" });
  return `${head}.${signature.toString("base64url")}`;
}

export type PushResult = { status: number; reason: string };
/** Where a device's pushes go; tests use their own server. */
export type PushHost = (environment: PushDevice["environment"]) => string;
const APNS_HOST: PushHost = (env) => (env === "production" ? "https://api.push.apple.com" : "https://api.sandbox.push.apple.com");

export function sendPush(device: PushDevice, body: object, auth: string, host: PushHost = APNS_HOST, timeoutMs = 8_000): Promise<PushResult> {
  return new Promise((resolve, reject) => {
    const session = connect(host(device.environment));
    const done = (result: PushResult | Error) => {
      clearTimeout(timer);
      session.destroy();
      if (result instanceof Error) reject(result);
      else resolve(result);
    };
    const timer = setTimeout(() => done(new Error("APNs did not answer")), timeoutMs);
    session.on("error", done);
    const req = session.request({
      [constants.HTTP2_HEADER_METHOD]: "POST",
      [constants.HTTP2_HEADER_PATH]: `/3/device/${device.token}`,
      authorization: `bearer ${auth}`,
      "apns-topic": PUSH_TOPIC,
      "apns-push-type": "alert",
      "apns-priority": "10",
      "apns-expiration": String(Math.floor(Date.now() / 1000) + 24 * 60 * 60),
      "apns-id": randomUUID(),
      "content-type": "application/json",
    });
    let status = 0;
    let text = "";
    req.setEncoding("utf8");
    req.on("response", (headers) => { status = Number(headers[":status"]); });
    req.on("data", (chunk: string) => { text += chunk; });
    req.on("error", done);
    req.on("end", () => {
      let reason = "";
      try { reason = String(JSON.parse(text).reason ?? ""); } catch { /* a success has no body */ }
      done({ status, reason });
    });
    req.end(JSON.stringify(body));
  });
}

/** Apple says this token is not a phone with the app any more. */
const isGone = (r: PushResult) => r.status === 410 || (r.status === 400 && r.reason === "BadDeviceToken");

/** Push to every registered phone; `sent` counts the ones Apple took. */
export async function pushAll(devices: PushDevices, message: PushMessage, key: ApnsKey, host?: PushHost): Promise<{ sent: number; errors: string[] }> {
  const auth = apnsToken(key);
  const body = payload(message);
  const errors: string[] = [];
  const gone = new Set<string>();
  let sent = 0;
  await Promise.all(devices.list().map(async (device) => {
    try {
      const result = await sendPush(device, body, auth, host);
      if (result.status === 200) { sent++; return; }
      errors.push(`${result.status} ${result.reason}`.trim());
      if (isGone(result)) gone.add(device.token);
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }));
  if (gone.size) await devices.remove((d) => gone.has(d.token));
  return { sent, errors };
}
