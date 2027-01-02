// Minimal HTTP/1.1 server on raw TCP (Bun.listen).
//
// Why not Bun.serve: it keeps the socket open after a response even when the
// response says `Connection: close`, and it aborts a pending (long-poll)
// request when the client half-closes. The phone shell's HTTP client is
// minimal, so here every connection carries exactly one request, every
// response has an exact Content-Length (never chunked) plus
// `Connection: close`, and the server closes the socket after writing it.
// The one exception is a target that takes the connection over (`upgrade`).

import { Duplex } from "node:stream";
import type { Socket, TCPSocketListener } from "bun";

export type Request = {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: Map<string, string>;
  body: Uint8Array;
  /** Resolves when the client disconnects before the response is written. */
  closed: Promise<void>;
};

export type Response = {
  status: number;
  headers?: Record<string, string>;
  body?: Uint8Array | string | null;
};

export type Handler = (req: Request) => Response | Promise<Response>;

/** What a connection becomes instead of a request and its response. */
export type Upgrade = { protocol: string; take(stream: Duplex): void };

export type ServeOptions = {
  hostname: string;
  port: number;
  handler: Handler;
  /** Who takes this connection over, if it asks for that (`Connection: Upgrade`). */
  upgrade?: (method: string, target: string, headers: Map<string, string>) => Upgrade | null;
  /** A number, or per request by method and path. */
  maxBodyBytes?: number | ((method: string, target: string) => number);
  maxHeaderBytes?: number;
  /** Seconds a client has to send a complete request. */
  requestTimeout?: number;
  maxConnections?: number;
  /** One journal line per request (method, target, status, bytes, time). */
  accessLog?: boolean;
};

const REASONS: Record<number, string> = {
  200: "OK",
  204: "No Content",
  400: "Bad Request",
  404: "Not Found",
  405: "Method Not Allowed",
  408: "Request Timeout",
  410: "Gone",
  411: "Length Required",
  413: "Content Too Large",
  431: "Request Header Fields Too Large",
  500: "Internal Server Error",
  501: "Not Implemented",
  503: "Service Unavailable",
};

const enc = new TextEncoder();
const HEADER_END = enc.encode("\r\n\r\n");

type Conn = {
  buf: Uint8Array;
  /** Bytes of `buf` in use once the head is parsed; the body arrives into a buffer of its final size. */
  filled: number;
  headEnd: number; // index after \r\n\r\n, -1 until seen
  contentLength: number;
  method: string;
  target: string;
  headers: Map<string, string>;
  dispatched: boolean;
  out: Uint8Array | null; // unwritten response bytes
  /** The connection once it was taken over, and its pending write. */
  stream: Duplex | null;
  written: (() => void) | null;
  closed: boolean;
  onClose: () => void;
  closedPromise: Promise<void>;
};

export function jsonResponse(status: number, value: unknown, headers: Record<string, string> = {}): Response {
  return {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers },
    body: JSON.stringify(value),
  };
}

function encodeResponse(res: Response, headOnly: boolean): Uint8Array {
  const body = res.body == null ? new Uint8Array(0) : typeof res.body === "string" ? enc.encode(res.body) : res.body;
  const lines = [`HTTP/1.1 ${res.status} ${REASONS[res.status] ?? "Status"}`];
  for (const [k, v] of Object.entries(res.headers ?? {})) {
    const lk = k.toLowerCase();
    if (lk === "content-length" || lk === "connection" || lk === "transfer-encoding") continue;
    lines.push(`${k}: ${v}`);
  }
  lines.push(`Date: ${new Date().toUTCString()}`);
  lines.push(`Content-Length: ${body.length}`);
  lines.push("Connection: close");
  const head = enc.encode(lines.join("\r\n") + "\r\n\r\n");
  if (headOnly || body.length === 0) return head;
  const out = new Uint8Array(head.length + body.length);
  out.set(head, 0);
  out.set(body, head.length);
  return out;
}

