/**
 * Recording (PAR-243…250) with the shell's `audio.*`, in one of two modes:
 *
 * - `message` (the mic): hold to talk, release to send. The recording itself
 *   is the message (state/voice-notes.ts); the daemon transcribes it. A short
 *   tap, or sliding up, keeps recording hands-free. Sliding left discards it.
 * - `dictation` ("+"): the daemon's `transcribe_audio` turns it into text in
 *   the draft the recording started from.
 *
 * Safety rules (old app `ChatComposerVoiceRecorder.swift`):
 * - A recording is deleted only once its message is in protected storage or a
 *   non-empty transcript was inserted, or when the user explicitly
 *   cancels/discards it. Too short, no speech, errors,
 *   interruptions, backgrounding, leaving the chat and relaunch all keep it as
 *   the draft's *saved recording* (Retry voice / Discard recording).
 * - One saved recording per draft; a new one is blocked until it is resolved.
 * - Each transcription attempt has an id, so a late result never lands in a
 *   cancelled attempt or a different draft (PAR-250).
 *
 * The shell has no pause: pause stops the native segment and resume starts a
 * new one; segments are joined (util/wav.ts) before upload. The shell keeps
 * the screen awake while it records and restores the idle timer itself
 * (PAR-245). Saved recordings are tracked under `voice/<draftId>` and
 * cross-checked against `audio.list` on launch.
 */
import { batch, signal, type Signal } from "@preact/signals";
import type { Recording } from "../bridge/types";
import { RequestTimeoutError } from "../daemon/client";
import type { TranscriptionResultEvent } from "../daemon/types";
import { readVoiceWav, voiceMs } from "../daemon/protocol/voice-audio";
import { base64ToBytes, bytesToBase64, concatWav, wavDataBytes } from "../util/wav";
import type { App } from "./app";
import { voiceItem } from "./voice-notes";
import { MAX_DRAFT_CHARS, storageId, type Draft } from "./drafts";
import { uuid } from "../util/id";
import { keySegment, ProtectedFiles } from "./persist";

interface ProvisionalInsertion {
  restoredFrom: Draft["restoredFrom"];
  confirmed?: () => void;
  undo(): void;
}

export type VoiceMode = "message" | "dictation";
export type VoicePhase = "idle" | "permission" | "recording" | "paused" | "transcribing";

export const MAX_RECORDING_MS = 5 * 60_000;
export const TRANSCRIBE_TIMEOUT_MS = 90_000;
/** 16 kHz mono 16-bit: 150 ms of audio. */
const MIN_PCM_BYTES = 4_800;
/** A message shorter than this is a slip of the thumb. */
const MIN_MESSAGE_MS = 500;
export const WAVEFORM_SAMPLES = 36;

export const VOICE_TEXT = {
  permission: "Microphone access is off for this app.",
  saved: "Voice recording",
  blocked: "Send or discard the saved recording first.",
  limit: "Five-minute recording limit reached.",
  interrupted: "The recording was interrupted.",
  tooShort: "The recording was too short to transcribe.",
  noSpeech: "No speech was detected in the recording.",
  timeout: "Voice transcription took too long. Try again.",
  couldNotStart: "The microphone recording could not start.",
  storage: "The transcript could not be saved. Your recording is still available.",
  incomplete: "The recording could not be read in full.",
  offline: "Connect to Exocortex to transcribe voice.",
  busy: "Another recording is in progress.",
} as const;

interface LiveSession {
  draftId: string;
  mode: VoiceMode;
  storage: Pick<SavedVoice, "draftId" | "recoveredFor">;
  phase: "permission" | "recording" | "paused";
  /** Finished native segments, in order. */
  segments: Recording[];
  /** Native recording in progress. */
  current: string | null;
  /** Wall clock when `current` started (fallback when no level events arrive). */
  currentStartedAt: number;
  attempt: number;
}

export interface SavedVoice {
  v: 1;
  draftId: string;
  /** Present when the owning draft differs from the recording's storage key. */
  recoveredFor?: string;
  /** Older ones were all dictations. */
  mode?: VoiceMode;
  segments: Recording[];
  /** A native recording that was in progress when this was written (crash safety). */
  current?: string;
  updatedAt: number;
}

