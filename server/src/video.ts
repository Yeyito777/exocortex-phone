// Attached videos for the phone (docs/VIDEO.md). iOS can't fetch from whale
// itself and can't decode everything the attach tool keeps, so each video becomes
// short fragmented H.264 + AAC segments that the page appends to a Managed Media
// Source: copied when the file already fits, transcoded otherwise. Segments can be
// served while ffmpeg is still writing, so playback starts long before the end.

import { mkdir, readFile, readdir, rm, stat, utimes } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";

export const VIDEO_ID_RE = /^[a-f0-9]{64}$/;
const SOURCE_EXTENSIONS = ["mp4", "mov", "webm", "mkv", "gif"];
/** Short, so the first frame needn't wait long for a whole segment on a slow link. */
const SEGMENT_SECONDS = 2;
/** whale's uplink gives about 4 Mb/s over SSH (measured Nov 2 2026), so a video must stay well under it. */
const MAX_COPY_BITRATE = 3_000_000;
const MAX_COPY_SIDE = 1920;
const TRANSCODE_SIDE = 1280;
const MAX_JOBS = 2;
/** ffmpeg stops this long after the page last asked, and its partial output goes. */
const IDLE_KILL_MS = 120_000;
const DEFAULT_MAX_CACHE_BYTES = 8 * 1024 * 1024 * 1024;
/** Whole-file downloads (Share) are bounded: they cross the bridge as one base64 string. */
export const MAX_ORIGINAL_BYTES = 128 * 1024 * 1024;

export type VideoProbe = {
  videoCodec?: string;
  pixFmt?: string;
  width?: number;
  height?: number;
  rotation?: number;
  audioCodec?: string;
  audioProfile?: string;
  bitRate?: number;
};

export type VideoPlaylist =
  | { state: "preparing" }
  | { state: "failed"; error: string }
  | { state: "ready"; mime: string; complete: boolean; segmentsMs: number[] };

export function parseProbe(json: string): VideoProbe {
  const data = JSON.parse(json) as {
    streams?: Array<Record<string, unknown>>;
    format?: { bit_rate?: string };
  };
  const video = data.streams?.find((s) => s.codec_type === "video");
  const audio = data.streams?.find((s) => s.codec_type === "audio");
  const sideData = (video?.side_data_list as Array<{ rotation?: number }> | undefined) ?? [];
  const rotation = sideData.find((s) => typeof s.rotation === "number")?.rotation;
  const bitRate = Number(data.format?.bit_rate);
  return {
    ...(typeof video?.codec_name === "string" ? { videoCodec: video.codec_name } : {}),
    ...(typeof video?.pix_fmt === "string" ? { pixFmt: video.pix_fmt } : {}),
    ...(typeof video?.width === "number" ? { width: video.width } : {}),
    ...(typeof video?.height === "number" ? { height: video.height } : {}),
    ...(rotation ? { rotation } : {}),
    ...(typeof audio?.codec_name === "string" ? { audioCodec: audio.codec_name } : {}),
    ...(typeof audio?.profile === "string" ? { audioProfile: audio.profile } : {}),
    ...(Number.isFinite(bitRate) && bitRate > 0 ? { bitRate } : {}),
  };
}

/** Rotated video is re-encoded upright: a display matrix doesn't reliably survive into media source playback. */
export function canCopyVideo(p: VideoProbe): boolean {
  return p.videoCodec === "h264"
    && p.pixFmt === "yuv420p"
    && !p.rotation
    && (p.bitRate ?? 0) <= MAX_COPY_BITRATE
    && Math.max(p.width ?? 0, p.height ?? 0) <= MAX_COPY_SIDE;
}

export function ffmpegArgs(source: string, p: VideoProbe): string[] {
  const k = `min(1\\,${TRANSCODE_SIDE}/max(iw\\,ih))`;
  const video = canCopyVideo(p)
    ? ["-c:v", "copy"]
    : [
        "-vf", `scale=trunc(iw*${k}/2)*2:trunc(ih*${k}/2)*2`,
        "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-maxrate", "2M", "-bufsize", "4M",
        "-profile:v", "high", "-pix_fmt", "yuv420p",
        "-force_key_frames", `expr:gte(t,n_forced*${SEGMENT_SECONDS})`,
        "-threads", "6",
      ];
  const audio = !p.audioCodec ? ["-an"]
    : p.audioCodec === "aac" && p.audioProfile === "LC" ? ["-c:a", "copy"]
    : ["-c:a", "aac", "-b:a", "128k", "-ac", "2"];
  return [
    "-nostdin", "-hide_banner", "-loglevel", "error", "-y", "-i", source,
    "-map", "0:v:0", "-map", "0:a:0?", "-sn", "-dn",
    ...video, ...audio,
    "-avoid_negative_ts", "make_zero",
    "-f", "hls", "-hls_time", String(SEGMENT_SECONDS), "-hls_list_size", "0", "-hls_playlist_type", "event",
    "-hls_segment_type", "fmp4", "-hls_fmp4_init_filename", "init.mp4", "-hls_segment_filename", "seg_%05d.m4s",
    "-hls_flags", "independent_segments+temp_file", "index.m3u8",
  ];
}

