import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { startServer } from "../src/app.ts";
import { Store } from "../src/store.ts";
import { MAX_VOICE_BODY, VOICE_MARKER, VoiceInbox, daemonRequest, tcpVoiceDaemon, wavDataBytes, type VoiceDaemon } from "../src/voice.ts";
import { rawRequest, tempStateDir } from "./helpers.ts";

/** A WAV like AVAudioRecorder writes: a filler chunk before `data`. */
function wav(pcmBytes: number, declared = pcmBytes): Uint8Array {
  const filler = 4044;
  const bytes = new Uint8Array(12 + 8 + filler + 8 + pcmBytes);
  const view = new DataView(bytes.buffer);
  const put = (o: number, s: string) => { for (let i = 0; i < 4; i++) bytes[o + i] = s.charCodeAt(i); };
  put(0, "RIFF");
  view.setUint32(4, bytes.length - 8, true);
  put(8, "WAVE");
  put(12, "FLLR");
  view.setUint32(16, filler, true);
  put(20 + filler, "data");
  view.setUint32(24 + filler, declared, true);
  return bytes;
}

class FakeDaemon implements VoiceDaemon {
  transcripts: (string | Error)[] = [];
  queueErrors: Error[] = [];
  transcribed = 0;
  queued: { queueId: string; convId: string; text: string; automated?: boolean }[] = [];
  async transcribe(): Promise<string> {
    this.transcribed++;
    const next = this.transcripts.shift() ?? "hello there";
    if (next instanceof Error) throw next;
    return next;
  }
  async queue(message: { queueId: string; convId: string; text: string; automated?: boolean }): Promise<void> {
    const err = this.queueErrors.shift();
    if (err) throw err;
    this.queued.push(message);
  }
}

const META = { createdAt: 1_000, durationMs: 2_000, retry: false };

let dir: string;
let daemon: FakeDaemon;
let inbox: VoiceInbox;

async function boot(now?: () => number, backoffMs = 1): Promise<VoiceInbox> {
  inbox = new VoiceInbox({ dir: join(dir, "voice"), convId: "conv", daemon, backoffMs, ...(now ? { now } : { now: () => 1_000 }) });
  await inbox.open();
  return inbox;
}

async function settled(id: string, state: string, timeoutMs = 2000): Promise<void> {
  const t0 = Date.now();
  while (inbox.status(id)?.state !== state) {
    if (Date.now() - t0 > timeoutMs) throw new Error(`still ${JSON.stringify(inbox.status(id))}, wanted ${state}`);
    await Bun.sleep(2);
  }
  await inbox.idle();
}

beforeEach(async () => {
  dir = await tempStateDir();
  daemon = new FakeDaemon();
});

afterEach(async () => {
  inbox?.stop();
  await inbox?.idle();
  await rm(dir, { recursive: true, force: true });
});

describe("wavDataBytes", () => {
  test("finds data past a filler chunk; a crash's placeholder size reads as what is on disk", () => {
    expect(wavDataBytes(wav(9000))).toBe(9000);
    expect(wavDataBytes(wav(9000, 0))).toBe(9000);
    expect(wavDataBytes(wav(9000, 0xffffffff))).toBe(9000);
    expect(wavDataBytes(new Uint8Array(40))).toBeNull();
  });
});