export class VoiceStore {
  readonly live = signal<LiveSession | null>(null);
  /** Mic level history for the waveform (0…1, newest last). */
  readonly samples = signal<readonly number[]>(new Array(WAVEFORM_SAMPLES).fill(0));
  /** Recorded time across segments, ms. */
  readonly elapsedMs = signal(0);
  readonly saved = signal<ReadonlyMap<string, SavedVoice>>(new Map());
  /** The thumb is on the mic: how far it slid towards discard and hands-free, 0…1. */
  readonly hold = signal<{ draftId: string; left: number; up: number } | null>(null);
  /** Recordings on their way into a message (their storage keys). */
  private readonly sending = signal<ReadonlySet<string>>(new Set());
  /** Running transcriptions: draftId → attempt. */
  readonly jobs = signal<ReadonlyMap<string, AbortController>>(new Map());
  /** Bumped with the draft id after a transcript is inserted (the composer refocuses). */
  readonly inserted = signal<{ draftId: string; seq: number } | null>(null);
  private readonly errors = new Map<string, Signal<string | null>>();
  private readonly undoInsert = new Map<string, ProvisionalInsertion>();
  private attemptSeq = 0;
  private ticker: ReturnType<typeof setInterval> | null = null;
  private lastLevelAt = 0;
  private readonly manifests = new ProtectedFiles("voice/");
  private readonly stops = new WeakMap<LiveSession, Promise<Recording | null>>();
  private starting: Promise<void> | null = null;

  constructor(private readonly app: App) {}

  // ── queries ───────────────────────────────────────────────────────

  phaseFor(draftId: string): VoicePhase {
    const live = this.live.value;
    // Let go to send: the composer is free at once, the message follows.
    if (live?.draftId === draftId) return this.sending.value.has(live.storage.draftId) ? "idle" : live.phase;
    return this.jobs.value.has(draftId) ? "transcribing" : "idle";
  }

  savedFor(draftId: string): SavedVoice | undefined {
    const saved = this.saved.value;
    const sending = this.sending.value;
    const own = saved.get(draftId);
    if (own && !own.recoveredFor && !sending.has(own.draftId)) return own;
    // Keep independently recorded clips separate. Resolving the original
    // reveals the next one, even if both survived a reload.
    for (const sv of saved.values()) if (sv.recoveredFor === draftId && !sending.has(sv.draftId)) return sv;
    return undefined;
  }

  errorFor(draftId: string): Signal<string | null> {
    let s = this.errors.get(draftId);
    if (!s) this.errors.set(draftId, (s = signal<string | null>(null)));
    return s;
  }

  /** Recording, paused or waiting for permission anywhere. */
  get busy(): boolean {
    return this.live.peek() !== null || !!this.starting;
  }

  /** What the saved recording was for: a message goes out, a dictation becomes text. */
  modeFor(draftId: string): VoiceMode {
    const live = this.live.value;
    return (live?.draftId === draftId ? live.mode : this.savedFor(draftId)?.mode) ?? "dictation";
  }

  // ── lifecycle ─────────────────────────────────────────────────────

  /** Restore saved recordings, filling in native metadata when available. */
  async load(): Promise<void> {
    const persist = this.app.persist;
    const read = await this.manifests.read(persist);
    if (!read) return;
    const present = new Map<string, Recording>();
    try {
      const res = await this.app.bridge.call("audio.list");
      for (const r of res.recordings) present.set(r.recordingId, r);
    } catch { /* keep everything we know about */ }
    const out = new Map(this.saved.peek());
    for (const [key, value] of Object.entries(read.values)) {
      const sv = value as Partial<SavedVoice>;
      if (sv?.v !== 1 || typeof sv.draftId !== "string" || this.key(sv.draftId) !== key
        || (sv.current != null && (typeof sv.current !== "string" || !sv.current))
        || !Array.isArray(sv.segments) || !sv.segments.every(s => typeof s?.recordingId === "string" && s.recordingId)) {
        read.invalid(key);
        continue;
      }
      if (out.has(sv.draftId) || this.live.peek()?.storage.draftId === sv.draftId) continue;
      let segments = sv.segments;
      if (sv.current) segments = [...segments, { recordingId: sv.current, mimeType: "audio/wav", durationMs: 0, sizeBytes: 0, createdAt: sv.updatedAt ?? Date.now() }];
      // The shell omits an active recording and can return [] on a directory
      // error. Only Retry reads the files. It needs every segment in order.
      segments = segments.map(s => {
        const file = present.get(s.recordingId);
        // audio.list reports today's file size. Keep a longer known size
        // from audio.stop so Retry can detect a truncated recording.
        return file && file.sizeBytes >= s.sizeBytes ? file : s;
      });
      if (!segments.length) {
        void persist.remove(this.key(sv.draftId));
        continue;
      }
      const restored: SavedVoice = { v: 1, draftId: sv.draftId, segments, updatedAt: sv.updatedAt ?? Date.now() };
      if (typeof sv.recoveredFor === "string") restored.recoveredFor = sv.recoveredFor;
      if (sv.mode === "message") restored.mode = sv.mode;
      out.set(sv.draftId, restored);
      if (sv.current) void persist.setJSON(this.key(sv.draftId), restored);
    }
    this.saved.value = out;
    read.finish();
  }

