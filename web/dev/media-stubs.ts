/**
 * Dev-bridge stand-ins for the native `media.*` and `audio.*` methods, useful
 * enough to e2e the attachment and voice flows in a desktop browser:
 *
 * - media.pickPhotos / takePhoto / clipboardImage → generated PNG test images
 *   (distinct colours per call); pickDocuments → a small Markdown file with
 *   extracted text; media.save → logged.
 * - audio.* → a fake recorder: `audio.level` events at ~20 Hz while
 *   "recording", 16 kHz mono 16-bit WAV files of silence (or speech from
 *   `say` / `espeak-ng` after `POST /__dev/audio?say=…`), kept under
 *   `<storage>-audio/` until `audio.delete`, like the native shell.
 *
 * HTTP hooks (see bridge-server.ts):
 *   POST /__dev/media  {"method":"media.pickDocuments","result":{…}} | {"method":…,"error":"cancelled: …"}
 *                      overrides the next call of that method (queue, FIFO)
 *   POST /__dev/audio?say=hello%20there   the next recording(s) contain this speech (say= clears)
 *   POST /__dev/audio?durationMs=60       recordings are silence of this length (durationMs= clears)
 *   POST /__dev/audio-interrupt?reason=interruption   the system stops the current recording
 *   POST /__dev/audio-permission?status=denied        permission answer (default granted)
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deflateSync } from "node:zlib";

type Emit = (events: unknown[]) => void;

interface Recording { recordingId: string; mimeType: string; durationMs: number; sizeBytes: number; createdAt: number }

export function createMediaStubs(opts: { dir: string; emit: Emit }) {
  const audioDir = opts.dir;
  mkdirSync(audioDir, { recursive: true });
  const overrides = new Map<string, { result?: unknown; error?: string }[]>();
  let photoSeq = 0;
  let permission: "granted" | "denied" | "undetermined" = "granted";
  let sayText: string | null = null;
  let forcedDurationMs: number | null = null;
  let active: { id: string; startedAt: number; timer: ReturnType<typeof setInterval> } | null = null;

  const wavPath = (id: string) => join(audioDir, `${id.replace(/[^A-Za-z0-9._-]/g, "_")}.wav`);
  const metaPath = (id: string) => join(audioDir, `${id.replace(/[^A-Za-z0-9._-]/g, "_")}.json`);

  function takeOverride(method: string): { result?: unknown; error?: string } | undefined {
    const q = overrides.get(method);
    const next = q?.shift();
    if (q && !q.length) overrides.delete(method);
    return next;
  }

  function image(name: string) {
    photoSeq += 1;
    const png = testPNG(480, 320, photoSeq);
    return { name, mimeType: "image/png", sizeBytes: png.length, base64: png.toString("base64"), width: 480, height: 320 };
  }

  async function finishRecording(): Promise<Recording> {
    if (!active) throw "failed: not recording";
    const { id, startedAt, timer } = active;
    clearInterval(timer);
    active = null;
    const durationMs = Math.max(0, Date.now() - startedAt);
    let wav: Buffer | null = null;
    if (sayText) wav = await speechWAV(sayText).catch(() => null);
    if (!wav) wav = silenceWAV(forcedDurationMs ?? durationMs);
    writeFileSync(wavPath(id), wav);
    const rec: Recording = { recordingId: id, mimeType: "audio/wav", durationMs: wavDurationMs(wav), sizeBytes: wav.length, createdAt: startedAt };
    writeFileSync(metaPath(id), JSON.stringify(rec));
    return rec;
  }

  function list(): Recording[] {
    if (!existsSync(audioDir)) return [];
    return readdirSync(audioDir)
      .filter((f) => f.endsWith(".json"))
      .map((f) => { try { return JSON.parse(readFileSync(join(audioDir, f), "utf8")) as Recording; } catch { return null; } })
      .filter((r): r is Recording => !!r && existsSync(wavPath(r.recordingId)))
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  /** Returns undefined when the method is not a media/audio method. */
  async function handle(method: string, p: any): Promise<{ value: unknown } | undefined> {
    if (!method.startsWith("media.") && !method.startsWith("audio.")) return undefined;
    const o = takeOverride(method);
    if (o) {
      if (o.error) throw o.error;
      return { value: o.result ?? null };
    }
    switch (method) {
      case "media.pickPhotos": {
        const n = Math.max(1, Math.min(2, Number(p?.limit ?? 10)));
        return { value: { files: Array.from({ length: n }, (_, i) => image(`IMG_${String(photoSeq + i + 1).padStart(4, "0")}.png`)) } };
      }
      case "media.takePhoto":
        return { value: { files: [image("Camera photo.png")] } };
      case "media.clipboardImage":
        return { value: { files: [image("Pasted image.png")] } };
      case "media.pickDocuments": {
        const text = "# Dev notes\n\nThis document came from the dev bridge.\nIt has a few lines of text so the phone can attach it.\n";
        const bytes = Buffer.from(text, "utf8");
        return { value: { files: [{ name: "dev-notes.md", mimeType: "text/markdown", sizeBytes: bytes.length, base64: bytes.toString("base64"), text, textTruncated: false }] } };
      }
      case "media.save":
        console.log("[media.save]", p?.name, p?.mimeType, `${Math.round(String(p?.base64 ?? "").length * 0.75 / 1024)} KB`);
        return { value: { saved: true } };
      case "audio.permission":
        if (p?.request && permission === "undetermined") permission = "granted";
        return { value: { status: permission } };
      case "audio.start": {
        if (permission !== "granted") throw "denied: microphone access denied";
        if (active) throw "failed: already recording";
        const id = `rec-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
        const startedAt = Date.now();
        let phase = 0;
        const timer = setInterval(() => {
          phase += 1;
          // Speech-like bursts: syllables over a quiet floor.
          const syllable = Math.max(0, Math.sin(phase / 2.3)) * (0.35 + 0.6 * Math.abs(Math.sin(phase / 7.1)));
          const level = phase % 40 < 8 ? 0 : Math.min(1, syllable + Math.random() * 0.08);
          opts.emit([{ type: "audio.level", level, recordingId: id, elapsedMs: Date.now() - startedAt }]);
        }, 50);
        active = { id, startedAt, timer };
        return { value: { recordingId: id } };
      }
      case "audio.stop":
        return { value: await finishRecording() };
      case "audio.cancel":
        if (active) {
          clearInterval(active.timer);
          active = null;
        }
        return { value: null };
      case "audio.list":
        return { value: { recordings: list() } };
      case "audio.read": {
        const f = wavPath(String(p?.recordingId));
        if (!existsSync(f)) throw "failed: recording not found";
        return { value: { base64: readFileSync(f).toString("base64"), mimeType: "audio/wav" } };
      }
      case "audio.delete":
        rmSync(wavPath(String(p?.recordingId)), { force: true });
        rmSync(metaPath(String(p?.recordingId)), { force: true });
        return { value: null };
      case "audio.play": {
        const rec = list().find((r) => r.recordingId === p?.recordingId);
        setTimeout(() => opts.emit([{ type: "audio.playbackEnded", recordingId: p?.recordingId }]), Math.min(rec?.durationMs ?? 500, 10_000));
        return { value: null };
      }
      case "audio.stopPlayback":
        return { value: null };
      default:
        return undefined;
    }
  }

  /** Dev HTTP hooks; returns undefined for other paths. */
  async function http(req: Request, url: URL): Promise<Response | undefined> {
    if (url.pathname === "/__dev/media" && req.method === "POST") {
      const body = (await req.json()) as { method: string; result?: unknown; error?: string };
      const q = overrides.get(body.method) ?? [];
      q.push({ ...(body.result !== undefined ? { result: body.result } : {}), ...(body.error ? { error: body.error } : {}) });
      overrides.set(body.method, q);
      return Response.json({ ok: true, queued: q.length });
    }
    if (url.pathname === "/__dev/audio") {
      if (url.searchParams.has("say")) sayText = url.searchParams.get("say") || null;
      if (url.searchParams.has("durationMs")) forcedDurationMs = Number(url.searchParams.get("durationMs")) || null;
      return Response.json({ ok: true, say: sayText, durationMs: forcedDurationMs });
    }
    if (url.pathname === "/__dev/audio-permission") {
      const s = url.searchParams.get("status");
      if (s === "granted" || s === "denied" || s === "undetermined") permission = s;
      return Response.json({ ok: true, status: permission });
    }
    if (url.pathname === "/__dev/audio-interrupt") {
      if (!active) return Response.json({ ok: false, error: "not recording" });
      const reason = url.searchParams.get("reason") ?? "interruption";
      const rec = await finishRecording();
      opts.emit([{ type: "audio.interrupted", recordingId: rec.recordingId, reason }]);
      return Response.json({ ok: true, recording: rec });
    }
    return undefined;
  }

  function dispose(): void {
    if (active) clearInterval(active.timer);
    active = null;
  }

  return { handle, http, dispose, list, get recording() { return active?.id ?? null; } };
}

// ── test media ──────────────────────────────────────────────────────

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

/** A recognisable RGB test card: diagonal gradient, hue varying by `seed`, a grid and a disc. */
export function testPNG(w: number, h: number, seed: number): Buffer {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  const hue = (seed * 67) % 360;
  const [r0, g0, b0] = hsl(hue, 0.55, 0.45);
  const [r1, g1, b1] = hsl((hue + 140) % 360, 0.6, 0.6);
  for (let y = 0; y < h; y++) {
    const row = y * (w * 3 + 1);
    raw[row] = 0;
    for (let x = 0; x < w; x++) {
      const t = (x / w + y / h) / 2;
      let r = r0 + (r1 - r0) * t, g = g0 + (g1 - g0) * t, b = b0 + (b1 - b0) * t;
      if (x % 40 === 0 || y % 40 === 0) { r *= 0.8; g *= 0.8; b *= 0.8; }
      const dx = x - w * 0.62, dy = y - h * 0.45;
      if (dx * dx + dy * dy < (h * 0.22) ** 2) { r = 245; g = 240; b = 225; }
      const i = row + 1 + x * 3;
      raw[i] = r; raw[i + 1] = g; raw[i + 2] = b;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

function hsl(h: number, s: number, l: number): [number, number, number] {
  const k = (n: number) => (n + h / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n: number) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  return [Math.round(f(0) * 255), Math.round(f(8) * 255), Math.round(f(4) * 255)];
}

/** 16 kHz mono 16-bit PCM WAV of silence (the native recording format). */
export function silenceWAV(durationMs: number): Buffer {
  const samples = Math.round((16000 * durationMs) / 1000);
  const data = Buffer.alloc(samples * 2);
  return Buffer.concat([wavHeader(data.length), data]);
}

function wavHeader(dataBytes: number): Buffer {
  const h = Buffer.alloc(44);
  h.write("RIFF", 0, "ascii");
  h.writeUInt32LE(36 + dataBytes, 4);
  h.write("WAVE", 8, "ascii");
  h.write("fmt ", 12, "ascii");
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(16000, 24);
  h.writeUInt32LE(32000, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write("data", 36, "ascii");
  h.writeUInt32LE(dataBytes, 40);
  return h;
}

function wavDurationMs(wav: Buffer): number {
  return Math.round(((wav.length - 44) / 32000) * 1000);
}

/** Speech via macOS `say`, as 16 kHz mono 16-bit WAV. */
async function speechWAV(text: string): Promise<Buffer> {
  const out = join(process.env.TMPDIR ?? "/tmp", `exo-dev-say-${Date.now()}.wav`);
  const say = ["/usr/bin/say", "-o", out, "--file-format=WAVE", "--data-format=LEI16@16000", text];
  // Linux: espeak-ng speaks at 22 kHz; ffmpeg makes it what the shell records.
  const linux = ["sh", "-c", 'espeak-ng --stdout "$1" | ffmpeg -v error -i - -ar 16000 -ac 1 -c:a pcm_s16le "$2"', "sh", text, out];
  const proc = Bun.spawn(existsSync(say[0]!) ? say : linux, { stdout: "ignore", stderr: "ignore" });
  if ((await proc.exited) !== 0 || !existsSync(out) || statSync(out).size < 100) throw new Error("say failed");
  const wav = readFileSync(out);
  rmSync(out, { force: true });
  return wav;
}
