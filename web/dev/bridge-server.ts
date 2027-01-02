/**
 * Dev bridge server: lets the web app run in a desktop browser (or Playwright)
 * against the real daemon on whale. Speaks the DevBridge WebSocket protocol
 * (src/bridge/dev.ts) at /__bridge.
 *
 *   bun dev/bridge-server.ts [--port 5199] [--serve dist] [--host whale] [--daemon-socket PATH]
 *
 * - ssh.* / channel.*: each channel is `/usr/bin/ssh <host> -W 127.0.0.1:<port>`
 *   multiplexed over one ControlMaster connection, framed into lines.
 *   `--daemon-socket PATH` sends the daemon channel to a local test daemon's
 *   socket instead (`socat - UNIX-CONNECT:PATH`, run on whale, no ssh), so
 *   live checks never touch the main daemon; the update server's channels go to
 *   one started here, and other channels still use ssh.
 * - storage.*: files under web/.dev-storage/ (one file per key).
 * - haptics/notifications/log/…: printed. Updates: faked (see /__dev/stage).
 *
 * Dev-only HTTP hooks (curl or Playwright `request`):
 *   POST /__dev/drop                 simulate an SSH drop (all channels close, reconnect after 2 s)
 *   POST /__dev/stage?version=V&applyImmediately=1&notes=…   emit updates.staged
 *   POST /__dev/keyboard?height=336  emit a keyboard event (height=0 hides)
 *   POST /__dev/event   (JSON body)  emit an arbitrary native event
 *   GET  /__dev/calls                recent bridge calls (method + params summary)
 *   POST /__dev/media, /__dev/audio?say=…, /__dev/audio-interrupt, /__dev/audio-permission
 *                                    media/audio stand-ins (dev/media-stubs.ts)
 */
import type { Server, ServerWebSocket, Subprocess } from "bun";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { V1_METHODS } from "../src/bridge/methods";
import { startServer } from "../../server/src/app";
import { Store } from "../../server/src/store";
import { createMediaStubs } from "./media-stubs";
import type { SSHState, UpdateStatus } from "../src/bridge/types";

const args = process.argv.slice(2);
function flag(name: string, fallback?: string): string | undefined {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
}
const PORT = Number(flag("port", process.env.EXO_BRIDGE_PORT ?? "5199"));
const SERVE = flag("serve");
const SSH_HOST = flag("host", process.env.EXO_SSH_HOST ?? "whale")!;
const WEB_DIR = resolve(import.meta.dir, "..");
const STORAGE_DIR = resolve(WEB_DIR, flag("storage", process.env.EXO_DEV_STORAGE ?? ".dev-storage")!);
const SSH = "/usr/bin/ssh";
const DAEMON_SOCKET = flag("daemon-socket", process.env.EXO_DAEMON_SOCKET);
const DAEMON_PORT = 46281;
const UPDATES_PORT = 46283;
// With a test daemon the update server is one of its own too, its lane on that daemon.
const updateServer = DAEMON_SOCKET ? await startServer({ store: new Store(`${STORAGE_DIR}-updates`), laneTo: { path: DAEMON_SOCKET }, port: 0 }) : null;
// Phone-link emulation (startup profiling): downlink bandwidth shared by every
// channel, a one-way delay on each chunk and channel open, and the SSH handshake time.
const LINK_KBPS = Number(flag("link-kbps", "0"));
const LINK_RTT_MS = Number(flag("link-rtt", "0"));
const SSH_CONNECT_MS = Number(flag("ssh-connect-ms", "0"));
let linkFreeAt = 0;
/** Waits until `bytes` would have crossed the emulated link. */
async function linkDelay(bytes: number): Promise<void> {
  if (!LINK_KBPS && !LINK_RTT_MS) return;
  const now = performance.now();
  const start = Math.max(now, linkFreeAt);
  linkFreeAt = start + (LINK_KBPS ? (bytes * 8) / LINK_KBPS : 0);
  const at = linkFreeAt + LINK_RTT_MS / 2;
  if (at > now) await Bun.sleep(at - now);
}
const CONTROL = ["-o", "BatchMode=yes", "-o", "ControlMaster=auto", "-o", `ControlPath=/tmp/exo-dev-ssh-%C`, "-o", "ControlPersist=300", "-o", "ServerAliveInterval=10"];

type SessionData = { id: number; channels: Set<string> };