  /**
   * Make an existing native recording a draft's saved recording (old-app
   * import). True if it is (now) that draft's saved recording; false when the
   * draft already holds another one or is recording.
   */
  adopt(draftId: string, recording: Recording): boolean {
    if (!this.manifests.canSave(this.key(draftId))) return false;
    const cur = this.savedFor(draftId);
    if (cur) return cur.segments.some((s) => s.recordingId === recording.recordingId);
    if (this.live.peek()?.draftId === draftId) return false;
    const storage = this.reserve(draftId);
    this.writeSaved(storage.draftId, { v: 1, ...storage, segments: [recording], updatedAt: recording.createdAt });
    return true;
  }

  /** A chat can surface after losing its creation reply. Its original key
   * still belongs to the follow-up recovered onto the new-chat draft. */
  private reserve(draftId: string): LiveSession["storage"] {
    return this.saved.peek().has(draftId) ? { draftId: `clip-${uuid()}`, recoveredFor: draftId } : { draftId };
  }

  private key(draftId: string): string {
    return `voice/${keySegment(draftId)}`;
  }

  private async writeSaved(draftId: string, sv: SavedVoice | null): Promise<void> {
    const map = new Map(this.saved.peek());
    if (sv) map.set(draftId, sv);
    else map.delete(draftId);
    this.saved.value = map;
    // Written at once (not debounced): this is the only record of the audio.
    const key = this.key(draftId);
    if (sv) return this.app.persist.setJSON(key, sv);
    // The shell can silently fail to unlink the manifest. Leave an
    // empty list first so a relaunch cannot offer already deleted audio.
    const retired: SavedVoice = { v: 1, draftId, segments: [], updatedAt: Date.now() };
    await this.app.persist.setJSON(key, retired);
    // The same draft can start another recording during that write.
    if (this.saved.peek().has(draftId) || this.live.peek()?.storage.draftId === draftId) return;
    await this.app.persist.remove(key);
  }

  private persistLive(): void {
    const live = this.live.peek();
    if (!live) return;
    if (!live.segments.length && !live.current) return;
    const sv: SavedVoice = { v: 1, ...live.storage, mode: live.mode, segments: live.segments, ...(live.current ? { current: live.current } : {}), updatedAt: Date.now() };
    // Kept out of `saved` while live (the strip shows instead of the retry banner).
    void this.app.persist.setJSON(this.key(sv.draftId), sv);
  }

  // ── recording ─────────────────────────────────────────────────────

  async start(draftId: string, mode: VoiceMode = "dictation"): Promise<void> {
    const err = this.errorFor(draftId);
    if (this.busy) {
      if (this.live.peek()?.draftId !== draftId) err.value = VOICE_TEXT.busy;
      return;
    }
    if (this.jobs.peek().has(draftId)) return;
    // Starting now would replace the only durable reference to a previous
    // recording. Never start the mic later on behalf of a stale tap.
    if (!this.manifests.canSave(this.key(draftId))) {
      if (this.manifests.state.peek() === "failed") {
        await this.load();
        if (!this.manifests.canSave(this.key(draftId))) {
          this.app.ui.toast("Saved recordings could not be read. Try again when this iPhone is unlocked.", "warning");
          return;
        }
      }
      if (!this.savedFor(draftId)) this.app.ui.toast("Checking saved recordings. Try again in a moment.");
      return;
    }
    // One dictation at a time, its text belongs in order. A message stands alone.
    if (mode === "dictation" && this.savedFor(draftId)) {
      err.value = VOICE_TEXT.blocked;
      this.app.notifyHaptic("warning");
      return;
    }
    err.value = null;
    // The keyboard stays under a held mic: closing it would move the button from under the thumb.
    if (mode === "dictation") this.dismissKeyboard();
    this.app.voiceNotes.stop();
    const attempt = ++this.attemptSeq;
    const pressed = performance.now();
    this.micMs = 0;
    this.live.value = { draftId, mode, storage: this.reserve(draftId), phase: "permission", segments: [], current: null, currentStartedAt: 0, attempt };
    let granted = false;
    try {
      const res = await this.app.bridge.call("audio.permission", { request: true });
      granted = res.status === "granted";
    } catch { /* treated as denied */ }
    if (this.live.peek()?.attempt !== attempt) return;
    if (!granted) {
      this.live.value = null;
      err.value = VOICE_TEXT.permission;
      return;
    }
    await this.startSegment(attempt);
    if (this.live.peek()?.attempt === attempt) this.micMs = Math.round(performance.now() - pressed);
  }

