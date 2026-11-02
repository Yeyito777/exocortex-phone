import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { startServer } from "../src/app.ts";
import { Store } from "../src/store.ts";
import { VideoStore, canCopyVideo, ffmpegArgs, initSegmentMime, parseProbe, parseSegmentList, type VideoPlaylist } from "../src/video.ts";
import { rawRequest, tempStateDir } from "./helpers.ts";

let dir: string;
let attachments: string;
let store: VideoStore;

async function clip(name: string, ...args: string[]): Promise<string> {
  const path = join(dir, name);
  const proc = Bun.spawn(["ffmpeg", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=322x180:r=15:d=9", "-f", "lavfi", "-i", "sine=f=440:d=9", ...args, path], { stdout: "ignore", stderr: "inherit" });
  expect(await proc.exited).toBe(0);
  const bytes = await Bun.file(path).bytes();
  const id = createHash("sha256").update(bytes).digest("hex");
  await Bun.write(join(attachments, `${id}.${name.split(".").pop()}`), bytes);
  return id;
}

async function ready(id: string, wantComplete = true): Promise<Extract<VideoPlaylist, { state: "ready" }>> {
  const t0 = Date.now();
  for (;;) {
    const p = await store.playlist(id);
    if (p?.state === "failed") throw new Error(p.error);
    if (p?.state === "ready" && (p.complete || !wantComplete)) return p;
    if (Date.now() - t0 > 20_000) throw new Error(`still ${JSON.stringify(p)}`);
    await Bun.sleep(30);
  }
}

beforeEach(async () => {
  dir = await tempStateDir();
  attachments = join(dir, "attachments");
  await mkdir(attachments);
  store = new VideoStore({ dir: join(dir, "video"), attachmentsDir: attachments });
  await store.open();
});

afterEach(async () => {
  store.stop();
  await rm(dir, { recursive: true, force: true });
});

describe("what gets copied", () => {
  const fits = { videoCodec: "h264", pixFmt: "yuv420p", width: 1280, height: 720, bitRate: 2_000_000 };
  test("only 8-bit upright H.264 of a size and bitrate the phone can take", () => {
    expect(canCopyVideo(fits)).toBe(true);
    expect(canCopyVideo({ ...fits, videoCodec: "hevc" })).toBe(false);
    expect(canCopyVideo({ ...fits, videoCodec: "vp9" })).toBe(false);
    expect(canCopyVideo({ ...fits, pixFmt: "yuv420p10le" })).toBe(false);
    expect(canCopyVideo({ ...fits, rotation: -90 })).toBe(false);
    expect(canCopyVideo({ ...fits, bitRate: 40_000_000 })).toBe(false);
    expect(canCopyVideo({ ...fits, width: 3840, height: 2160 })).toBe(false);
  });
  test("audio is kept only as AAC-LC, and none stays none", () => {
    const args = (p: Parameters<typeof ffmpegArgs>[1]) => ffmpegArgs("in", p).join(" ");
    expect(args({ ...fits, audioCodec: "aac", audioProfile: "LC" })).toContain("-c:a copy");
    expect(args({ ...fits, audioCodec: "aac", audioProfile: "HE-AAC" })).toContain("-c:a aac");
    expect(args({ ...fits, audioCodec: "opus" })).toContain("-c:a aac");
    expect(args(fits)).toContain("-an");
  });
  test("probe output", () => {
    expect(parseProbe(JSON.stringify({
      streams: [
        { codec_type: "video", codec_name: "h264", pix_fmt: "yuv420p", width: 1920, height: 1080, side_data_list: [{ side_data_type: "Display Matrix", rotation: -90 }] },
        { codec_type: "audio", codec_name: "aac", profile: "LC" },
      ],
      format: { bit_rate: "1234" },
    }))).toEqual({ videoCodec: "h264", pixFmt: "yuv420p", width: 1920, height: 1080, rotation: -90, audioCodec: "aac", audioProfile: "LC", bitRate: 1234 });
  });
});

describe("parsing", () => {
  test("a half-written last entry is not there yet", () => {
    const list = "#EXTM3U\n#EXT-X-MAP:URI=\"init.mp4\"\n#EXTINF:4.000000,\nseg_00000.m4s\n#EXTINF:2.5,\nseg_00001.m4s\n#EXTINF:4.0,\n";
    expect(parseSegmentList(list)).toEqual({ files: ["seg_00000.m4s", "seg_00001.m4s"], segmentsMs: [4000, 2500], complete: false });
    expect(parseSegmentList(`${list}seg_00002.m4s\n#EXT-X-ENDLIST\n`).complete).toBe(true);
    expect(parseSegmentList("#EXTINF:4,\n../../etc/passwd\n").files).toEqual([]);
  });
  test("the codec string comes from avcC; a file without one has none", () => {
    const init = new Uint8Array([...Buffer.from("xxavcC"), 1, 0x64, 0x00, 0x1f, 0xff, ...Buffer.from("mp4a")]);
    expect(initSegmentMime(init)).toBe('video/mp4; codecs="avc1.64001f,mp4a.40.2"');
    expect(initSegmentMime(new Uint8Array([...Buffer.from("xxavcC"), 1, 0x4d, 0x40, 0x1e, 0xff]))).toBe('video/mp4; codecs="avc1.4d401e"');
    expect(initSegmentMime(new Uint8Array(40))).toBeNull();
  });
});

describe("preparing real files", () => {
  async function mediaKinds(id: string, p: Extract<VideoPlaylist, { state: "ready" }>) {
    const init = await store.init(id);
    expect(init?.length).toBeGreaterThan(100);
    const total = p.segmentsMs.reduce((a, b) => a + b, 0);
    expect(total).toBeGreaterThan(8000);
    expect(total).toBeLessThan(10000);
    for (let i = 0; i < p.segmentsMs.length; i++) expect((await store.segment(id, i))?.length).toBeGreaterThan(100);
    expect(await store.segment(id, p.segmentsMs.length)).toBeNull();
  }

  test("H.264 + AAC is copied into segments", async () => {
    const id = await clip("a.mp4", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-g", "15", "-c:a", "aac");
    const p = await ready(id);
    expect(p.mime).toMatch(/^video\/mp4; codecs="avc1\.[0-9a-f]{6},mp4a\.40\.2"$/);
    await mediaKinds(id, p);
  }, 30_000);

  test("WebM, H.264 in MKV and an animated GIF all come out as H.264", async () => {
    const webm = await clip("b.webm", "-c:v", "libvpx-vp9", "-b:v", "200k", "-cpu-used", "8", "-c:a", "libopus");
    const mkv = await clip("c.mkv", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-g", "15", "-c:a", "aac");
    const gif = await clip("d.gif", "-an");
    for (const id of [webm, mkv]) {
      const p = await ready(id);
      expect(p.mime).toContain("avc1.");
      expect(p.mime).toContain("mp4a.40.2");
      await mediaKinds(id, p);
    }
    const p = await ready(gif);
    expect(p.mime).toContain("avc1.");
    expect(p.mime).not.toContain("mp4a");
    await mediaKinds(gif, p);
  }, 60_000);

  test("a finished video survives a restart; an unfinished one starts over", async () => {
    const id = await clip("a.mp4", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-g", "15", "-c:a", "aac");
    const before = await ready(id);
    store.stop();
    store = new VideoStore({ dir: join(dir, "video"), attachmentsDir: attachments });
    await store.open();
    expect(await store.playlist(id)).toEqual(before);

    const list = join(dir, "video", id, "index.m3u8");
    await Bun.write(list, (await Bun.file(list).text()).replace("#EXT-X-ENDLIST", ""));
    store = new VideoStore({ dir: join(dir, "video"), attachmentsDir: attachments });
    await store.open();
    expect(await store.playlist(id)).toEqual({ state: "preparing" });
    expect((await ready(id)).complete).toBe(true);
  }, 30_000);

  test("a file ffmpeg can't read fails with the reason, and retry tries again", async () => {
    const id = "a".repeat(64);
    await Bun.write(join(attachments, `${id}.mp4`), "not a video at all");
    await store.playlist(id);
    const t0 = Date.now();
    let p = await store.playlist(id);
    while (p?.state !== "failed" && Date.now() - t0 < 5000) { await Bun.sleep(20); p = await store.playlist(id); }
    expect(p?.state).toBe("failed");
    expect(await store.playlist(id, true)).toEqual({ state: "preparing" });
  }, 10_000);

  test("nobody asking stops the work and removes what it wrote", async () => {
    const id = await clip("b.webm", "-c:v", "libvpx-vp9", "-b:v", "200k", "-cpu-used", "8", "-c:a", "libopus");
    store.stop();
    store = new VideoStore({ dir: join(dir, "video"), attachmentsDir: attachments, idleKillMs: 1 });
    await store.open();
    await store.playlist(id);
    await Bun.sleep(120);
    expect(await Bun.file(join(dir, "video", id, "index.m3u8")).exists()).toBe(false);
  }, 30_000);

  test("least recently watched goes first when the cache is full", async () => {
    store.stop();
    store = new VideoStore({ dir: join(dir, "video"), attachmentsDir: attachments, maxCacheBytes: 1 });
    await store.open();
    const a = await clip("a.mp4", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-g", "15", "-c:a", "aac");
    const b = await clip("b.mp4", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-g", "30", "-c:a", "aac");
    await ready(a);
    await ready(b);
    expect(await store.init(a)).toBeNull();
    expect(await store.init(b)).not.toBeNull();
  }, 30_000);
});

describe("routes", () => {
  let app: Awaited<ReturnType<typeof startServer>>;
  afterEach(() => app?.stop());
  const get = (port: number, path: string) => rawRequest(port, `GET ${path} HTTP/1.1\r\nHost: x\r\n\r\n`, { timeoutMs: 20_000 });

  test("playlist, init, segments, original; ids and paths are checked", async () => {
    const id = await clip("a.mp4", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-g", "15", "-c:a", "aac");
    app = await startServer({ store: new Store(join(dir, "state")), video: store, hostname: "127.0.0.1", port: 0, pollMs: 60_000 });
    const port = app.port;
    await ready(id);
    const p = JSON.parse(new TextDecoder().decode((await get(port, `/v1/video/${id}/playlist`)).body));
    expect(p.state).toBe("ready");
    expect((await get(port, `/v1/video/${id}/init`)).status).toBe(200);
    expect((await get(port, `/v1/video/${id}/seg/0`)).status).toBe(200);
    expect((await get(port, `/v1/video/${id}/seg/999`)).status).toBe(404);
    expect((await get(port, `/v1/video/${id}/seg/x`)).status).toBe(400);
    const original = await get(port, `/v1/video/${id}/original`);
    expect(createHash("sha256").update(original.body).digest("hex")).toBe(id);
    expect((await get(port, `/v1/video/${"0".repeat(64)}/playlist`)).status).toBe(404);
    expect((await get(port, "/v1/video/..%2f..%2fetc/playlist")).status).toBe(400);
    expect((await get(port, "/v1/video/ABC/playlist")).status).toBe(400);
  }, 30_000);

  test("without a store the phone is told so", async () => {
    app = await startServer({ store: new Store(join(dir, "state")), hostname: "127.0.0.1", port: 0, pollMs: 60_000 });
    expect((await get(app.port, `/v1/video/${"0".repeat(64)}/playlist`)).status).toBe(503);
  });
});
