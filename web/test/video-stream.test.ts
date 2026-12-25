/** Which segments get fetched and how the stream drives a media source. Real decoding is checked in the simulator (docs/VIDEO.md). */
import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { LOOKAHEAD_SECONDS, VIDEO_TEXT, VideoStream, gapJump, nextSegment, segmentTimes, type MediaSourceLike, type PlaylistAnswer, type SourceBufferLike, type StreamDeps, type StreamStatus, type VideoLike } from "../src/state/video-stream";
import { parseHttpBytes } from "../src/state/ops/update-server";

// The fake media source is not a Blob. Restore the real URL methods for
// later suites that exercise thumbnail allocation and revocation.
const create = spyOn(URL, "createObjectURL").mockReturnValue("blob:fake");
const revoke = spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
afterAll(() => {
  create.mockRestore();
  revoke.mockRestore();
});

describe("nextSegment", () => {
  const times = segmentTimes([4000, 4000, 4000, 4000, 4000]);
  test("times add up", () => {
    expect(times[2]).toEqual({ start: 8, end: 12 });
    expect(segmentTimes([])).toEqual([]);
  });
  test("starts at the playhead and goes on", () => {
    expect(nextSegment(times, [], 0, 30)).toBe(0);
    expect(nextSegment(times, [{ start: 0, end: 4 }], 0, 30)).toBe(1);
    expect(nextSegment(times, [{ start: 0, end: 8 }], 1, 30)).toBe(2);
  });
  test("a seek goes where the playhead went, even past a buffered part", () => {
    expect(nextSegment(times, [{ start: 0, end: 8 }], 13, 30)).toBe(3);
    expect(nextSegment(times, [{ start: 12, end: 20 }], 1, 30)).toBe(0);
  });
  test("stops at the lookahead", () => {
    expect(nextSegment(times, [{ start: 0, end: 4 }], 0, 4)).toBeNull();
    expect(nextSegment(times, [{ start: 0, end: 8 }], 0, 9)).toBe(2);
  });
  test("edges that don't line up still count as buffered", () => {
    expect(nextSegment(times, [{ start: 0.07, end: 3.95 }, { start: 4.02, end: 8.04 }], 0, 8)).toBeNull();
  });
  test("past the end and all buffered: nothing", () => {
    expect(nextSegment(times, [{ start: 0, end: 20 }], 25, 30)).toBeNull();
    expect(nextSegment(times, [], 25, 30)).toBe(4);
    expect(nextSegment([], [], 0, 30)).toBeNull();
  });
  test("what was just appended is skipped, so a segment the buffer never shows whole can't loop", () => {
    expect(nextSegment(times, [], 0, 30, (i) => i < 2)).toBe(2);
  });
});

describe("gapJump", () => {
  test("jumps a small hole at the playhead, and only that", () => {
    expect(gapJump([{ start: 0.2, end: 3.2 }], 0)).toBe(0.2);
    expect(gapJump([{ start: 0.2, end: 3.2 }], 1)).toBeNull();
    expect(gapJump([{ start: 0, end: 2 }, { start: 2.5, end: 6 }], 2.1)).toBe(2.5);
    expect(gapJump([{ start: 60, end: 64 }], 0)).toBeNull();
    expect(gapJump([], 0)).toBeNull();
  });
});

class FakeBuffer extends EventTarget implements SourceBufferLike {
  updating = false;
  ranges: { start: number; end: number }[] = [];
  appended: Uint8Array[] = [];
  quotaOnce = false;
  removed: [number, number][] = [];
  segmentSeconds = 4;
  get buffered() {
    const r = this.ranges;
    return { length: r.length, start: (i: number) => r[i]!.start, end: (i: number) => r[i]!.end };
  }
  appendBuffer(data: Uint8Array) {
    if (this.quotaOnce) {
      this.quotaOnce = false;
      throw Object.assign(new Error("full"), { name: "QuotaExceededError" });
    }
    this.appended.push(data);
    const seg = data[0]!;
    if (seg !== 255) {
      const start = seg * this.segmentSeconds;
      this.ranges.push({ start, end: start + this.segmentSeconds });
      this.ranges.sort((a, b) => a.start - b.start);
    }
    this.updating = true;
    queueMicrotask(() => { this.updating = false; this.dispatchEvent(new Event("updateend")); });
  }
  remove(start: number, end: number) {
    this.removed.push([start, end]);
    this.ranges = this.ranges.filter((r) => r.start >= end);
    this.updating = true;
    queueMicrotask(() => { this.updating = false; this.dispatchEvent(new Event("updateend")); });
  }
}