function indexOf(hay: Uint8Array, needle: Uint8Array, from = 0): number {
  outer: for (let i = from; i <= hay.length - needle.length; i++) {
    for (let j = 0; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer;
    return i;
  }
  return -1;
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  if (a.length === 0) return b.slice();
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

export function serve(opts: ServeOptions): TCPSocketListener<Conn> & { connections(): number } {
  const maxBody = (method: string, target: string) =>
    typeof opts.maxBodyBytes === "function" ? opts.maxBodyBytes(method, target) : (opts.maxBodyBytes ?? 256 * 1024);
  const maxHeader = opts.maxHeaderBytes ?? 16 * 1024;
  const requestTimeout = opts.requestTimeout ?? 30;
  const maxConnections = opts.maxConnections ?? 1024;
  let open = 0;

  function flush(s: Socket<Conn>) {
    const c = s.data;
    if (!c.out) return;
    const n = s.write(c.out);
    if (n < 0) return; // socket closed
    if (n < c.out.length) {
      c.out = c.out.subarray(n);
      return; // continue on drain
    }
    c.out = null;
    if (c.stream) {
      const written = c.written;
      c.written = null;
      written?.();
      return;
    }
    s.end();
    s.timeout(10); // reap clients that never close their side
  }

  /** Answers 101 and hands the connection over, with what came after the head. */
  function takeOver(s: Socket<Conn>, { protocol, take }: Upgrade) {
    const c = s.data;
    c.dispatched = true;
    s.timeout(0);
    const early = Buffer.from(c.buf.subarray(c.headEnd));
    c.buf = new Uint8Array(0);
    const stream = c.stream = new Duplex({
      read() { s.resume(); },
      write(chunk: Buffer, _encoding, done) {
        c.out = chunk;
        c.written = done;
        flush(s);
      },
      final(done) {
        s.end();
        s.timeout(10);
        done();
      },
      destroy(err, done) {
        if (!c.closed) s.terminate();
        done(err);
      },
    });
    stream.write(`HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: ${protocol}\r\n\r\n`);
    if (early.length) stream.push(early);
    if (opts.accessLog) console.log(`${c.method} ${c.target} 101`);
    take(stream);
  }

  function respond(s: Socket<Conn>, res: Response, headOnly = false) {
    const c = s.data;
    if (c.closed || c.out) return;
    c.out = encodeResponse(res, headOnly);
    flush(s);
  }

  function fail(s: Socket<Conn>, status: number, error: string) {
    s.data.dispatched = true;
    respond(s, jsonResponse(status, { error }));
  }

  async function dispatch(s: Socket<Conn>) {
    const c = s.data;
    c.dispatched = true;
    s.timeout(0); // the handler owns timing from here (long-polls)
    const body = c.buf.slice(c.headEnd, c.headEnd + c.contentLength);
    c.buf = new Uint8Array(0);
    let url: URL;
    try {
      url = new URL(c.target, "http://localhost");
    } catch {
      return respond(s, jsonResponse(400, { error: "bad_target" }));
    }
    const headOnly = c.method === "HEAD";
    const req: Request = {
      method: headOnly ? "GET" : c.method,
      path: url.pathname,
      query: url.searchParams,
      headers: c.headers,
      body,
      closed: c.closedPromise,
    };
    const startedAt = performance.now();
    let res: Response;
    try {
      res = await opts.handler(req);
    } catch (err) {
      console.error(`handler error ${c.method} ${c.target}:`, err);
      res = jsonResponse(500, { error: "internal" });
    }
    // Access log (journal): how a publisher sees whether the phone checks for and downloads releases.
    if (opts.accessLog) {
      const size = res.body instanceof Uint8Array ? res.body.length : typeof res.body === "string" ? res.body.length : 0;
      console.log(`${c.method} ${c.target} ${res.status} ${size}B ${Math.round(performance.now() - startedAt)}ms${c.closed ? " (client gone)" : ""}`);
    }
    respond(s, res, headOnly);
  }

  function parseHead(s: Socket<Conn>): boolean {
    const c = s.data;
    const end = indexOf(c.buf, HEADER_END);
    if (end < 0) {
      if (c.buf.length > maxHeader) fail(s, 431, "headers_too_large");
      return false;
    }
    if (end > maxHeader) {
      fail(s, 431, "headers_too_large");
      return false;
    }
    const text = new TextDecoder("latin1").decode(c.buf.subarray(0, end));
    const [requestLine, ...headerLines] = text.split("\r\n");
    const m = /^([A-Z]+) (\S+) HTTP\/1\.[01]$/.exec(requestLine ?? "");
    if (!m) {
      fail(s, 400, "bad_request_line");
      return false;
    }
    c.method = m[1]!;
    c.target = m[2]!;
    for (const line of headerLines) {
      const i = line.indexOf(":");
      if (i <= 0) continue;
      c.headers.set(line.slice(0, i).trim().toLowerCase(), line.slice(i + 1).trim());
    }
    if (c.headers.has("transfer-encoding")) {
      fail(s, 411, "chunked_not_supported");
      return false;
    }
    const cl = c.headers.get("content-length");
    if (cl !== undefined) {
      if (!/^\d+$/.test(cl)) {
        fail(s, 400, "bad_content_length");
        return false;
      }
      c.contentLength = Number(cl);
      if (c.contentLength > maxBody(c.method, c.target)) {
        fail(s, 413, "body_too_large");
        return false;
      }
    }
    c.headEnd = end + HEADER_END.length;
    const upgrade = c.headers.get("connection")?.toLowerCase() === "upgrade" ? opts.upgrade?.(c.method, c.target, c.headers) : null;
    if (upgrade) {
      takeOver(s, upgrade);
      return false;
    }
    return true;
  }

  const listener = Bun.listen<Conn>({
    hostname: opts.hostname,
    port: opts.port,
    allowHalfOpen: true, // a client may shut down its write side and still read the reply
    socket: {
      open(s) {
        let resolve!: () => void;
        const closedPromise = new Promise<void>((r) => (resolve = r));
        s.data = {
          buf: new Uint8Array(0),
          filled: 0,
          headEnd: -1,
          contentLength: 0,
          method: "",
          target: "",
          headers: new Map(),
          dispatched: false,
          out: null,
          stream: null,
          written: null,
          closed: false,
          onClose: resolve,
          closedPromise,
        };
        open++;
        if (open > maxConnections) {
          fail(s, 503, "too_many_connections");
          return;
        }
        s.timeout(requestTimeout);
      },
      data(s, chunk) {
        const c = s.data;
        if (c.stream) {
          if (!c.stream.push(Buffer.from(chunk))) s.pause();
          return;
        }
        if (c.dispatched) return; // one request per connection; ignore pipelined bytes
        if (c.headEnd < 0) {
          c.buf = concat(c.buf, chunk);
          if (!parseHead(s)) return;
          c.filled = c.buf.length;
          const total = c.headEnd + c.contentLength;
          if (c.buf.length < total) {
            const whole = new Uint8Array(total);
            whole.set(c.buf);
            c.buf = whole;
          }
        } else {
          const n = Math.min(chunk.length, c.buf.length - c.filled);
          c.buf.set(chunk.subarray(0, n), c.filled);
          c.filled += n;
        }
        if (c.filled - c.headEnd >= c.contentLength) void dispatch(s);
      },
      drain(s) {
        flush(s);
      },
      end(s) {
        // Client half-closed. If the request is incomplete it never will be.
        const c = s.data;
        if (c.stream) c.stream.push(null);
        else if (!c.dispatched) fail(s, 400, "incomplete_request");
      },
      timeout(s) {
        const c = s.data;
        if (!c.dispatched) fail(s, 408, "request_timeout");
        else s.terminate();
      },
      close(s) {
        const c = s.data;
        if (c.closed) return;
        c.closed = true;
        open--;
        c.stream?.destroy();
        c.onClose();
      },
      error(s, err) {
        console.error("socket error:", err);
      },
    },
  });
  return Object.assign(listener, { connections: () => open });
}