  /** From the last touch on the microphone to recording (ops/startup.ts reports it). */
  micMs = 0;

  // audio.stop and audio.cancel target the single native recorder. Wait for
  // its ID before acting on a pause, interruption or page exit during start.
  private startSegment(attempt: number): Promise<void> {
    this.starting = this.openSegment(attempt).finally(() => { this.starting = null; });
    return this.starting;
  }

  private async openSegment(attempt: number): Promise<void> {
    let recordingId: string;
    try {
      recordingId = (await this.app.bridge.call("audio.start")).recordingId;
    } catch (e) {
      const live = this.live.peek();
      if (live?.attempt !== attempt) return;
      const draftId = live.draftId;
      if (live.segments.length) this.toSaved(live, null);
      else this.live.value = null;
      this.errorFor(draftId).value = /denied/.test(String(e)) ? VOICE_TEXT.permission : VOICE_TEXT.couldNotStart;
      this.stopTicker();
      return;
    }
    const live = this.live.peek();
    if (live?.attempt !== attempt) {
      // Explicit cancellation. A simultaneous interruption may already
      // have saved this segment, in which case audio.cancel alone is a no-op.
      await this.app.bridge.call("audio.cancel").catch(() => {});
      await this.app.bridge.call("audio.delete", { recordingId }).catch(() => {});
      return;
    }
    batch(() => {
      this.live.value = { ...live, phase: "recording", current: recordingId, currentStartedAt: Date.now() };
      if (!live.segments.length) {
        this.samples.value = new Array(WAVEFORM_SAMPLES).fill(0);
        this.elapsedMs.value = 0;
      }
    });
    this.persistLive();
    // iOS plays no haptics while the microphone runs: a held mic had its own on the way down.
    if (live.mode === "dictation") this.app.haptic("medium");
    this.startTicker();
  }

  private baseMs(live: LiveSession): number {
    return live.segments.reduce((n, s) => n + (s.durationMs || 0), 0);
  }

  private startTicker(): void {
    this.stopTicker();
    this.lastLevelAt = 0;
    this.ticker = setInterval(() => {
      const live = this.live.peek();
      if (!live || live.phase !== "recording") return;
      const now = Date.now();
      // Without level events (older shell), still advance the timer and decay the wave.
      if (now - this.lastLevelAt > 300) {
        this.elapsedMs.value = this.baseMs(live) + (now - live.currentStartedAt);
        this.pushLevel(0);
      }
      if (this.elapsedMs.peek() >= MAX_RECORDING_MS) void this.suspend(VOICE_TEXT.limit);
    }, 100);
  }

  private stopTicker(): void {
    if (this.ticker) clearInterval(this.ticker);
    this.ticker = null;
  }

  private pushLevel(level: number): void {
    const next = this.samples.peek().slice(1);
    next.push(Math.max(0, Math.min(1, level)));
    this.samples.value = next;
  }

  /** `audio.level` from the shell (~20 Hz). */
  onLevel(e: { level: number; recordingId?: string; elapsedMs?: number }): void {
    const live = this.live.peek();
    if (!live || live.phase !== "recording" || (e.recordingId && e.recordingId !== live.current)) return;
    this.lastLevelAt = Date.now();
    batch(() => {
      this.pushLevel(e.level);
      this.elapsedMs.value = this.baseMs(live) + (e.elapsedMs ?? Date.now() - live.currentStartedAt);
    });
    if (this.elapsedMs.peek() >= MAX_RECORDING_MS) void this.suspend(VOICE_TEXT.limit);
  }

  /** `audio.interrupted`: the shell stopped the recording and kept it. */
  async onInterrupted(e: { recordingId: string; reason?: string }): Promise<void> {
    if (this.starting) await this.starting;
    const live = this.live.peek();
    if (!live || live.current !== e.recordingId) return;
    this.stopTicker();
    const rec = await this.interruptedSegment(e.recordingId, live.currentStartedAt);
    const cur = this.live.peek();
    if (!cur || cur.current !== e.recordingId) return;
    this.toSaved(cur, rec);
    this.errorFor(cur.draftId).value = e.reason === "limit" ? VOICE_TEXT.limit : VOICE_TEXT.interrupted;
    this.app.notifyHaptic("warning");
  }