class FakeSource extends EventTarget implements MediaSourceLike {
  readyState = "closed";
  streaming: boolean | undefined = undefined;
  duration = NaN;
  mime = "";
  ended = 0;
  buffer = new FakeBuffer();
  addSourceBuffer(mime: string) { this.mime = mime; return this.buffer; }
  endOfStream() { this.ended++; this.readyState = "ended"; }
}

class FakeVideo extends EventTarget implements VideoLike {
  currentTime = 0;
  error = null;
  srcValue = "";
  loaded = 0;
  disableRemotePlayback = false;
  constructor(private source: FakeSource) { super(); }
  get src() { return this.srcValue; }
  set src(v: string) {
    this.srcValue = v;
    queueMicrotask(() => { this.source.readyState = "open"; this.source.dispatchEvent(new Event("sourceopen")); });
  }
  load() { this.loaded++; }
  removeAttribute() { this.srcValue = ""; }
}

const ready = (n: number, complete = true): PlaylistAnswer => ({ state: "ready", mime: 'video/mp4; codecs="avc1.64001f"', complete, segmentsMs: Array(n).fill(4000) });

function harness(over: Partial<StreamDeps> & { answers?: (PlaylistAnswer | null | Error)[] } = {}) {
  const source = new FakeSource();
  const video = new FakeVideo(source);
  const statuses: StreamStatus[] = [];
  const fetched: number[] = [];
  const logs: string[] = [];
  const answers = over.answers ?? [ready(3)];
  let clock = 0;
  const deps: StreamDeps = {
    playlist: async () => {
      const a = answers.length > 1 ? answers.shift()! : answers[0]!;
      if (a instanceof Error) throw a;
      return a;
    },
    init: async () => new Uint8Array([255]),
    segment: async (i) => { fetched.push(i); return new Uint8Array([i]); },
    createMediaSource: () => source,
    onStatus: (s) => statuses.push(s),
    log: (m) => logs.push(m),
    now: () => clock,
    sleep: async (ms) => { clock += ms; await new Promise((r) => setTimeout(r, 0)); },
    ...over,
  };
  return { source, video, deps, statuses, fetched, logs, advance: (ms: number) => { clock += ms; } };
}

async function until(cond: () => boolean, label = "condition"): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > 2000) throw new Error(`timed out: ${label}`);
    await new Promise((r) => setTimeout(r, 1));
  }
}

