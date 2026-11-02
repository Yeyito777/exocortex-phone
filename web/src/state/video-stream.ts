/**
 * Plays an attached video in a <video> through a Managed Media Source, with the
 * bytes coming over the SSH channel to the update server (docs/VIDEO.md). The
 * server cuts each video into short H.264 + AAC segments, possibly while it is
 * still making them; this asks for the ones around the playhead and appends them.
 */
export type PlaylistAnswer =
  | { state: "preparing" }
  | { state: "failed"; error: string }
  | { state: "ready"; mime: string; complete: boolean; segmentsMs: number[] };

export interface SegmentTime { start: number; end: number }
export interface BufferedRange { start: number; end: number }

export const LOOKAHEAD_SECONDS = 30;
/** Enough to keep going while the system says it wants no more data. */
const LOOKAHEAD_NOT_STREAMING = 6;
const KEEP_BEHIND_SECONDS = 30;
/** Edges of a segment that don't count: audio and video never end exactly together. */
const EDGE_SECONDS = 0.3;
/** A segment appended this recently isn't asked for again if the buffer doesn't show it whole. */
const REFETCH_AFTER_MS = 20_000;
const PLAYLIST_POLL_MS = 700;
const GIVE_UP_AFTER_MS = 60_000;
const MAX_GAP_SECONDS = 1;

export function segmentTimes(segmentsMs: readonly number[]): SegmentTime[] {
  let at = 0;
  return segmentsMs.map((ms) => {
    const start = at;
    at += ms / 1000;
    return { start, end: at };
  });
}

function isCovered(segment: SegmentTime, buffered: readonly BufferedRange[]): boolean {
  const edge = Math.min(EDGE_SECONDS, (segment.end - segment.start) / 3);
  return buffered.some((r) => r.start <= segment.start + edge && r.end >= segment.end - edge);
}

/** The first segment from the playhead on that isn't buffered and is within reach; null when nothing is needed. */
export function nextSegment(times: readonly SegmentTime[], buffered: readonly BufferedRange[], currentTime: number, lookahead: number, skip: (index: number) => boolean = () => false): number | null {
  if (!times.length) return null;
  let i = times.findIndex((t) => currentTime < t.end);
  if (i < 0) i = times.length - 1;
  for (; i < times.length && times[i]!.start < currentTime + lookahead; i++) {
    if (!isCovered(times[i]!, buffered) && !skip(i)) return i;
  }
  return null;
}

/** Where to jump when the playhead sits in a small hole before buffered media (a GIF's first frame starts late); null otherwise. */
export function gapJump(buffered: readonly BufferedRange[], currentTime: number): number | null {
  if (buffered.some((r) => currentTime >= r.start && currentTime < r.end)) return null;
  const next = buffered.find((r) => r.start > currentTime && r.start - currentTime <= MAX_GAP_SECONDS);
  return next ? next.start : null;
}

export type StreamStatus =
  | { kind: "preparing" }
  | { kind: "playing" }
  | { kind: "failed"; message: string };

export interface StreamDeps {
  /** The playlist answer, or null when whale doesn't have the video. Throws when it can't be reached. */
  playlist(retry: boolean): Promise<PlaylistAnswer | null>;
  init(): Promise<Uint8Array>;
  segment(index: number): Promise<Uint8Array>;
  /** ManagedMediaSource where there is one. Null: this shell's web view can't do it. */
  createMediaSource(): MediaSourceLike | null;
  onStatus(status: StreamStatus): void;
  log(message: string, data?: unknown): void;
  now?(): number;
  sleep?(ms: number): Promise<void>;
}

export interface SourceBufferLike extends EventTarget {
  readonly updating: boolean;
  readonly buffered: { readonly length: number; start(i: number): number; end(i: number): number };
  appendBuffer(data: Uint8Array): void;
  remove(start: number, end: number): void;
}

export interface MediaSourceLike extends EventTarget {
  readonly readyState: string;
  readonly streaming?: boolean;
  duration: number;
  addSourceBuffer(mime: string): SourceBufferLike;
  endOfStream(): void;
}

export interface VideoLike extends EventTarget {
  currentTime: number;
  readonly error: { code: number; message: string } | null;
  src: string;
  load(): void;
  removeAttribute(name: string): void;
  disableRemotePlayback?: boolean;
}

