// Action Button voice inbox (docs/ACTION_VOICE.md). The phone uploads a finished
// recording once; from then on whale owns the work, so a phone that iOS suspends
// seconds later still gets its message delivered. A recording is transcribed by
// the daemon and queued to the target conversation as an owner message under a
// queue id derived from its recording id, which makes every retry safe.

import { mkdir, readdir, readFile, rename, rm, open } from "node:fs/promises";
import { connect } from "node:net";
import { join } from "node:path";

export const VOICE_ID_RE = /^[a-z0-9-]{1,64}$/;
/** Five minutes of 16 kHz mono 16-bit PCM is 9.6 MB; the rest is headroom for a recording that overran before a crash. */
export const MAX_VOICE_BODY = 12 * 1024 * 1024;
export const VOICE_MARKER = "[Action Button voice message]";
/** 16 kHz mono 16-bit: 150 ms of audio (web/src/state/voice.ts). */
const MIN_PCM_BYTES = 4_800;
const BACKOFF_MS = [5_000, 15_000, 60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000];
/** Tries (about 21 minutes) before the target conversation is told a recording is stuck. */
const NOTICE_AFTER_ATTEMPTS = 5;
const GIVE_UP_AFTER_MS = 7 * 24 * 60 * 60_000;
const DELIVERED_RECORD_TTL_MS = 30 * 24 * 60 * 60_000;
/** A message this late says when it was recorded. */
const LATE_AFTER_MS = 2 * 60_000;

export type VoiceState = "pending" | "delivered" | "no_speech" | "too_short" | "failed";

export type VoiceRecord = {
  id: string;
  state: VoiceState;
  createdAt: number;
  receivedAt: number;
  durationMs: number;
  attempts: number;
  nextAttemptAt: number;
  /** Kept between a good transcription and a confirmed queue, so a retry doesn't pay for it twice. */
  transcript?: string;
  error?: string;
  noticeSent?: boolean;
  deliveredAt?: number;
};

/** What the inbox needs from the daemon. */
export type VoiceDaemon = {
  transcribe(audio: Uint8Array, signal?: AbortSignal): Promise<string>;
  /** Idempotent by `queueId`. `automated` tags it as not typed by the owner; `read`: he has read the chat. */
  queue(message: { queueId: string; convId: string; text: string; automated?: boolean; read?: boolean }, signal?: AbortSignal): Promise<void>;
};

export type VoiceStatus = { state: VoiceState; error?: string };

export type VoiceInboxOptions = {
  dir: string;
  convId: string;
  daemon: VoiceDaemon;
  now?: () => number;
  /** Test hook: every retry waits this long instead of the backoff. */
  backoffMs?: number;
};

/** Bytes of the WAV `data` chunk, or null when this isn't a WAV file. Tolerates AVAudioRecorder's FLLR chunk and a placeholder size. */
export function wavDataBytes(bytes: Uint8Array): number | null {
  const tag = (o: number) => String.fromCharCode(...bytes.subarray(o, o + 4));
  if (bytes.length < 12 || tag(0) !== "RIFF" || tag(8) !== "WAVE") return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const size = view.getUint32(offset + 4, true);
    if (tag(offset) === "data") return Math.min(size || Number.MAX_SAFE_INTEGER, bytes.length - offset - 8);
    offset += 8 + size + (size & 1);
  }
  return null;
}