  /** End the live session, keeping its audio as the draft's saved recording. */
  private toSaved(live: LiveSession, last: Recording | null): void {
    // Pause may already have appended the same segment while we waited.
    const segments = last && live.current === last.recordingId ? [...live.segments, last] : live.segments;
    batch(() => {
      this.live.value = null;
      this.writeSaved(live.storage.draftId, segments.length ? { v: 1, ...live.storage, mode: live.mode, segments, updatedAt: Date.now() } : null);
    });
  }

  // Pause, finish and background can overlap before the bridge replies.
  private stopCurrent(live: LiveSession): Promise<Recording | null> {
    const pending = this.stops.get(live);
    if (pending) return pending;
    const stop = this.stopSegment(live);
    this.stops.set(live, stop);
    return stop;
  }

  private async stopSegment(live: LiveSession): Promise<Recording | null> {
    if (!live.current) return null;
    try {
      return await this.app.bridge.call("audio.stop");
    } catch {
      return this.interruptedSegment(live.current, live.currentStartedAt);
    }
  }

  private async interruptedSegment(recordingId: string, createdAt: number): Promise<Recording> {
    try {
      const { recordings } = await this.app.bridge.call("audio.list");
      const rec = recordings.find(r => r.recordingId === recordingId);
      if (rec) return rec;
    } catch { /* keep the ID even if native metadata is unavailable */ }
    return { recordingId, mimeType: "audio/wav", durationMs: Date.now() - createdAt, sizeBytes: 0, createdAt };
  }

  async pause(): Promise<void> {
    const live = this.live.peek();
    if (!live || live.phase !== "recording") return;
    if (this.starting) {
      await this.starting;
      if (this.live.peek()?.attempt === live.attempt) return this.pause();
      return;
    }
    this.stopTicker();
    const rec = await this.stopCurrent(live);
    const cur = this.live.peek();
    if (cur !== live) return;
    this.live.value = { ...cur, phase: "paused", current: null, segments: rec ? [...cur.segments, rec] : cur.segments };
    this.pushLevel(0);
    this.persistLive();
    this.app.haptic("light");
  }

  async resume(): Promise<void> {
    const live = this.live.peek();
    if (!live || live.phase !== "paused") return;
    if (this.elapsedMs.peek() >= MAX_RECORDING_MS) {
      this.errorFor(live.draftId).value = VOICE_TEXT.limit;
      return;
    }
    this.live.value = { ...live, phase: "recording", currentStartedAt: Date.now() };
    await this.startSegment(live.attempt);
  }

  /**
   * Stop the live recording and keep it as the saved recording (leaving the
   * chat, backgrounding, the limit). Transcriptions already running continue
   * and still land in their draft.
   */
  async suspend(message?: string): Promise<void> {
    const live = this.live.peek();
    if (!live) return;
    if (this.starting) {
      await this.starting;
      if (this.live.peek()?.attempt === live.attempt) return this.suspend(message);
      return;
    }
    this.stopTicker();
    if (live.phase === "permission") {
      this.live.value = null;
      return;
    }
    // stopCurrent already joins calls for one live segment. A cancelled
    // or interrupted segment can still be awaiting its native reply when
    // a different recording needs to stop.
    const rec = live.phase === "recording" ? await this.stopCurrent(live) : null;
    const cur = this.live.peek();
    if (cur?.attempt === live.attempt) {
      this.toSaved(cur, rec);
      if (message) this.errorFor(cur.draftId).value = message;
    }
  }

  /** ✕ while recording/paused: discard this recording. While transcribing: stop waiting, keep the audio. */
  async cancel(draftId: string): Promise<void> {
    const live = this.live.peek();
    if (live?.draftId === draftId) {
      this.stopTicker();
      // Release the draft before awaiting native cleanup. By the time it
      // replies the user may already have recorded again in the same chat.
      batch(() => {
        this.live.value = null;
        this.writeSaved(live.storage.draftId, null);
        this.errorFor(draftId).value = null;
        this.elapsedMs.value = 0;
        this.samples.value = new Array(WAVEFORM_SAMPLES).fill(0);
      });
      this.app.haptic("light");
      if (live.current) await this.app.bridge.call("audio.cancel").catch(() => {});
      for (const s of live.segments) void this.app.bridge.call("audio.delete", { recordingId: s.recordingId }).catch(() => {});
      // The in-progress segment may already exist natively (cancel only discards the live one).
      if (live.current) void this.app.bridge.call("audio.delete", { recordingId: live.current }).catch(() => {});
      return;
    }
    const job = this.jobs.peek().get(draftId);
    if (job) {
      job.abort();
      this.undoInsert.get(draftId)?.undo();
      const jobs = new Map(this.jobs.peek());
      jobs.delete(draftId);
      this.jobs.value = jobs;
      if (this.savedFor(draftId)) this.errorFor(draftId).value = VOICE_TEXT.saved;
    }
  }

