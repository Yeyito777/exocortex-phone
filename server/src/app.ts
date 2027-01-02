// Routes for the update server (docs/UPDATES.md).

import type { NetConnectOpts } from "node:net";
import { jsonResponse, serve, type Request, type Response } from "./http.ts";
import { runLane } from "./lane.ts";
import type { PushDevices } from "./push.ts";
import { SECRET_NAME_RE, type SecretSaver } from "./secret.ts";
import { SHA256_RE, Store } from "./store.ts";
import { VIDEO_ID_RE, type VideoStore } from "./video.ts";
import { MAX_VOICE_BODY, VOICE_ID_RE, type VoiceDaemon, type VoiceInbox } from "./voice.ts";

export const MAX_REPORT_BODY = 64 * 1024;
export const MAX_REPORTS_PER_POST = 100;
const VOICE_PREFIX = "/v1/voice/";
const VIDEO_PREFIX = "/v1/video/";
const SECRET_PREFIX = "/v1/secret/";
const PUSH_DEVICE = "/v1/push/device";
const LANE_PATH = "/v1/lane";
const REPLY_PREFIX = "/v1/reply/";
const CONV_ID_RE = /^[a-z0-9-]{1,64}$/i;
const MAX_WAIT_S = 55;
const DEFAULT_WAIT_S = 50;

export type AppOptions = {
  store: Store;
  /** The Action Button voice inbox; without one its routes answer 503 and the phone keeps its recording. */
  voice?: VoiceInbox;
  /** Attached videos prepared for the phone; without one their routes answer 503 and the phone shows the poster. */
  video?: VideoStore;
  /** Saves a secret typed on the phone; without one its route answers 503. */
  saveSecret?: SecretSaver;
  /** Where messages to the owner are pushed; without it the phone's registration answers 503. */
  push?: PushDevices;
  /** Takes a reply typed into a notification; without it the route answers 503 and the phone keeps the reply. */
  daemon?: Pick<VoiceDaemon, "queue">;
  /** Where the daemon takes NDJSON, for the compressed lane to it (docs/LANE.md); without it the phone uses the daemon's own port. */
  laneTo?: NetConnectOpts;
  hostname?: string;
  port?: number;
};

const notFound = () => jsonResponse(404, { error: "not_found" });
const methodNotAllowed = () => jsonResponse(405, { error: "method_not_allowed" });

function manifestResponse(bytes: Uint8Array): Response {
  return {
    status: 200,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
    body: bytes,
  };
}

function intParam(q: URLSearchParams, name: string, def: number, min: number, max: number): number {
  const raw = q.get(name);
  const n = raw === null || raw === "" ? def : Number(raw);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

function parseReports(body: Uint8Array): { lines: string[] } | { error: string } {
  if (body.length === 0) return { error: "empty_body" };
  if (body.length > MAX_REPORT_BODY) return { error: "body_too_large" };
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
  } catch {
    return { error: "invalid_json" };
  }
  const items = Array.isArray(value) ? value : [value];
  if (items.length === 0) return { error: "empty_batch" };
  if (items.length > MAX_REPORTS_PER_POST) return { error: "batch_too_large" };
  const receivedAt = new Date().toISOString();
  const lines: string[] = [];
  for (const item of items) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return { error: "report_not_object" };
    const event = (item as Record<string, unknown>).event;
    if (typeof event !== "string" || event.length === 0 || event.length > 64) return { error: "bad_event" };
    lines.push(JSON.stringify({ ...item, receivedAt }));
  }
  return { lines };
}