/** A half-written last entry is simply not there yet. */
export function parseSegmentList(m3u8: string): { files: string[]; segmentsMs: number[]; complete: boolean } {
  const files: string[] = [];
  const segmentsMs: number[] = [];
  let pending: number | null = null;
  for (const raw of m3u8.split("\n")) {
    const line = raw.trim();
    const extinf = /^#EXTINF:([\d.]+),?/.exec(line);
    if (extinf) pending = Math.round(Number(extinf[1]) * 1000);
    else if (pending !== null && /^seg_\d+\.m4s$/.test(line)) {
      files.push(line);
      segmentsMs.push(pending);
      pending = null;
    }
  }
  return { files, segmentsMs, complete: m3u8.includes("#EXT-X-ENDLIST") };
}

/** The MIME type for addSourceBuffer: the profile and level are in the init segment's avcC box. */
export function initSegmentMime(init: Uint8Array): string | null {
  const text = Buffer.from(init.buffer, init.byteOffset, init.byteLength).toString("latin1");
  const avcC = text.indexOf("avcC");
  if (avcC < 0 || avcC + 8 > init.length) return null;
  const hex = (o: number) => init[avcC + o]!.toString(16).padStart(2, "0");
  const codecs = [`avc1.${hex(5)}${hex(6)}${hex(7)}`, ...(text.includes("mp4a") ? ["mp4a.40.2"] : [])];
  return `video/mp4; codecs="${codecs.join(",")}"`;
}

type Job = {
  id: string;
  state: "queued" | "running" | "failed";
  error?: string;
  kill?: () => void;
  lastAsked: number;
};

export type VideoStoreOptions = {
  /** Where the rendition cache lives. */
  dir: string;
  /** The daemon's attachment store. */
  attachmentsDir: string;
  maxCacheBytes?: number;
  idleKillMs?: number;
};

export class VideoStore {
  private readonly dir: string;
  private readonly attachmentsDir: string;
  private readonly maxCacheBytes: number;
  private readonly idleKillMs: number;
  private readonly jobs = new Map<string, Job>();
  private sweeper: ReturnType<typeof setInterval> | null = null;

  constructor(opts: VideoStoreOptions) {
    this.dir = opts.dir;
    this.attachmentsDir = opts.attachmentsDir;
    this.maxCacheBytes = opts.maxCacheBytes ?? DEFAULT_MAX_CACHE_BYTES;
    this.idleKillMs = opts.idleKillMs ?? IDLE_KILL_MS;
  }