describe("delivery", () => {
  test("transcribes, queues an owner message with the marker, then drops the audio", async () => {
    await boot();
    expect(await inbox.receive("a1", wav(9000), META)).toEqual({ state: "pending" });
    await settled("a1", "delivered");
    expect(daemon.queued).toEqual([{ queueId: "action-voice-a1", convId: "conv", text: `${VOICE_MARKER}\nhello there` }]);
    expect(daemon.queued[0]!.automated).toBeUndefined();
    const files = await readdir(join(dir, "voice"));
    expect(files).toEqual(["a1.json"]);
  });

  test("a message delivered late says when it was recorded", async () => {
    await boot(() => 10 * 60_000 + 1_000);
    await inbox.receive("late", wav(9000), META);
    await settled("late", "delivered");
    expect(daemon.queued[0]!.text).toMatch(/^\[Action Button voice message, recorded .+\]\nhello there$/);
  });

  test("a retried upload delivers once", async () => {
    await boot();
    await inbox.receive("a1", wav(9000), META);
    await settled("a1", "delivered");
    expect(await inbox.receive("a1", wav(9000), META)).toEqual({ state: "delivered" });
    await inbox.idle();
    expect(daemon.queued).toHaveLength(1);
    expect(daemon.transcribed).toBe(1);
  });

  test("oldest recording first", async () => {
    daemon.transcribe = async function (this: FakeDaemon) { this.transcribed++; return `t${this.transcribed}`; }.bind(daemon);
    await boot(() => 5_000);
    // Both in before the worker starts its second pass.
    await Promise.all([
      inbox.receive("second", wav(9000), { ...META, createdAt: 2_000 }),
      inbox.receive("first", wav(9000), { ...META, createdAt: 1_000 }),
    ]);
    await settled("second", "delivered");
    await settled("first", "delivered");
    expect(daemon.queued).toHaveLength(2);
  });

  test("too short and no speech end without a retry and keep the audio", async () => {
    await boot();
    await inbox.receive("short", wav(100), META);
    await settled("short", "too_short");
    expect(daemon.transcribed).toBe(0);

    daemon.transcripts = ["   "];
    await inbox.receive("blank", wav(9000), META);
    await settled("blank", "no_speech");

    daemon.transcripts = [new Error("Transcription returned an empty result")];
    await inbox.receive("silent", wav(9000), META);
    await settled("silent", "no_speech");

    expect(daemon.queued).toEqual([]);
    expect(await stat(join(dir, "voice", "silent.wav"))).toBeTruthy();
  });

  test("a recording that ended without a transcript goes through again on retry", async () => {
    await boot();
    daemon.transcripts = ["  "];
    await inbox.receive("a1", wav(9000), META);
    await settled("a1", "no_speech");
    expect(await inbox.receive("a1", wav(9000), META)).toEqual({ state: "no_speech" });
    await inbox.receive("a1", wav(9000), { ...META, retry: true });
    await settled("a1", "delivered");
    expect(daemon.queued).toHaveLength(1);
  });

  test("transcription errors retry; a queue failure does not transcribe again", async () => {
    await boot(Date.now);
    daemon.transcripts = [new Error("provider 500")];
    daemon.queueErrors = [new Error("daemon: connection closed")];
    await inbox.receive("a1", wav(9000), META);
    await settled("a1", "delivered");
    expect(daemon.transcribed).toBe(2);
    expect(daemon.queued).toHaveLength(1);
  });

  test("stuck recordings tell the conversation once, tagged automated, and keep retrying", async () => {
    await boot(Date.now);
    daemon.transcripts = Array.from({ length: 7 }, () => new Error("provider down"));
    await inbox.receive("a1", wav(9000), META);
    await settled("a1", "delivered", 5000);
    const notices = daemon.queued.filter((m) => m.automated);
    expect(notices).toHaveLength(1);
    expect(notices[0]!.queueId).toBe("action-voice-stuck-a1");
    expect(notices[0]!.text).toContain("provider down");
    expect(daemon.queued.filter((m) => !m.automated)).toHaveLength(1);
  });

  test("survives a restart: pending work resumes, finished work stays answered", async () => {
    await boot(Date.now);
    daemon.transcripts = [new Error("down")];
    inbox.stop();
    const stopped = inbox;
    await stopped.receive("a1", wav(9000), META);
    await stopped.idle();

    await boot(Date.now);
    await settled("a1", "delivered");
    expect(daemon.queued).toHaveLength(1);
    inbox.stop();
    await inbox.idle();

    await boot();
    expect(inbox.status("a1")).toEqual({ state: "delivered" });
    expect(daemon.queued).toHaveLength(1);
  });

  test("discard removes the audio and the record", async () => {
    await boot();
    daemon.transcripts = ["  "];
    await inbox.receive("a1", wav(9000), META);
    await settled("a1", "no_speech");
    await inbox.discard("a1");
    expect(inbox.status("a1")).toBeNull();
    expect(await readdir(join(dir, "voice"))).toEqual([]);
  });
});