async function voiceRoute(req: Request, voice: VoiceInbox | undefined): Promise<Response> {
  const id = req.path.slice(VOICE_PREFIX.length);
  if (!VOICE_ID_RE.test(id)) return jsonResponse(400, { error: "bad_id" });
  if (!voice) return jsonResponse(503, { error: "voice_inbox_disabled" });
  switch (req.method) {
    case "GET": {
      const status = voice.status(id);
      return status ? jsonResponse(200, status) : notFound();
    }
    case "PUT": {
      if (req.body.length === 0) return jsonResponse(400, { error: "empty_body" });
      const status = await voice.receive(id, req.body, {
        createdAt: intParam(req.query, "createdAt", Date.now(), 0, Number.MAX_SAFE_INTEGER),
        durationMs: intParam(req.query, "durationMs", 0, 0, Number.MAX_SAFE_INTEGER),
        retry: req.query.get("retry") === "1",
      });
      return status ? jsonResponse(200, status) : jsonResponse(410, { error: "discarded" });
    }
    case "DELETE":
      await voice.discard(id);
      return jsonResponse(200, { ok: true });
    default:
      return methodNotAllowed();
  }
}

async function secretRoute(req: Request, save: SecretSaver | undefined): Promise<Response> {
  if (req.method !== "PUT") return methodNotAllowed();
  const name = req.path.slice(SECRET_PREFIX.length);
  if (!SECRET_NAME_RE.test(name)) return jsonResponse(400, { error: "bad_name" });
  if (req.body.length === 0) return jsonResponse(400, { error: "empty_body" });
  if (!save) return jsonResponse(503, { error: "secrets_disabled" });
  const result = await save(name, req.body, req.query.get("replace") === "1");
  return jsonResponse(result === "saved" ? 200 : result === "exists" ? 409 : 500, { result });
}

/** The phone's APNs token: PUT registers it, DELETE ?device= forgets the phone. */
async function pushDeviceRoute(req: Request, push: PushDevices | undefined): Promise<Response> {
  if (req.method !== "PUT" && req.method !== "DELETE") return methodNotAllowed();
  if (!push) return jsonResponse(503, { error: "push_disabled" });
  if (req.method === "DELETE") {
    const device = req.query.get("device");
    if (!device) return jsonResponse(400, { error: "bad_device" });
    await push.remove((d) => d.device === device);
    return jsonResponse(200, { ok: true });
  }
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder().decode(req.body));
  } catch {
    return jsonResponse(400, { error: "invalid_json" });
  }
  return await push.register(body) ? jsonResponse(200, { ok: true }) : jsonResponse(400, { error: "bad_device" });
}

/**
 * A reply typed into a notification, as his own message in that chat. The
 * daemon takes one queue id once, so the phone sends it again until it hears 200.
 */
async function replyRoute(req: Request, daemon: AppOptions["daemon"]): Promise<Response> {
  if (req.method !== "PUT") return methodNotAllowed();
  const id = req.path.slice(REPLY_PREFIX.length);
  const convId = req.query.get("conv") ?? "";
  if (!VOICE_ID_RE.test(id) || !CONV_ID_RE.test(convId)) return jsonResponse(400, { error: "bad_id" });
  const text = new TextDecoder().decode(req.body).trim();
  if (!text) return jsonResponse(400, { error: "empty_body" });
  if (!daemon) return jsonResponse(503, { error: "replies_disabled" });
  try {
    await daemon.queue({ queueId: `push-reply-${id}`, convId, text, read: true });
    return jsonResponse(200, { ok: true });
  } catch (err) {
    return jsonResponse(502, { error: err instanceof Error ? err.message : String(err) });
  }
}

function mediaResponse(bytes: Uint8Array | null): Response {
  if (!bytes) return notFound();
  return { status: 200, headers: { "Content-Type": "application/octet-stream", "Cache-Control": "no-store" }, body: bytes };
}

async function videoRoute(req: Request, video: VideoStore | undefined): Promise<Response> {
  if (req.method !== "GET") return methodNotAllowed();
  const [id, what, index] = req.path.slice(VIDEO_PREFIX.length).split("/");
  if (!id || !VIDEO_ID_RE.test(id)) return jsonResponse(400, { error: "bad_id" });
  if (!video) return jsonResponse(503, { error: "video_disabled" });
  switch (what) {
    case "playlist": {
      const playlist = await video.playlist(id, req.query.get("retry") === "1");
      return playlist ? jsonResponse(200, playlist) : notFound();
    }
    case "init":
      return mediaResponse(await video.init(id));
    case "seg":
      return index && /^\d{1,6}$/.test(index) ? mediaResponse(await video.segment(id, Number(index))) : jsonResponse(400, { error: "bad_segment" });
    case "original": {
      const original = await video.original(id);
      if (original && "tooLarge" in original) return jsonResponse(413, { error: "too_large" });
      return mediaResponse(original?.bytes ?? null);
    }
    default:
      return notFound();
  }
}