  /** Dictation temporarily replaces the automatic restore marker. The
   * earlier prompt can still be acknowledged while its edit is saving. */
  *restoredPrompts() {
    for (const [id, { restoredFrom, confirmed }] of this.undoInsert) {
      if (!confirmed && typeof restoredFrom === "object") yield [id, restoredFrom] as const;
    }
  }

  settleOnUndo(id: string, receipt: NonNullable<Draft["restoredFrom"]>, clear: () => void): boolean {
    const insertion = this.undoInsert.get(id);
    if (!insertion || insertion.restoredFrom !== receipt) return false;
    insertion.confirmed = clear;
    return true;
  }

  /** A pullback or refusal independently supplied this exact draft while
   * transcription was saving it. Cancelling voice must now keep the text. */
  keepInsertion(draftId: string): void {
    this.undoInsert.delete(draftId);
  }

  /** Bring the failed chat's recording back with its follow-up edits. */
  recover(from: string, to: string): void {
    const live = this.live.peek();
    if (live?.draftId === from) {
      // Persist before waiting for native stop. Keep the session's identity
      // so pause/finish/suspend still join a single in-flight stop.
      live.storage.recoveredFor = to;
      this.persistLive();
      void this.suspend();
      return;
    }
    // Cancel before moving draft text: an insertion still awaiting storage
    // must be undone, and no late transcript can land on the vanished chat.
    if (this.jobs.peek().has(from)) void this.cancel(from);
    const clip = this.savedFor(from);
    if (clip) this.writeSaved(clip.draftId, { ...clip, recoveredFor: to });
  }

  /** Discard the draft's saved recording (explicit user action). */
  discard(draftId: string): void {
    const sv = this.savedFor(draftId);
    if (!sv || this.jobs.peek().has(draftId)) return;
    for (const s of sv.segments) void this.app.bridge.call("audio.delete", { recordingId: s.recordingId }).catch(() => {});
    this.writeSaved(sv.draftId, null);
    this.errorFor(draftId).value = null;
    this.app.haptic("light");
  }

  // ── voice messages ────────────────────────────────────────────────

  /** The thumb lands on the mic. */
  press(draftId: string): void {
    if (this.busy) return;
    this.app.haptic("medium");
    this.hold.value = { draftId, left: 0, up: 0 };
    void this.start(draftId, "message").finally(() => {
      // Refused (no microphone, a saved recording in the way): nothing is held.
      if (this.live.peek()?.draftId !== draftId) this.release();
    });
  }

  /** Let go without an outcome: a running recording goes on hands-free. */
  release(): void {
    const held = this.hold.peek();
    this.hold.value = null;
    if (held && this.live.peek()?.draftId === held.draftId) this.dismissKeyboard();
  }

  /**
   * Stop, and send the recording as a message. The bubble shows at once, with
   * the link down too. Until the message is in protected storage the recording
   * stays the draft's saved one, so nothing here can lose it.
   */
  async send(draftId: string): Promise<void> {
    const live = this.live.peek();
    if (live?.draftId === draftId) {
      // Let go before the microphone was granted or opened: nothing was said.
      if (live.phase === "permission" && !this.starting) { this.hold.value = null; this.live.value = null; return; }
      if (this.starting) {
        await this.starting;
        if (this.live.peek()?.attempt !== live.attempt) { this.hold.value = null; return; }
      }
    }
    batch(() => {
      this.hold.value = null;
      const open = this.live.peek();
      if (this.app.client.voiceMessages && open?.draftId === draftId && open.phase !== "permission") this.markSending(open.storage.draftId, true);
    });
    if (!this.app.client.voiceMessages) return this.finish(draftId);
    const open = this.live.peek();
    if (open?.draftId === draftId && open.phase !== "permission") {
      this.stopTicker();
      const storage = open.storage.draftId;
      const rec = open.phase === "recording" ? await this.stopCurrent(open) : null;
      const cur = this.live.peek();
      if (cur?.attempt !== open.attempt) return this.markSending(storage, false);
      this.toSaved(cur, rec);
      await this.sendSaved(storage, draftId);
      return;
    }
    const sv = this.savedFor(draftId);
    if (!sv || this.jobs.peek().has(draftId)) return;
    this.errorFor(draftId).value = null;
    this.markSending(sv.draftId, true);
    await this.sendSaved(sv.draftId, draftId);
  }

  private markSending(key: string, on: boolean): void {
    const next = new Set(this.sending.peek());
    if (on) next.add(key);
    else next.delete(key);
    this.sending.value = next;
  }