const sessions = new Set<ServerWebSocket<SessionData>>();
const recentCalls: { at: number; method: string; params: string }[] = [];

let ssh: SSHState = { state: "idle", attempt: 0, host: `${SSH_HOST} (dev)`, hostKeyFingerprint: "dev-bridge" };
let dropped = false;

function broadcast(events: unknown[]): void {
  const text = JSON.stringify({ events });
  for (const ws of sessions) ws.send(text);
}

function setSSH(patch: Partial<SSHState>): void {
  ssh = { ...ssh, ...patch };
  broadcast([{ type: "ssh.state", ...ssh }]);
}

async function probeSSH(): Promise<void> {
  if (ssh.state === "connecting") return;
  setSSH({ state: "connecting", attempt: ssh.attempt + 1, error: undefined });
  // A local test daemon needs no ssh (whale cannot ssh to itself).
  const proc = Bun.spawn(DAEMON_SOCKET ? ["test", "-S", DAEMON_SOCKET] : [SSH, ...CONTROL, SSH_HOST, "true"], { stdout: "ignore", stderr: "pipe" });
  const code = await proc.exited;
  if (SSH_CONNECT_MS) await Bun.sleep(SSH_CONNECT_MS);
  if (code === 0) {
    setSSH({ state: "connected", attempt: 0, connectedAt: Date.now(), nextRetryAt: undefined });
  } else {
    const err = (await new Response(proc.stderr).text()).trim() || `ssh exited ${code}`;
    const delay = Math.min(15000, 500 * 2 ** Math.min(ssh.attempt, 5));
    setSSH({ state: "waiting", error: err, nextRetryAt: Date.now() + delay });
    setTimeout(() => void probeSSH(), delay);
  }
}

// ── Channels ────────────────────────────────────────────────────────

interface Channel {
  id: string;
  owner: ServerWebSocket<SessionData>;
  proc: Subprocess<"pipe", "pipe", "pipe">;
  framing: "lines" | "raw";
  closed: boolean;
  pendingLines: string[];
  flushTimer: ReturnType<typeof setTimeout> | null;
}
const channels = new Map<string, Channel>();
let nextChannel = 1;

function emitTo(ws: ServerWebSocket<SessionData>, events: unknown[]): void {
  if (ws.readyState === 1) ws.send(JSON.stringify({ events }));
}