export function createHandler({ store, voice, video, saveSecret, push, daemon }: AppOptions) {
  return async (req: Request): Promise<Response> => {
    const { path, method } = req;

    if (path.startsWith(VOICE_PREFIX)) return voiceRoute(req, voice);
    if (path.startsWith(VIDEO_PREFIX)) return videoRoute(req, video);
    if (path.startsWith(SECRET_PREFIX)) return secretRoute(req, saveSecret);
    if (path === PUSH_DEVICE) return pushDeviceRoute(req, push);
    if (path.startsWith(REPLY_PREFIX)) return replyRoute(req, daemon);

    if (path === "/v1/report") {
      if (method !== "POST") return methodNotAllowed();
      const parsed = parseReports(req.body);
      if ("error" in parsed) return jsonResponse(parsed.error === "body_too_large" ? 413 : 400, parsed);
      await store.addReports(parsed.lines);
      return jsonResponse(200, { ok: true, accepted: parsed.lines.length });
    }

    if (method !== "GET") return methodNotAllowed();

    if (path === "/v1/health") {
      return jsonResponse(200, { ok: true, current: store.getCurrent()?.version ?? null, waiters: store.waiterCount() });
    }

    if (path === "/v1/current") {
      const cur = store.getCurrent();
      return cur ? manifestResponse(cur.bytes) : jsonResponse(404, { error: "no_current_release" });
    }

    if (path === "/v1/wait") {
      const have = req.query.get("have") || null;
      const timeout = intParam(req.query, "timeout", DEFAULT_WAIT_S, 0, MAX_WAIT_S);
      const cur = await store.wait(have, timeout * 1000, req.closed);
      return cur ? manifestResponse(cur.bytes) : { status: 204 };
    }

    if (path.startsWith("/v1/objects/")) {
      const hash = path.slice("/v1/objects/".length);
      if (!SHA256_RE.test(hash)) return jsonResponse(400, { error: "bad_hash" });
      const bytes = await store.readObject(hash);
      if (!bytes) return notFound();
      return {
        status: 200,
        headers: { "Content-Type": "application/octet-stream", "Cache-Control": "public, max-age=31536000, immutable" },
        body: bytes,
      };
    }

    if (path === "/v1/releases") {
      return jsonResponse(200, await store.listReleases());
    }

    if (path === "/v1/reports") {
      const n = intParam(req.query, "n", 50, 1, 1000);
      return jsonResponse(200, store.latestReports(n));
    }

    return notFound();
  };
}

export async function startServer(opts: AppOptions & { pollMs?: number }) {
  await opts.store.open({ pollMs: opts.pollMs });
  await opts.voice?.open();
  await opts.video?.open();
  const { laneTo } = opts;
  const server = serve({
    upgrade: (method, target) => (laneTo && method === "GET" && target === LANE_PATH ? { protocol: "exocortex-lane", take: (phone) => runLane(phone, laneTo) } : null),
    hostname: opts.hostname ?? "127.0.0.1",
    port: opts.port ?? 46283,
    handler: createHandler(opts),
    maxBodyBytes: (method, target) => (method === "PUT" && target.startsWith(VOICE_PREFIX) ? MAX_VOICE_BODY : MAX_REPORT_BODY),
    accessLog: process.env.EXO_PHONE_UPDATES_ACCESS_LOG !== "0",
  });
  return {
    server,
    port: server.port,
    stop() {
      server.stop(true);
      opts.store.close();
      opts.voice?.stop();
      opts.video?.stop();
    },
  };
}