  private async sendSaved(key: string, draftId: string): Promise<void> {
    const sv = this.saved.peek().get(key);
    try {
      if (!sv) return;
      const parts: Uint8Array[] = [];
      for (const s of sv.segments) {
        const bytes = base64ToBytes((await this.app.bridge.call("audio.read", { recordingId: s.recordingId })).base64);
        if (bytes.length < s.sizeBytes) throw new Error(VOICE_TEXT.incomplete);
        parts.push(bytes);
      }
      const wav = concatWav(parts);
      const audio = wav && readVoiceWav(wav);
      if (!audio) throw new Error(VOICE_TEXT.incomplete);
      let kept = false;
      const retire = () => {
        if (kept) return;
        kept = true;
        void this.writeSaved(key, null).then(() => {
          for (const s of sv.segments) void this.app.bridge.call("audio.delete", { recordingId: s.recordingId }).catch(() => {});
        });
        this.markSending(key, false);
      };
      if (voiceMs(audio) < MIN_MESSAGE_MS) return retire();
      // Whatever comes back (sent, waiting, or returned to the draft), the recording is with its message now.
      await this.app.sendVoice(draftId, voiceItem(uuid().toLowerCase(), audio), retire);
      retire();
    } catch (e) {
      this.errorFor(draftId).value = e instanceof Error ? e.message : String(e);
      this.app.notifyHaptic("error");
    } finally {
      this.markSending(key, false);
    }
  }

  // ── transcription ────────────────────────────────────────────────

  /** ✓ finish (live) or Retry voice (saved): transcribe into `draftId`. */
  finish(draftId: string): Promise<void> {
    // The same host can reconnect during audio.stop/read. A different
    // destination always needs a fresh tap, even for a saved recording.
    return this.finishFor(draftId, this.app.chatRecovery.scope());
  }