export const VIDEO_TEXT = {
  missing: "The video file is no longer on whale.",
  unsupported: "This version of the app can't play videos.",
  unreachable: "Could not reach whale.",
  undecodable: "This video could not be played.",
} as const;

function rangesOf(buffer: SourceBufferLike): BufferedRange[] {
  const out: BufferedRange[] = [];
  for (let i = 0; i < buffer.buffered.length; i++) out.push({ start: buffer.buffered.start(i), end: buffer.buffered.end(i) });
  return out;
}

function once(target: EventTarget, type: string): Promise<void> {
  return new Promise((resolve) => target.addEventListener(type, () => resolve(), { once: true }));
}

export class VideoStream {
  private alive = true;
  private wake: (() => void) | null = null;
  private url: string | null = null;
  private source: MediaSourceLike | null = null;
  private buffer: SourceBufferLike | null = null;
  private readonly appendedAt = new Map<number, number>();
  private readonly listeners: (() => void)[] = [];
  private readonly startedAt: number;
  private bytes = 0;
  private played = false;

  constructor(private readonly video: VideoLike, private readonly deps: StreamDeps, private readonly opts: { durationMs?: number; retry?: boolean; label?: string } = {}) {
    this.startedAt = this.now();
    void this.run().catch((err: unknown) => this.fail(err instanceof Error ? err.message : String(err)));
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /** Wait for something to do: a poke (seek, playhead, system) or the time running out. */
  private nap(ms: number): Promise<void> {
    if (this.deps.sleep) return this.deps.sleep(ms);
    return new Promise((resolve) => {
      const timer = setTimeout(() => { this.wake = null; resolve(); }, ms);
      this.wake = () => { clearTimeout(timer); this.wake = null; resolve(); };
    });
  }

  private poke = (): void => this.wake?.();

  private listen(target: EventTarget, type: string, handler: () => void): void {
    target.addEventListener(type, handler);
    this.listeners.push(() => target.removeEventListener(type, handler));
  }

  private fail(message: string): void {
    if (!this.alive) return;
    this.deps.log("video failed", { message, label: this.opts.label, bytes: this.bytes });
    this.deps.onStatus({ kind: "failed", message });
    this.destroy();
  }

  /** Retried across a dropped SSH link until it has been down too long. */
  private async attempt<T>(work: () => Promise<T>): Promise<T | undefined> {
    const began = this.now();
    for (let delay = 500; ; delay = Math.min(5000, delay * 2)) {
      if (!this.alive) return undefined;
      try {
        return await work();
      } catch (err) {
        if (this.now() - began > GIVE_UP_AFTER_MS) {
          this.fail(VIDEO_TEXT.unreachable);
          return undefined;
        }
        this.deps.log("video retrying", { error: err instanceof Error ? err.message : String(err), label: this.opts.label });
      }
      await this.nap(delay);
    }
  }

  private async run(): Promise<void> {
    this.deps.onStatus({ kind: "preparing" });
    const source = this.deps.createMediaSource();
    if (!source) return this.fail(VIDEO_TEXT.unsupported);
    this.source = source;

    let first: Extract<PlaylistAnswer, { state: "ready" }> | null = null;
    let retry = this.opts.retry ?? false;
    while (!first) {
      const answer = await this.attempt(() => this.deps.playlist(retry));
      if (!this.alive || answer === undefined) return;
      retry = false;
      if (answer === null) return this.fail(VIDEO_TEXT.missing);
      if (answer.state === "failed") return this.fail(answer.error);
      if (answer.state === "ready") first = answer;
      else await this.nap(PLAYLIST_POLL_MS);
    }

    const opened = once(source, "sourceopen");
    this.video.disableRemotePlayback = true;
    this.url = URL.createObjectURL(source as unknown as MediaSource);
    this.video.src = this.url;
    await opened;
    if (!this.alive) return;
    const buffer = source.addSourceBuffer(first.mime);
    this.buffer = buffer;
    this.listen(this.video, "error", () => this.fail(VIDEO_TEXT.undecodable));
    this.listen(buffer, "error", () => this.fail(VIDEO_TEXT.undecodable));
    for (const type of ["seeking", "timeupdate", "waiting"]) this.listen(this.video, type, this.poke);
    for (const type of ["startstreaming", "endstreaming"]) this.listen(source, type, this.poke);
    this.listen(this.video, "playing", () => this.notePlaying());

    const init = await this.attempt(() => this.deps.init());
    if (!this.alive || !init) return;
    await this.append(init);
    if (!this.alive) return;
    if (this.opts.durationMs) source.duration = this.opts.durationMs / 1000;
    this.deps.onStatus({ kind: "playing" });
    await this.pump(first);
  }

  private notePlaying(): void {
    if (this.played) return;
    this.played = true;
    this.deps.log("video playing", {
      label: this.opts.label,
      firstFrameMs: this.now() - this.startedAt,
      bytes: this.bytes,
      kind: (globalThis as { ManagedMediaSource?: unknown }).ManagedMediaSource ? "managed" : "plain",
    });
  }

  private async pump(first: Extract<PlaylistAnswer, { state: "ready" }>): Promise<void> {
    let playlist = first;
    let times = segmentTimes(playlist.segmentsMs);
    let polledAt = this.now();
    while (this.alive) {
      if (!playlist.complete && this.now() - polledAt >= PLAYLIST_POLL_MS) {
        polledAt = this.now();
        const answer = await this.attempt(() => this.deps.playlist(false));
        if (!this.alive || answer === undefined) return;
        if (answer === null) return this.fail(VIDEO_TEXT.missing);
        if (answer.state === "failed") return this.fail(answer.error);
        if (answer.state === "ready") {
          playlist = answer;
          times = segmentTimes(playlist.segmentsMs);
        }
      }
      const jump = gapJump(rangesOf(this.buffer!), this.video.currentTime);
      if (jump !== null) this.video.currentTime = jump;
      const lookahead = this.source!.streaming === false ? LOOKAHEAD_NOT_STREAMING : LOOKAHEAD_SECONDS;
      const now = this.now();
      const index = nextSegment(times, rangesOf(this.buffer!), this.video.currentTime, lookahead, (i) => now - (this.appendedAt.get(i) ?? -Infinity) < REFETCH_AFTER_MS);
      if (index === null) {
        this.finishIfDone(playlist, times);
        await this.nap(playlist.complete ? 1000 : PLAYLIST_POLL_MS);
        continue;
      }
      const bytes = await this.attempt(() => this.deps.segment(index));
      if (!this.alive || !bytes) return;
      await this.append(bytes);
      this.appendedAt.set(index, this.now());
      await this.trim();
    }
  }

  /**
   * Nothing is needed near the playhead and the last segment is in: telling the
   * source lets the video end instead of wait. A later seek into what was skipped
   * appends again, which reopens it.
   */
  private finishIfDone(playlist: { complete: boolean }, times: readonly SegmentTime[]): void {
    const source = this.source!;
    if (!playlist.complete || source.readyState !== "open" || this.buffer!.updating) return;
    if (this.appendedAt.has(times.length - 1)) source.endOfStream();
  }

  private async settled(): Promise<void> {
    while (this.alive && this.buffer!.updating) await once(this.buffer!, "updateend");
  }

  private async append(bytes: Uint8Array): Promise<void> {
    this.bytes += bytes.length;
    for (let tries = 0; ; tries++) {
      await this.settled();
      if (!this.alive) return;
      try {
        this.buffer!.appendBuffer(bytes);
        await this.settled();
        return;
      } catch (err) {
        // Full: make room behind the playhead, or wait for it to move.
        if ((err as { name?: string }).name !== "QuotaExceededError" || tries > 20) throw err;
        await this.trim(5);
        await this.nap(1000);
      }
    }
  }

  private async trim(keep = KEEP_BEHIND_SECONDS): Promise<void> {
    const until = this.video.currentTime - keep;
    const ranges = rangesOf(this.buffer!);
    if (until <= 0 || !ranges.length || ranges[0]!.start >= until) return;
    await this.settled();
    if (!this.alive) return;
    this.buffer!.remove(0, until);
    await this.settled();
  }

  destroy(): void {
    if (!this.alive) return;
    this.alive = false;
    for (const off of this.listeners) off();
    this.listeners.length = 0;
    this.poke();
    if (this.url) {
      this.video.removeAttribute("src");
      this.video.load();
      URL.revokeObjectURL(this.url);
      this.url = null;
    }
  }
}