describe("VideoStream", () => {
  test("waits while whale prepares, then appends the init segment and every segment, then ends", async () => {
    const h = harness({ answers: [{ state: "preparing" }, { state: "preparing" }, ready(3)] });
    const s = new VideoStream(h.video, h.deps, { durationMs: 12_000 });
    await until(() => h.source.ended > 0, "end of stream");
    expect(h.source.mime).toContain("avc1.64001f");
    expect(h.source.duration).toBe(12);
    expect(h.video.disableRemotePlayback).toBe(true);
    expect(h.source.buffer.appended.map((b) => b[0])).toEqual([255, 0, 1, 2]);
    expect(h.statuses.map((x) => x.kind)).toEqual(["preparing", "playing"]);
    s.destroy();
  });

  test("a playlist still growing is followed, and only ends once complete", async () => {
    const h = harness({ answers: [ready(1, false), ready(2, false), ready(3, true)] });
    const s = new VideoStream(h.video, h.deps);
    await until(() => h.source.ended > 0, "end of stream");
    expect(h.fetched).toEqual([0, 1, 2]);
    s.destroy();
  });

  test("a seek past what's buffered fetches from there", async () => {
    const h = harness({ answers: [ready(20)] });
    const s = new VideoStream(h.video, h.deps);
    await until(() => h.fetched.length >= 3, "start");
    h.video.currentTime = 60;
    h.video.dispatchEvent(new Event("seeking"));
    await until(() => h.fetched.includes(15), "the segment at 60 s");
    s.destroy();
  });

  test("skipping to the end still ends, and a seek back afterwards fetches what was skipped", async () => {
    const h = harness({ answers: [ready(30)] });
    const s = new VideoStream(h.video, h.deps);
    await until(() => h.fetched.length >= 3, "start");
    h.video.currentTime = 118;
    h.video.dispatchEvent(new Event("seeking"));
    await until(() => h.source.ended > 0, "end of stream without segments in the middle");
    expect(h.fetched).toContain(29);
    expect(h.fetched).not.toContain(20);
    h.source.readyState = "open"; // an append reopens a real source
    h.video.currentTime = 80;
    h.video.dispatchEvent(new Event("seeking"));
    await until(() => h.fetched.includes(20), "the skipped part");
    s.destroy();
  });

  test("looks only as far ahead as it should", async () => {
    const h = harness({ answers: [ready(40)] });
    const s = new VideoStream(h.video, h.deps);
    await until(() => h.fetched.length >= LOOKAHEAD_SECONDS / 4, "lookahead");
    await new Promise((r) => setTimeout(r, 20));
    expect(Math.max(...h.fetched)).toBeLessThan(LOOKAHEAD_SECONDS / 4 + 1);
    s.destroy();
  });

  test("a full buffer makes room behind the playhead and retries the same segment", async () => {
    const h = harness({ answers: [ready(20)] });
    h.source.buffer.ranges = [{ start: 0, end: 4 }];
    h.video.currentTime = 40;
    h.source.buffer.quotaOnce = false;
    const s = new VideoStream(h.video, h.deps);
    await until(() => h.fetched.length >= 1, "first segment");
    h.source.buffer.quotaOnce = true;
    await until(() => h.source.buffer.removed.length > 0, "trim");
    await until(() => h.fetched.length >= 3, "continues");
    s.destroy();
  });

  test("a dropped link retries and carries on", async () => {
    const h = harness();
    let failures = 2;
    h.deps.segment = async (i) => {
      if (failures-- > 0) throw new Error("not_connected: SSH is waiting");
      h.fetched.push(i);
      return new Uint8Array([i]);
    };
    const s = new VideoStream(h.video, h.deps);
    await until(() => h.source.ended > 0, "end of stream");
    expect(h.fetched).toEqual([0, 1, 2]);
    expect(h.logs).toContain("video retrying");
    expect(h.statuses.at(-1)).toEqual({ kind: "playing" });
    s.destroy();
  });

  test("a link down too long says so", async () => {
    const h = harness({ answers: [new Error("not_connected")] });
    new VideoStream(h.video, h.deps);
    await until(() => h.statuses.at(-1)?.kind === "failed", "failure");
    expect(h.statuses.at(-1)).toEqual({ kind: "failed", message: VIDEO_TEXT.unreachable });
  });

  test("failures say why: missing, can't prepare, can't decode, no media source", async () => {
    const missing = harness({ answers: [null] });
    new VideoStream(missing.video, missing.deps);
    await until(() => missing.statuses.at(-1)?.kind === "failed", "missing");
    expect(missing.statuses.at(-1)).toEqual({ kind: "failed", message: VIDEO_TEXT.missing });

    const bad = harness({ answers: [{ state: "failed", error: "Invalid data" }] });
    new VideoStream(bad.video, bad.deps);
    await until(() => bad.statuses.at(-1)?.kind === "failed", "bad");
    expect(bad.statuses.at(-1)).toEqual({ kind: "failed", message: "Invalid data" });

    const noSource = harness({ createMediaSource: () => null });
    new VideoStream(noSource.video, noSource.deps);
    await until(() => noSource.statuses.at(-1)?.kind === "failed", "unsupported");
    expect(noSource.statuses.at(-1)).toEqual({ kind: "failed", message: VIDEO_TEXT.unsupported });

    const undecodable = harness({ answers: [ready(40)] });
    new VideoStream(undecodable.video, undecodable.deps);
    await until(() => undecodable.statuses.at(-1)?.kind === "playing", "playing");
    undecodable.video.dispatchEvent(new Event("error"));
    await until(() => undecodable.statuses.at(-1)?.kind === "failed", "undecodable");
    expect(undecodable.statuses.at(-1)).toEqual({ kind: "failed", message: VIDEO_TEXT.undecodable });
    expect(undecodable.logs).toContain("video failed");
  });

  test("the first frame is reported once; destroy lets go of the video", async () => {
    const h = harness();
    const s = new VideoStream(h.video, h.deps);
    await until(() => h.source.ended > 0, "end");
    h.video.dispatchEvent(new Event("playing"));
    h.video.dispatchEvent(new Event("playing"));
    expect(h.logs.filter((l) => l === "video playing")).toHaveLength(1);
    s.destroy();
    expect(h.video.src).toBe("");
    expect(h.video.loaded).toBe(1);
    s.destroy();
    expect(h.video.loaded).toBe(1);
  });
});

describe("parseHttpBytes", () => {
  test("keeps a binary body intact", () => {
    const head = new TextEncoder().encode("HTTP/1.1 206 Partial\r\nContent-Length: 4\r\n\r\n");
    const all = new Uint8Array([...head, 0, 13, 10, 255]);
    const r = parseHttpBytes(all);
    expect(r.status).toBe(206);
    expect([...r.body]).toEqual([0, 13, 10, 255]);
    expect(() => parseHttpBytes(new Uint8Array(5))).toThrow("Malformed");
  });
});
