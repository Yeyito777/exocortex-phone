// Routes for the update server (docs/UPDATES.md).

import { jsonResponse, serve, type Request, type Response } from "./http.ts";
import { SHA256_RE, Store } from "./store.ts";

export const MAX_REPORT_BODY = 64 * 1024;
export const MAX_REPORTS_PER_POST = 100;
const MAX_WAIT_S = 55;
const DEFAULT_WAIT_S = 50;

export type AppOptions = {
  store: Store;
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

export function createHandler(store: Store) {
  return async (req: Request): Promise<Response> => {
    const { path, method } = req;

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
  const server = serve({
    hostname: opts.hostname ?? "127.0.0.1",
    port: opts.port ?? 46283,
    handler: createHandler(opts.store),
    maxBodyBytes: MAX_REPORT_BODY,
  });
  return {
    server,
    port: server.port,
    stop() {
      server.stop(true);
      opts.store.close();
    },
  };
}