/** The daemon reports silence as an error ("…returned an empty result"). */
function isNoSpeech(message: string): boolean {
  return /empty (result|transcript)|no speech/i.test(message);
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export class VoiceInbox {
  private readonly dir: string;
  private readonly convId: string;
  private readonly daemon: VoiceDaemon;
  private readonly now: () => number;
  private readonly backoffOverride?: number;
  private readonly records = new Map<string, VoiceRecord>();
  private readonly discarded = new Set<string>();
  private readonly writes = new Map<string, Promise<void>>();
  private active?: { id: string; controller: AbortController };
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running: Promise<void> | null = null;
  private again = false;
  private stopped = false;

  constructor(opts: VoiceInboxOptions) {
    this.dir = opts.dir;
    this.convId = opts.convId;
    this.daemon = opts.daemon;
    this.now = opts.now ?? Date.now;
    this.backoffOverride = opts.backoffMs;
  }

  async open(): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    for (const name of await readdir(this.dir)) {
      const path = join(this.dir, name);
      if (name.endsWith(".tmp")) await rm(path, { force: true });
      if (!name.endsWith(".discarded")) continue;
      const id = name.slice(0, -".discarded".length);
      if (!VOICE_ID_RE.test(id)) continue;
      // DELETE may have committed just before a crash. Never start an old job
      // until any matching marker has taken precedence over its audio and JSON.
      await this.removeRecording(id);
      const when = Number(await readFile(path, "utf8"));
      if (this.now() - when > DELIVERED_RECORD_TTL_MS) await rm(path, { force: true });
      else this.discarded.add(id);
    }
    for (const name of await readdir(this.dir)) {
      if (!name.endsWith(".json")) continue;
      try {
        const record = JSON.parse(await readFile(join(this.dir, name), "utf8")) as VoiceRecord;
        if (VOICE_ID_RE.test(record.id)) this.records.set(record.id, record);
      } catch (err) {
        console.error(`voice: unreadable record ${name}: ${messageOf(err)}`);
      }
    }
    await this.prune();
    this.kick();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /** Resolves when no work is running; for tests and a clean shutdown. */
  async idle(): Promise<void> {
    while (this.running) await this.running;
  }

  status(id: string): VoiceStatus | null {
    const record = this.records.get(id);
    if (!record) return null;
    return { state: record.state, ...(record.error ? { error: record.error } : {}) };
  }

  /**
   * Durable before it answers. An id already held keeps its state and its bytes,
   * so a retried upload can never deliver twice; `retry` puts one that ended
   * without a transcript through again. A discarded id returns null.
   */
  receive(id: string, audio: Uint8Array, meta: { createdAt: number; durationMs: number; retry: boolean }): Promise<VoiceStatus | null> {
    return this.serialize(id, async () => {
      if (this.discarded.has(id)) return null;
      const existing = this.records.get(id);
      if (existing && (!meta.retry || existing.state === "pending" || existing.state === "delivered")) return this.status(id);
      // A manual retry can follow a week of queue failures. Keep the words
      // and timestamp from the successful transcription, even across restart.
      const original = existing?.transcript ? existing : undefined;
      if (!original) await this.writeDurably(this.audioPath(id), audio);
      const now = this.now();
      const record: VoiceRecord = {
        id,
        state: "pending",
        createdAt: original?.createdAt ?? meta.createdAt,
        receivedAt: now,
        durationMs: original?.durationMs ?? meta.durationMs,
        attempts: 0,
        nextAttemptAt: now,
        ...(original && { transcript: original.transcript, noticeSent: original.noticeSent }),
      };
      await this.writeDurably(this.recordPath(id), JSON.stringify(record));
      if (this.discarded.has(id)) return null;
      this.records.set(id, record);
      this.kick();
      return this.status(id);
    });
  }

  discard(id: string): Promise<void> {
    // Invalidate queued work before waiting for any file I/O. Bytes already
    // handed to the daemon cannot be withdrawn, but they must never be retried.
    this.discarded.add(id);
    this.records.delete(id);
    if (this.active?.id === id) this.active.controller.abort();
    return this.serialize(id, async () => {
      // A DELETE can beat a slow PUT on a separate channel, even across restart.
      try {
        await this.writeDurably(join(this.dir, `${id}.discarded`), String(this.now()));
      } finally {
        await this.removeRecording(id);
      }
    });
  }

  private async removeRecording(id: string): Promise<void> {
    const paths = [this.recordPath(id), this.audioPath(id)];
    await Promise.all(paths.flatMap(path => [rm(path, { force: true }), rm(`${path}.tmp`, { force: true })]));
  }

  /** One writer per recording, including the initial existence check. Never
   * hold the writer while waiting on the daemon or unrelated recordings. */
  private async serialize<T>(id: string, run: () => Promise<T>): Promise<T> {
    const operation = (this.writes.get(id) ?? Promise.resolve()).then(run);
    const tail = operation.then(() => {}, () => {});
    this.writes.set(id, tail);
    try {
      return await operation;
    } finally {
      if (this.writes.get(id) === tail) this.writes.delete(id);
    }
  }

  private audioPath(id: string): string {
    return join(this.dir, `${id}.wav`);
  }

  private recordPath(id: string): string {
    return join(this.dir, `${id}.json`);
  }

  private async writeDurably(path: string, bytes: Uint8Array | string): Promise<void> {
    const tmp = `${path}.tmp`;
    const file = await open(tmp, "w", 0o600);
    try {
      await file.writeFile(bytes);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(tmp, path);
  }

  private save(record: VoiceRecord, next = record): Promise<boolean> {
    return this.serialize(record.id, async () => {
      if (this.records.get(record.id) !== record) return false;
      await this.writeDurably(this.recordPath(record.id), JSON.stringify(next));
      if (this.records.get(record.id) !== record) return false;
      this.records.set(record.id, next);
      return true;
    });
  }

  /** Delivered audio goes at once (prune), its record stays long enough to answer a late retry. */
  private async prune(): Promise<void> {
    const now = this.now();
    for (const record of [...this.records.values()]) {
      if (record.state === "delivered") {
        await rm(this.audioPath(record.id), { force: true });
        if (now - (record.deliveredAt ?? record.receivedAt) > DELIVERED_RECORD_TTL_MS) {
          this.records.delete(record.id);
          await rm(this.recordPath(record.id), { force: true });
        }
      }
    }
  }

  private kick(): void {
    if (this.stopped) return;
    if (this.running) {
      this.again = true;
      return;
    }
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.running = this.work()
      .catch((err) => console.error(`voice: worker failed: ${messageOf(err)}`))
      .finally(() => {
        this.running = null;
        if (this.again) {
          this.again = false;
          this.kick();
        } else {
          this.scheduleNext();
        }
      });
  }

  private scheduleNext(): void {
    if (this.stopped) return;
    const pending = [...this.records.values()].filter((r) => r.state === "pending");
    if (!pending.length) return;
    const next = Math.min(...pending.map((r) => r.nextAttemptAt));
    this.timer = setTimeout(() => this.kick(), Math.max(0, next - this.now()));
  }

  /** Oldest first: messages arrive in the order they were spoken. */
  private async work(): Promise<void> {
    const pending = [...this.records.values()]
      .filter((r) => r.state === "pending" && r.nextAttemptAt <= this.now())
      .sort((a, b) => a.createdAt - b.createdAt);
    for (const record of pending) {
      if (this.stopped) return;
      if (this.records.get(record.id) !== record) continue;
      const controller = new AbortController();
      this.active = { id: record.id, controller };
      try {
        await this.process(record, controller.signal);
      } finally {
        this.active = undefined;
      }
    }
  }

  private async process(record: VoiceRecord, signal: AbortSignal): Promise<void> {
    try {
      if (record.transcript === undefined) {
        const audio = new Uint8Array(await readFile(this.audioPath(record.id)));
        if (signal.aborted) return;
        const pcm = wavDataBytes(audio);
        if (pcm !== null && pcm < MIN_PCM_BYTES) return await this.settle(record, "too_short");
        const text = (await this.daemon.transcribe(audio, signal)).trim();
        if (signal.aborted) return;
        if (!text) return await this.settle(record, "no_speech");
        record.transcript = text;
        if (!await this.save(record) || signal.aborted) return;
      }
      await this.daemon.queue({ queueId: `action-voice-${record.id}`, convId: this.convId, text: this.messageText(record, record.transcript) }, signal);
      if (signal.aborted) return;
      const delivered: VoiceRecord = { ...record, state: "delivered", deliveredAt: this.now() };
      delete delivered.transcript;
      delete delivered.error;
      if (!await this.save(record, delivered)) return;
      await rm(this.audioPath(record.id), { force: true });
      console.log(`voice: delivered ${record.id} (${record.durationMs} ms)`);
    } catch (err) {
      if (signal.aborted || this.records.get(record.id) !== record) return;
      const message = messageOf(err);
      if (record.transcript === undefined && isNoSpeech(message)) return await this.settle(record, "no_speech");
      await this.retryLater(record, message, signal);
    }
  }

  private messageText(record: VoiceRecord, transcript: string): string {
    const late = this.now() - record.createdAt > LATE_AFTER_MS;
    const when = new Date(record.createdAt).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
    return `${late ? `${VOICE_MARKER.slice(0, -1)}, recorded ${when}]` : VOICE_MARKER}\n${transcript}`;
  }

  private async settle(record: VoiceRecord, state: VoiceState): Promise<void> {
    const next = { ...record, state };
    delete next.transcript;
    if (!await this.save(record, next)) return;
    console.log(`voice: ${record.id} ended ${state}`);
  }

  private async retryLater(record: VoiceRecord, error: string, signal: AbortSignal): Promise<void> {
    record.attempts += 1;
    record.error = error.slice(0, 500);
    const now = this.now();
    if (now - record.receivedAt > GIVE_UP_AFTER_MS) {
      record.state = "failed";
    } else {
      const backoff = this.backoffOverride ?? BACKOFF_MS[Math.min(record.attempts - 1, BACKOFF_MS.length - 1)]!;
      record.nextAttemptAt = now + backoff;
    }
    console.error(`voice: ${record.id} attempt ${record.attempts}: ${record.error}`);
    if (record.attempts >= NOTICE_AFTER_ATTEMPTS && !record.noticeSent) {
      try {
        await this.daemon.queue({
          queueId: `action-voice-stuck-${record.id}`,
          convId: this.convId,
          automated: true,
          text: `An Action Button voice message recorded ${new Date(record.createdAt).toISOString()} could not be delivered after ${record.attempts} tries: ${record.error}. It is still being retried. The audio is in ${this.audioPath(record.id)}.`,
        }, signal);
        if (signal.aborted) return;
        record.noticeSent = true;
      } catch (err) {
        if (signal.aborted) return;
        console.error(`voice: stuck notice failed: ${messageOf(err)}`);
      }
    }
    await this.save(record);
  }
}

/** One request per connection over the daemon's NDJSON socket (docs/daemon-ipc.md). */
export function daemonRequest(
  endpoint: { host: string; port: number },
  command: Record<string, unknown>,
  settled: (event: Record<string, unknown>) => unknown,
  timeoutMs: number,
  signal?: AbortSignal,
  /** Goes first and gets no answer. */
  before?: Record<string, unknown>,
): Promise<unknown> {
  const reqId = `phone-voice-${crypto.randomUUID()}`;
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const socket = connect(endpoint.port, endpoint.host);
    let buffer = "";
    let finished = false;
    const finish = (fn: () => void) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      socket.destroy();
      fn();
    };
    const timer = setTimeout(() => finish(() => reject(new Error(`daemon: no answer to ${String(command.type)} in ${timeoutMs} ms`))), timeoutMs);
    const abort = () => finish(() => reject(signal?.reason));
    signal?.addEventListener("abort", abort, { once: true });
    socket.setEncoding("utf8");
    socket.on("connect", () => {
      if (!finished) socket.write(`${before ? `${JSON.stringify(before)}\n` : ""}${JSON.stringify({ ...command, reqId })}\n`);
    });
    socket.on("error", (err) => finish(() => reject(err)));
    socket.on("close", () => finish(() => reject(new Error("daemon: connection closed"))));
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      let end: number;
      while ((end = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        // Broadcasts can be large and arrive at any time: parse only what answers us.
        if (!line.includes(reqId)) continue;
        let event: Record<string, unknown>;
        try {
          event = JSON.parse(line);
        } catch {
          continue;
        }
        if (event.reqId !== reqId) continue;
        if (event.type === "error") return finish(() => reject(new Error(String(event.message ?? "daemon error"))));
        const value = settled(event);
        if (value !== undefined) return finish(() => resolve(value));
      }
    });
  });
}

export function tcpVoiceDaemon(endpoint: { host: string; port: number }): VoiceDaemon {
  return {
    async transcribe(audio, signal) {
      const text = await daemonRequest(
        endpoint,
        { type: "transcribe_audio", audioBase64: Buffer.from(audio).toString("base64"), mimeType: "audio/wav", filename: "audio.wav" },
        (event) => (event.type === "transcription_result" ? String(event.text ?? "") : undefined),
        180_000,
        signal,
      );
      return text as string;
    },
    async queue({ queueId, convId, text, automated, read }, signal) {
      await daemonRequest(
        endpoint,
        { type: "queue_message", queueId, convId, text, timing: "next-turn", ...(automated ? { delegation: true } : {}) },
        (event) => (event.type === "ack" ? true : undefined),
        30_000,
        signal,
        read ? { type: "set_conversation_unread", convId, unread: false } : undefined,
      );
    },
  };
}