function openChannel(owner: ServerWebSocket<SessionData>, port: number, framing: "lines" | "raw"): string {
  if (ssh.state !== "connected") throw `not_connected: ssh is ${ssh.state}`;
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw "bad_params: port";
  const id = `dev-${nextChannel++}`;
  const argv = DAEMON_SOCKET && port === DAEMON_PORT ? ["socat", "-", `UNIX-CONNECT:${DAEMON_SOCKET}`]
    : updateServer && port === UPDATES_PORT ? ["socat", "-", `TCP:127.0.0.1:${updateServer.port}`] : [SSH, ...CONTROL, SSH_HOST, "-W", `127.0.0.1:${port}`];
  const proc = Bun.spawn(argv, { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  const ch: Channel = { id, owner, proc, framing, closed: false, pendingLines: [], flushTimer: null };
  channels.set(id, ch);
  owner.data.channels.add(id);

  // Coalesce like the native shell: one dispatch per ~8 ms (or at 256 KB).
  let pendingBytes = 0;
  const flush = () => {
    ch.flushTimer = null;
    if (!ch.pendingLines.length) return;
    const lines = ch.pendingLines;
    ch.pendingLines = [];
    pendingBytes = 0;
    emitTo(owner, [{ type: "channel.lines", channelId: id, lines }]);
  };
  (async () => {
    const decoder = new TextDecoder();
    let partial = "";
    const deliver = (chunk: Uint8Array) => {
      if (framing === "raw") {
        emitTo(owner, [{ type: "channel.data", channelId: id, base64: Buffer.from(chunk).toString("base64") }]);
        return;
      }
      partial += decoder.decode(chunk, { stream: true });
      let nl: number;
      while ((nl = partial.indexOf("\n")) >= 0) {
        const line = partial.slice(0, nl);
        partial = partial.slice(nl + 1);
        ch.pendingLines.push(line);
        pendingBytes += line.length;
      }
      if (pendingBytes > 256 * 1024) flush();
      else if (ch.pendingLines.length && !ch.flushTimer) ch.flushTimer = setTimeout(flush, 8);
    };
    // Chunks travel together: each waits for its own arrival, in order.
    let arrived = Promise.resolve();
    for await (const chunk of proc.stdout) {
      const crossed = linkDelay(chunk.length);
      arrived = arrived.then(() => crossed).then(() => deliver(chunk));
    }
    await arrived;
    flush();
  })().catch(() => {});
  (async () => {
    const stderr = (await new Response(proc.stderr).text()).trim();
    const code = await proc.exited;
    if (ch.flushTimer) { clearTimeout(ch.flushTimer); }
    flush();
    closeChannel(id, code === 0 || ch.closed ? undefined : stderr || `ssh exited ${code}`);
  })().catch(() => {});
  return id;
}

function closeChannel(id: string, error?: string): void {
  const ch = channels.get(id);
  if (!ch) return;
  channels.delete(id);
  ch.owner.data.channels.delete(id);
  const wasClosed = ch.closed;
  ch.closed = true;
  try { ch.proc.kill(); } catch {}
  if (!wasClosed || error) emitTo(ch.owner, [error ? { type: "channel.closed", channelId: id, error } : { type: "channel.closed", channelId: id }]);
}

// ── Storage ─────────────────────────────────────────────────────────

const KEY_RE = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;
function keyPath(key: string): string {
  if (!KEY_RE.test(key) || key.split("/").some((s) => s === "." || s === "..")) throw `bad_params: invalid key ${key}`;
  return join(STORAGE_DIR, `${key}.value`);
}
function listKeys(prefix: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (name.endsWith(".value")) out.push(relative(STORAGE_DIR, p).slice(0, -".value".length));
    }
  };
  walk(STORAGE_DIR);
  return out.filter((k) => k.startsWith(prefix)).sort();
}
function storageSet(key: string, value: string): void {
  const p = keyPath(key);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(`${p}.tmp`, value);
  require("node:fs").renameSync(`${p}.tmp`, p);
}

// ── Updates (fake) ──────────────────────────────────────────────────

function currentBundleVersion(): string {
  const file = SERVE ? join(resolve(WEB_DIR, SERVE), "bundle.json") : "";
  if (file && existsSync(file)) {
    try { return JSON.parse(readFileSync(file, "utf8")).version; } catch {}
  }
  return "dev";
}
// media.* / audio.* stand-ins (photos, documents, a fake recorder); see media-stubs.ts.
const media = createMediaStubs({ dir: `${STORAGE_DIR}-audio`, emit: (events) => broadcast(events) });

/** Bundles applied over in this dev session (fake `updates.list` history). */
const bundleHistory: { version: string; source: string; createdAt: string }[] = [];
let updates: UpdateStatus = { current: { version: currentBundleVersion(), source: "downloaded" }, state: "idle", shellBuild: 100 };

// ── Method dispatch ─────────────────────────────────────────────────