describe("routes", () => {
  let app: Awaited<ReturnType<typeof startServer>>;
  afterEach(() => app?.stop());

  async function serve(withInbox = true): Promise<number> {
    if (withInbox) await boot();
    app = await startServer({ store: new Store(dir), hostname: "127.0.0.1", port: 0, pollMs: 60_000, ...(withInbox ? { voice: inbox } : {}) });
    return app.port;
  }

  /** Writes the whole body through back-pressure, as the phone's channel does. */
  function put(port: number, path: string, body: Uint8Array): Promise<{ status: number; body: Uint8Array }> {
    const head = new TextEncoder().encode(`PUT ${path} HTTP/1.1\r\nHost: x\r\nContent-Type: audio/wav\r\nContent-Length: ${body.length}\r\n\r\n`);
    const payload = new Uint8Array(head.length + body.length);
    payload.set(head);
    payload.set(body, head.length);
    return new Promise((resolve, reject) => {
      let offset = 0;
      const chunks: Uint8Array[] = [];
      const pump = (s: { write(b: Uint8Array): number }) => {
        while (offset < payload.length) {
          const n = s.write(payload.subarray(offset, offset + 256 * 1024));
          if (n <= 0) return;
          offset += n;
        }
      };
      Bun.connect({
        hostname: "127.0.0.1", port,
        socket: {
          open: pump,
          drain: pump,
          data(_s, d) { chunks.push(new Uint8Array(d)); },
          close() {
            const all = Buffer.concat(chunks);
            const sep = all.indexOf("\r\n\r\n");
            if (sep < 0) return reject(new Error("no response"));
            resolve({ status: Number(all.subarray(9, 12).toString()), body: new Uint8Array(all.subarray(sep + 4)) });
          },
          error(_s, e) { reject(e); },
        },
      });
    });
  }

  const json = (r: { body: Uint8Array }) => JSON.parse(new TextDecoder().decode(r.body));

  test("upload, status, unknown ids and bad ids", async () => {
    const port = await serve();
    const up = await put(port, "/v1/voice/abc-1?createdAt=1000&durationMs=2000", wav(9000));
    expect(up.status).toBe(200);
    expect(["pending", "delivered"]).toContain(json(up).state);
    await settled("abc-1", "delivered");
    const got = await rawRequest(port, "GET /v1/voice/abc-1 HTTP/1.1\r\nHost: x\r\n\r\n");
    expect(json(got)).toEqual({ state: "delivered" });
    expect(daemon.queued[0]!.text).toBe(`${VOICE_MARKER}\nhello there`);
    expect((await rawRequest(port, "GET /v1/voice/none HTTP/1.1\r\nHost: x\r\n\r\n")).status).toBe(404);
    expect((await rawRequest(port, "GET /v1/voice/NOT..OK HTTP/1.1\r\nHost: x\r\n\r\n")).status).toBe(400);
    expect((await put(port, "/v1/voice/abc-2", new Uint8Array(0))).status).toBe(400);
  });

  test("a five-minute recording fits; the voice limit applies only to this route", async () => {
    const port = await serve();
    expect((await put(port, "/v1/voice/big", wav(9_600_000))).status).toBe(200);
    await settled("big", "delivered", 10_000);
    expect((await put(port, "/v1/voice/huge", new Uint8Array(MAX_VOICE_BODY + 1))).status).toBe(413);
    const report = `POST /v1/report HTTP/1.1\r\nHost: x\r\nContent-Length: ${70 * 1024}\r\n\r\n`;
    expect((await rawRequest(port, report)).status).toBe(413);
  }, 20_000);

  test("a slow upload stays alive past the request timeout while bytes keep coming", async () => {
    const { serve: rawServe } = await import("../src/http.ts");
    const server = rawServe({
      hostname: "127.0.0.1", port: 0, requestTimeout: 1, maxBodyBytes: 1024,
      handler: (req) => ({ status: 200, body: String(req.body.length) }),
    });
    const result = await new Promise<string>((resolve, reject) => {
      let text = "";
      Bun.connect({
        hostname: "127.0.0.1", port: server.port,
        socket: {
          open(s) {
            s.write("PUT /x HTTP/1.1\r\nHost: x\r\nContent-Length: 4\r\n\r\n");
            let sent = 0;
            const t = setInterval(() => { s.write("x"); if (++sent === 4) clearInterval(t); }, 500);
          },
          data(_s, d) { text += new TextDecoder().decode(d); },
          close() { resolve(text); },
          error(_s, e) { reject(e); },
        },
      });
    });
    server.stop(true);
    expect(result.startsWith("HTTP/1.1 200")).toBe(true);
    expect(result.endsWith("\r\n\r\n4")).toBe(true);
  });

  test("without an inbox the phone is told to keep its recording", async () => {
    const port = await serve(false);
    expect((await put(port, "/v1/voice/abc", wav(9000))).status).toBe(503);
  });
});