  private async finishFor(draftId: string, scope: string | undefined): Promise<void> {
    const live = this.live.peek();
    if (live?.draftId === draftId && live.phase !== "permission") {
      if (this.starting) {
        await this.starting;
        if (this.live.peek()?.attempt === live.attempt) return this.finishFor(draftId, scope);
        return;
      }
      this.stopTicker();
      const rec = live.phase === "recording" ? await this.stopCurrent(live) : null;
      const cur = this.live.peek();
      if (cur?.attempt !== live.attempt) return;
      this.toSaved(cur, rec);
      this.app.haptic("light");
    }
    const sv = this.savedFor(draftId);
    if (!sv || this.jobs.peek().has(draftId)) return;
    const err = this.errorFor(draftId);
    err.value = null;
    const attempt = new AbortController();
    this.jobs.value = new Map(this.jobs.peek()).set(draftId, attempt);
    const current = () => this.jobs.peek().get(draftId) === attempt;
    const sameDaemon = () => scope !== undefined && this.app.chatRecovery.scope() === scope;
    const requireDaemon = () => {
      if (!sameDaemon()) throw Error("The connection changed.");
    };
    const fail = (message: string) => {
      if (!current()) return;
      const jobs = new Map(this.jobs.peek());
      jobs.delete(draftId);
      batch(() => {
        this.jobs.value = jobs;
        err.value = message;
      });
      this.app.notifyHaptic("error");
    };
    try {
      const waitForConnection = () => this.app.client.waitForReady(10_000).catch(() => { throw new Error(VOICE_TEXT.offline); });
      if (this.app.client.status.peek() !== "ready") await waitForConnection();
      requireDaemon();
      const parts: Uint8Array[] = [];
      let mimeType = sv.segments[0]?.mimeType || "audio/wav";
      for (const s of sv.segments) {
        if (!current()) return;
        const r = await this.app.bridge.call("audio.read", { recordingId: s.recordingId });
        const bytes = base64ToBytes(r.base64);
        if (bytes.length < s.sizeBytes) throw new Error(VOICE_TEXT.incomplete);
        parts.push(bytes);
        mimeType = r.mimeType || mimeType;
      }
      if (!current()) return;
      const audio = parts.length === 1 && !/wav/i.test(mimeType) ? parts[0] : concatWav(parts);
      if (!audio) throw new Error(VOICE_TEXT.incomplete);
      if (/wav/i.test(mimeType) && wavDataBytes(audio) < MIN_PCM_BYTES) throw new Error(VOICE_TEXT.tooShort);
      // The link can drop during audio.read. Wait here so a cancelled
      // attempt never sends its audio from inside request() on reconnect.
      if (this.app.client.status.peek() !== "ready") await waitForConnection();
      if (!current()) return;
      requireDaemon();
      const res = await this.app.client.request<TranscriptionResultEvent>(
        { type: "transcribe_audio", audioBase64: bytesToBase64(audio), mimeType: parts.length > 1 ? "audio/wav" : mimeType },
        { timeoutMs: TRANSCRIBE_TIMEOUT_MS, waitForReady: false, signal: attempt.signal,
          beforeWrite: requireDaemon, accept: (e) => e.type === "transcription_result" },
      );
      if (!current()) return;
      requireDaemon();
      const text = res.text.trim();
      if (!text) throw new Error(VOICE_TEXT.noSpeech);
      // The background flush may have run before the transcript arrived.
      // Keep the recording until this draft's own write is acknowledged.
      const drafts = this.app.drafts;
      if (!drafts.canSave(draftId)) throw new Error(VOICE_TEXT.storage);
      const previous = drafts.get(draftId);
      const restoredFrom = drafts.restoredFrom(draftId);
      this.insert(draftId, text);
      const inserted = drafts.get(draftId);
      this.undoInsert.set(draftId, {
        restoredFrom,
        undo: () => {
          const confirmed = this.undoInsert.get(draftId)?.confirmed;
          this.undoInsert.delete(draftId);
          const now = drafts.get(draftId);
          if (now === inserted) {
            if (confirmed) confirmed();
            else drafts.set(draftId, previous, restoredFrom);
          } else if (now.endsWith("\n" + inserted)) {
            // A queued item pulled back while the voice strip replaces the
            // editor goes in front. Keep it, undo only our own insertion.
            drafts.set(draftId, now.slice(0, -inserted.length - 1) + (previous ? "\n" + previous : ""));
          }
        },
      });
      const draftKey = `drafts/${storageId(draftId)}`;
      let saving = inserted;
      let stored = await this.app.persist.flushDraft(draftKey);
      // A prepend replaces the pending write. Save the combined draft
      // before deleting the recording. A failed unchanged write stops here.
      while (current() && !stored && drafts.get(draftId).endsWith("\n" + saving)) {
        saving = drafts.get(draftId);
        stored = await this.app.persist.flushDraft(draftKey);
      }
      if (!current()) {
        // Cancellation undid the insertion while its write was in flight.
        // Persist the replacement even if backgrounding already flushed.
        await this.app.persist.flushDraft(draftKey);
        return;
      }
      if (!sameDaemon()) {
        // Roll back only our own provisional insertion. A new edit, another
        // attempt or a recovered reply can already own this composer.
        this.undoInsert.get(draftId)?.undo();
        await this.app.persist.flushDraft(draftKey);
        throw Error("The connection changed.");
      }
      if (!stored) {
        this.undoInsert.get(draftId)?.undo();
        throw new Error(VOICE_TEXT.storage);
      }
      this.undoInsert.delete(draftId);
      const jobs = new Map(this.jobs.peek());
      jobs.delete(draftId);
      const retiring = batch(() => {
        this.jobs.value = jobs;
        const cleanup = this.writeSaved(sv.draftId, null);
        if (!this.live.peek()) {
          this.elapsedMs.value = 0;
          this.samples.value = new Array(WAVEFORM_SAMPLES).fill(0);
        }
        this.inserted.value = { draftId, seq: (this.inserted.peek()?.seq ?? 0) + 1 };
        return cleanup;
      });
      this.app.notifyHaptic("success");
      await retiring;
      for (const s of sv.segments) void this.app.bridge.call("audio.delete", { recordingId: s.recordingId }).catch(() => {});
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      // The daemon reports silence as an error ("…returned an empty result").
      fail(e instanceof RequestTimeoutError ? VOICE_TEXT.timeout : /empty (result|transcript)|no speech/i.test(msg) ? VOICE_TEXT.noSpeech : msg);
    }
  }

  /** Insert transcript text into a draft with a separating space when needed. */
  insert(draftId: string, text: string): void {
    const cleaned = text.trim();
    if (!cleaned) return;
    const cur = this.app.drafts.get(draftId);
    const next = !cur ? cleaned : /\s$/.test(cur) ? cur + cleaned : `${cur} ${cleaned}`;
    if (next.length > MAX_DRAFT_CHARS) throw new Error("Your recording is saved. Please shorten the draft before retrying voice.");
    this.app.drafts.set(draftId, next);
  }

  private dismissKeyboard(): void {
    const el = typeof document === "undefined" ? null : document.activeElement;
    if (el && typeof (el as HTMLElement).blur === "function") (el as HTMLElement).blur();
    this.app.bridge.send("keyboard.dismiss");
  }

  dispose(): void {
    this.stopTicker();
  }
}