async function handle(ws: ServerWebSocket<SessionData>, method: string, params: any): Promise<unknown> {
  const p = params ?? {};
  const stubbed = await media.handle(method, p);
  if (stubbed) return stubbed.value;
  switch (method) {
    case "shell.hello":
      return {
        bridgeVersion: 1,
        shell: { version: "dev", build: 100 },
        bundle: { version: currentBundleVersion(), source: "downloaded", firstBoot: false },
        methods: [...V1_METHODS],
        device: { model: "DevBrowser", systemVersion: process.platform },
        appState: "active",
        launch: {},
      };
    case "shell.ready":
    case "shell.setAppearance":
    case "shell.setIdleTimerDisabled":
    case "shell.setBackgroundWork":
      return null;
    case "shell.log": {
      const tag = p.level === "error" ? "\x1b[31m[web:error]\x1b[0m" : p.level === "warn" ? "\x1b[33m[web:warn]\x1b[0m" : `[web:${p.level}]`;
      console.log(tag, p.message, p.data !== undefined ? JSON.stringify(p.data).slice(0, 2000) : "");
      return null;
    }
    case "shell.openURL":
      console.log("[openURL]", p.url);
      return { opened: true };
    case "shell.getState":
      return {
        appState: "active",
        network: { status: "satisfied", expensive: false, constrained: false, interface: "wifi" },
        keyboard: { visible: false, height: 0, duration: 0.25, curve: "cubic-bezier(0.38, 0.7, 0.125, 1)" },
      };
    case "ssh.status":
      return ssh;
    case "ssh.connect":
      if (ssh.state !== "connected" && !dropped) void probeSSH();
      return ssh;
    case "ssh.disconnect":
      simulateDrop("disconnected by app");
      return null;
    case "channel.open":
      if (LINK_RTT_MS) await Bun.sleep(LINK_RTT_MS);
      return { channelId: openChannel(ws, Number(p.port), p.framing === "raw" ? "raw" : "lines") };
    case "channel.write": {
      const ch = channels.get(p.channelId);
      if (!ch || ch.closed) throw "not_connected: channel closed";
      const data = p.encoding === "base64" ? Buffer.from(String(p.data), "base64") : String(p.data);
      ch.proc.stdin.write(data);
      await ch.proc.stdin.flush();
      return null;
    }
    case "channel.close":
      closeChannel(p.channelId);
      return null;
    case "identity.get":
      return { publicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIDevBridgeNotARealKeyxxxxxxxxxxxxxxxxxxxx exocortex-dev", fingerprint: "SHA256:dev-bridge-not-a-real-fingerprint" };
    case "storage.get": {
      const f = keyPath(p.key);
      return existsSync(f) ? readFileSync(f, "utf8") : null;
    }
    case "storage.getMany":
      return Object.fromEntries((p.keys as string[]).map((k) => {
        const f = keyPath(k);
        return [k, existsSync(f) ? readFileSync(f, "utf8") : null];
      }));
    case "storage.set":
      storageSet(p.key, String(p.value));
      return null;
    case "storage.setMany":
      for (const [k, v] of Object.entries(p.entries as Record<string, string>)) storageSet(k, String(v));
      return null;
    case "storage.remove":
      rmSync(keyPath(p.key), { force: true });
      return null;
    case "storage.list":
      return { keys: listKeys(String(p.prefix ?? "")) };
    case "storage.removePrefix":
      for (const k of listKeys(String(p.prefix ?? ""))) rmSync(keyPath(k), { force: true });
      return null;
    case "updates.status":
      return updates;
    case "updates.check":
      updates = { ...updates, lastCheckAt: Date.now() };
      return updates;
    case "updates.apply":
      if (updates.staged) {
        bundleHistory.push({ version: updates.current.version, source: updates.current.source, createdAt: updates.current.createdAt ?? new Date().toISOString() });
        updates = { current: { version: updates.staged.version, source: "downloaded", createdAt: updates.staged.createdAt }, state: "idle", shellBuild: 100 };
      }
      console.log("[updates] applied", updates.current.version);
      return null;
    case "updates.rollback":
      updates = { current: { version: currentBundleVersion(), source: "downloaded" }, state: "idle", shellBuild: 100 };
      console.log("[updates] rolled back to", updates.current.version);
      return null;
    case "updates.list":
      return {
        bundles: [
          { version: updates.current.version, source: updates.current.source, createdAt: updates.current.createdAt ?? new Date().toISOString(), healthy: true, active: true },
          ...bundleHistory.slice(-2).reverse().map((b) => ({ ...b, healthy: true, active: false })),
        ],
      };
    case "notifications.status":
    case "notifications.request":
      return { authorization: "authorized" };
    case "notifications.post":
      console.log("[notification]", p.title, "—", p.body);
      return null;
    case "clipboard.readText":
      return null;
    case "share.present":
      console.log("[share]", JSON.stringify(p).slice(0, 200));
      return { completed: false };
    case "push.register":
      // Fake APNs token so the push wiring can be exercised (docs/PUSH.md).
      setTimeout(() => broadcast([{ type: "push.token", token: "dev0000" + Buffer.from(String(Date.now())).toString("hex"), environment: "development" }]), 30);
      return null;
    default:
      if (method.startsWith("haptics.")) {
        if (process.env.EXO_LOG_HAPTICS) console.log("[haptic]", method, JSON.stringify(p));
        return null;
      }
      if (V1_METHODS.includes(method)) return null;
      throw `unknown_method: ${method}`;
  }
}

function simulateDrop(reason: string): void {
  dropped = true;
  for (const id of [...channels.keys()]) closeChannel(id, reason);
  setSSH({ state: "waiting", error: reason, connectedAt: undefined, nextRetryAt: Date.now() + 2000 });
  setTimeout(() => { dropped = false; void probeSSH(); }, 2000);
}

// ── HTTP / WebSocket ────────────────────────────────────────────────

let sessionSeq = 1;
const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".json": "application/json",
  ".svg": "image/svg+xml", ".png": "image/png", ".woff2": "font/woff2", ".woff": "font/woff", ".ttf": "font/ttf", ".webmanifest": "application/manifest+json",
};