  /** Output that no ffmpeg will finish: anything without its end marker when the server starts. */
  async open(): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    for (const id of await readdir(this.dir)) {
      const list = await readFile(join(this.dir, id, "index.m3u8"), "utf8").catch(() => "");
      if (!list.includes("#EXT-X-ENDLIST")) await rm(join(this.dir, id), { recursive: true, force: true });
    }
  }

  stop(): void {
    if (this.sweeper) clearInterval(this.sweeper);
    this.sweeper = null;
    for (const job of this.jobs.values()) job.kill?.();
    this.jobs.clear();
  }

  private sourcePath(id: string): string | null {
    for (const ext of SOURCE_EXTENSIONS) {
      const path = join(this.attachmentsDir, `${id}.${ext}`);
      if (existsSync(path)) return path;
    }
    return null;
  }

  /** null: no such video. Starts the work on first asking. `retry` gives a failed one another go. */
  async playlist(id: string, retry = false): Promise<VideoPlaylist | null> {
    const source = this.sourcePath(id);
    if (!source) return null;
    const jobDir = join(this.dir, id);
    let job = this.jobs.get(id);
    if (retry && job?.state === "failed") {
      this.jobs.delete(id);
      job = undefined;
      await rm(jobDir, { recursive: true, force: true });
    }
    if (job?.state === "failed") return { state: "failed", error: job.error ?? "The video could not be prepared." };
    const list = await readFile(join(jobDir, "index.m3u8"), "utf8").catch(() => null);
    if (job) job.lastAsked = Date.now();
    else if (!list?.includes("#EXT-X-ENDLIST")) {
      await rm(jobDir, { recursive: true, force: true });
      this.jobs.set(id, { id, state: "queued", lastAsked: Date.now() });
      this.pump();
      return { state: "preparing" };
    }
    if (!job) await utimes(jobDir, new Date(), new Date()).catch(() => {});
    const parsed = list ? parseSegmentList(list) : null;
    if (!parsed?.files.length) return { state: "preparing" };
    const init = await readFile(join(jobDir, "init.mp4")).catch(() => null);
    const mime = init && initSegmentMime(init);
    if (!mime) return { state: "preparing" };
    return { state: "ready", mime, complete: parsed.complete && !job, segmentsMs: parsed.segmentsMs };
  }

  init(id: string): Promise<Uint8Array | null> {
    return readFile(join(this.dir, id, "init.mp4")).catch(() => null);
  }

  async segment(id: string, index: number): Promise<Uint8Array | null> {
    const list = await readFile(join(this.dir, id, "index.m3u8"), "utf8").catch(() => null);
    const file = list && parseSegmentList(list).files[index];
    return file ? readFile(join(this.dir, id, file)).catch(() => null) : null;
  }

  /** The stored file, for Share. */
  async original(id: string): Promise<{ bytes: Uint8Array } | { tooLarge: true } | null> {
    const source = this.sourcePath(id);
    if (!source) return null;
    if ((await stat(source)).size > MAX_ORIGINAL_BYTES) return { tooLarge: true };
    return { bytes: await readFile(source) };
  }

  private pump(): void {
    const running = [...this.jobs.values()].filter((j) => j.state === "running").length;
    const queued = [...this.jobs.values()].filter((j) => j.state === "queued");
    for (const job of queued.slice(0, Math.max(0, MAX_JOBS - running))) void this.run(job);
    if (this.jobs.size && !this.sweeper) {
      this.sweeper = setInterval(() => this.sweep(), Math.min(15_000, this.idleKillMs));
      this.sweeper.unref?.();
    }
  }

  private sweep(): void {
    const now = Date.now();
    for (const job of this.jobs.values()) {
      if (job.state === "failed" || now - job.lastAsked < this.idleKillMs) continue;
      this.jobs.delete(job.id);
      job.kill?.();
      void rm(join(this.dir, job.id), { recursive: true, force: true });
      console.log(`video: dropped ${job.id.slice(0, 12)}, nobody is watching`);
    }
    if (!this.jobs.size && this.sweeper) {
      clearInterval(this.sweeper);
      this.sweeper = null;
    }
  }

  private async run(job: Job): Promise<void> {
    job.state = "running";
    const source = this.sourcePath(job.id);
    const jobDir = join(this.dir, job.id);
    try {
      if (!source) throw new Error("The video is gone.");
      const probe = await runProbe(source);
      if (!probe.videoCodec) throw new Error("The file has no video stream.");
      if (this.jobs.get(job.id) !== job) return;
      await mkdir(jobDir, { recursive: true });
      const proc = Bun.spawn(["nice", "-n", "10", "ffmpeg", ...ffmpegArgs(source, probe)], { cwd: jobDir, stdin: "ignore", stdout: "ignore", stderr: "pipe" });
      job.kill = () => proc.kill(9);
      const stderr = new Response(proc.stderr).text();
      const code = await proc.exited;
      if (this.jobs.get(job.id) !== job) return;
      if (code !== 0) throw new Error(((await stderr).trim().split("\n").pop() || `ffmpeg exited ${code}`).slice(0, 300));
      this.jobs.delete(job.id);
      console.log(`video: prepared ${job.id.slice(0, 12)} (${canCopyVideo(probe) ? "copied" : "transcoded"})`);
      await this.evict(job.id);
    } catch (err) {
      if (this.jobs.get(job.id) !== job) return;
      job.state = "failed";
      job.error = err instanceof Error ? err.message : String(err);
      delete job.kill;
      console.error(`video: ${job.id.slice(0, 12)} failed: ${job.error}`);
    } finally {
      this.pump();
    }
  }

  /** Least recently watched first; never what is being written or was just finished. */
  private async evict(keep: string): Promise<void> {
    const entries: { id: string; bytes: number; used: number }[] = [];
    for (const id of await readdir(this.dir)) {
      const dir = join(this.dir, id);
      let bytes = 0;
      for (const name of await readdir(dir).catch(() => [])) bytes += (await stat(join(dir, name)).catch(() => null))?.size ?? 0;
      entries.push({ id, bytes, used: (await stat(dir).catch(() => null))?.mtimeMs ?? 0 });
    }
    let total = entries.reduce((n, e) => n + e.bytes, 0);
    for (const entry of entries.sort((a, b) => a.used - b.used)) {
      if (total <= this.maxCacheBytes) return;
      if (entry.id === keep || this.jobs.has(entry.id)) continue;
      await rm(join(this.dir, entry.id), { recursive: true, force: true });
      total -= entry.bytes;
    }
  }
}

async function runProbe(source: string): Promise<VideoProbe> {
  const proc = Bun.spawn(["ffprobe", "-v", "error", "-print_format", "json", "-show_format", "-show_streams", source], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => proc.kill(9), 30_000);
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  clearTimeout(timer);
  if (code !== 0) throw new Error(err.trim().slice(0, 300) || `ffprobe exited ${code}`);
  return parseProbe(out);
}