describe("daemon wire", () => {
  async function fakeDaemonServer(reply: (command: Record<string, any>, write: (line: unknown) => void) => void) {
    const seen: Record<string, any>[] = [];
    const server = Bun.listen<{ buf: string }>({
      hostname: "127.0.0.1", port: 0,
      socket: {
        open(s) { s.data = { buf: "" }; },
        data(s, d) {
          s.data.buf += new TextDecoder().decode(d);
          let end: number;
          while ((end = s.data.buf.indexOf("\n")) >= 0) {
            const command = JSON.parse(s.data.buf.slice(0, end));
            s.data.buf = s.data.buf.slice(end + 1);
            seen.push(command);
            reply(command, (line) => s.write(`${JSON.stringify(line)}\n`));
          }
        },
      },
    });
    return { seen, endpoint: { host: "127.0.0.1", port: server.port }, stop: () => server.stop(true) };
  }

  test("transcribe ignores broadcasts and the ack; queue is the owner's unless automated", async () => {
    const d = await fakeDaemonServer((cmd, write) => {
      write({ type: "conversation_updated", convId: "other" });
      write({ type: "ack", reqId: cmd.reqId });
      if (cmd.type === "transcribe_audio") write({ type: "transcription_result", reqId: cmd.reqId, text: "spoken" });
    });
    const client = tcpVoiceDaemon(d.endpoint);
    expect(await client.transcribe(new Uint8Array([1, 2, 3]))).toBe("spoken");
    await client.queue({ queueId: "action-voice-x", convId: "conv", text: "hi" });
    await client.queue({ queueId: "action-voice-stuck-x", convId: "conv", text: "stuck", automated: true });
    d.stop();
    expect(d.seen[0]).toMatchObject({ type: "transcribe_audio", audioBase64: "AQID", mimeType: "audio/wav" });
    expect(d.seen[1]).toMatchObject({ type: "queue_message", queueId: "action-voice-x", convId: "conv", text: "hi", timing: "next-turn" });
    expect(d.seen[1]!.delegation).toBeUndefined();
    expect(d.seen[2]!.delegation).toBe(true);
  });

  test("a daemon error, a dead socket and silence each reject", async () => {
    const d = await fakeDaemonServer((cmd, write) => {
      if (cmd.type === "transcribe_audio") write({ type: "error", reqId: cmd.reqId, message: "Voice transcription failed: empty result" });
    });
    await expect(tcpVoiceDaemon(d.endpoint).transcribe(new Uint8Array([1]))).rejects.toThrow("empty result");
    await expect(daemonRequest(d.endpoint, { type: "silence" }, () => undefined, 50)).rejects.toThrow("no answer");
    d.stop();
    await expect(tcpVoiceDaemon({ host: "127.0.0.1", port: 9 }).queue({ queueId: "q", convId: "c", text: "t" })).rejects.toThrow();
  });
});