const server: Server<SessionData> = Bun.serve<SessionData>({
  port: PORT,
  hostname: "127.0.0.1",
  async fetch(req, srv) {
    const url = new URL(req.url);
    if (url.pathname === "/__bridge") {
      if (srv.upgrade(req, { data: { id: sessionSeq++, channels: new Set() } })) return undefined;
      return new Response("expected websocket", { status: 400 });
    }
    if (url.pathname === "/__dev/drop") {
      simulateDrop("simulated drop");
      return Response.json({ ok: true });
    }
    if (url.pathname === "/__dev/stage") {
      const version = url.searchParams.get("version") ?? `${new Date().toISOString().replace(/\D/g, "").slice(0, 8)}.000000-staged`;
      const applyImmediately = url.searchParams.get("applyImmediately") === "1";
      const notes = url.searchParams.get("notes") ?? undefined;
      updates = { ...updates, state: "staged", staged: { version, createdAt: new Date().toISOString(), notes, applyImmediately } };
      broadcast([{ type: "updates.state", ...updates }, { type: "updates.staged", version, notes, applyImmediately }]);
      return Response.json({ ok: true, version });
    }
    if (url.pathname === "/__dev/keyboard") {
      const height = Number(url.searchParams.get("height") ?? "0");
      broadcast([{ type: "keyboard", visible: height > 0, height, duration: 0.25, curve: "cubic-bezier(0.38, 0.7, 0.125, 1)" }]);
      return Response.json({ ok: true });
    }
    if (url.pathname === "/__dev/event" && req.method === "POST") {
      broadcast([await req.json()]);
      return Response.json({ ok: true });
    }
    if (url.pathname === "/__dev/calls") return Response.json(recentCalls.slice(-200));
    const mediaHook = await media.http(req, url);
    if (mediaHook) return mediaHook;
    if (SERVE) {
      const root = resolve(WEB_DIR, SERVE);
      const path = resolve(root, `.${decodeURIComponent(url.pathname === "/" ? "/index.html" : url.pathname)}`);
      if (path.startsWith(root) && existsSync(path) && statSync(path).isFile()) {
        const ext = path.slice(path.lastIndexOf("."));
        return new Response(Bun.file(path), { headers: { "Content-Type": MIME[ext] ?? "application/octet-stream", "Cache-Control": "no-store" } });
      }
      return new Response("not found", { status: 404 });
    }
    return new Response("exocortex dev bridge", { status: 200 });
  },
  websocket: {
    maxPayloadLength: 64 * 1024 * 1024,
    open(ws) {
      sessions.add(ws);
    },
    close(ws) {
      sessions.delete(ws);
      for (const id of [...ws.data.channels]) closeChannel(id);
    },
    async message(ws, raw) {
      let msg: { id: number; method: string; params?: unknown };
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }
      recentCalls.push({ at: Date.now(), method: msg.method, params: JSON.stringify(msg.params ?? null).slice(0, 300) });
      if (recentCalls.length > 1000) recentCalls.splice(0, 500);
      try {
        const result = await handle(ws, msg.method, msg.params);
        ws.send(JSON.stringify({ id: msg.id, result: result ?? null }));
      } catch (err) {
        const text = typeof err === "string" ? err : `failed: ${err instanceof Error ? err.message : String(err)}`;
        ws.send(JSON.stringify({ id: msg.id, error: text }));
      }
    },
  },
});

mkdirSync(STORAGE_DIR, { recursive: true });
console.log(`dev bridge on ws://127.0.0.1:${server.port}/__bridge → ssh ${SSH_HOST}${DAEMON_SOCKET ? ` (daemon: ${DAEMON_SOCKET})` : ""}${SERVE ? `, serving ${SERVE}/ at http://127.0.0.1:${server.port}/` : ""}`);
void probeSSH();

process.on("SIGINT", () => {
  for (const id of [...channels.keys()]) closeChannel(id);
  process.exit(0);
});
