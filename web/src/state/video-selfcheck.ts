/**
 * One muted, off-screen run of a short video on a real phone, reported through
 * /v1/report: Nov 2 2026, to see real hardware play the stream without asking the
 * owner. Runs once per phone; removed once it has reported.
 */
import type { App } from "./app";
import { httpGetBytes } from "./ops/update-server";
import { VideoStream, type MediaSourceLike, type PlaylistAnswer, type VideoLike } from "./video-stream";

const CLIP = "fcdd81a274bb40de7565339194c36b1d036c8ce01147d3deeea59633d0ac04d8";
const DONE_KEY = "video-selfcheck-1";
const START_AFTER_MS = 20_000;
const TIMEOUT_MS = 45_000;

export function scheduleVideoSelfCheck(app: App): void {
  const run = async () => {
    if (await app.bridge.call("storage.get", { key: DONE_KEY }).catch(() => "unreadable")) return;
    await app.bridge.call("storage.set", { key: DONE_KEY, value: "1" }).catch(() => {});
    await selfCheck(app);
  };
  const whenActive = () => {
    const off = app.bridge.on("app.state", (e) => {
      if (e.state !== "active") return;
      off();
      setTimeout(() => void run().catch(() => {}), START_AFTER_MS);
    });
    return off;
  };
  if (app.hello.appState === "active") setTimeout(() => void run().catch(() => {}), START_AFTER_MS);
  else whenActive();
}

async function selfCheck(app: App): Promise<void> {
  const scope = window as unknown as { ManagedMediaSource?: new () => MediaSourceLike; MediaSource?: new () => MediaSourceLike };
  const Source = scope.ManagedMediaSource ?? scope.MediaSource;
  const report = (data: unknown) => app.bridge.send("shell.log", { level: "warn", message: "video selfcheck", data });
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.setAttribute("playsinline", "");
  video.setAttribute("aria-hidden", "true");
  video.style.cssText = "position:fixed;width:2px;height:2px;left:0;top:0;opacity:0;pointer-events:none;";
  document.body.appendChild(video);
  const t0 = performance.now();
  const base = `/v1/video/${CLIP}`;
  const bytes = async (path: string) => {
    const r = await httpGetBytes(app.bridge, path);
    if (r.status !== 200) throw new Error(`answered ${r.status}`);
    return r.body;
  };
  let frames = 0;
  const countFrames = () => { frames++; video.requestVideoFrameCallback?.(countFrames); };
  video.requestVideoFrameCallback?.(countFrames);
  let failure: string | null = null;
  let fetched = 0;
  const stream = new VideoStream(video as unknown as VideoLike, {
    playlist: async () => JSON.parse(new TextDecoder().decode((await httpGetBytes(app.bridge, `${base}/playlist`)).body)) as PlaylistAnswer,
    init: () => bytes(`${base}/init`),
    segment: async (i) => { const b = await bytes(`${base}/seg/${i}`); fetched += b.length; return b; },
    createMediaSource: () => (Source ? new Source() : null),
    onStatus: (s) => { if (s.kind === "failed") failure = s.message; },
    log: () => {},
  }, { durationMs: 10_000 });
  void video.play().catch(() => {});
  const poke = setInterval(() => { if (video.paused && document.visibilityState === "visible") void video.play().catch(() => {}); }, 1000);
  let firstFrameMs: number | null = null;
  while (performance.now() - t0 < TIMEOUT_MS && !failure && video.currentTime < 4) {
    if (firstFrameMs === null && video.currentTime > 0) firstFrameMs = Math.round(performance.now() - t0);
    await new Promise((r) => setTimeout(r, 200));
  }
  clearInterval(poke);
  const elapsedSec = (performance.now() - t0) / 1000;
  report({
    managed: !!scope.ManagedMediaSource,
    failure,
    firstFrameMs,
    currentTime: +video.currentTime.toFixed(2),
    frames,
    size: `${video.videoWidth}x${video.videoHeight}`,
    readyState: video.readyState,
    mediaError: video.error?.code ?? null,
    fetchedBytes: fetched,
    kBps: Math.round(fetched / 1024 / elapsedSec),
    canvas: canvasMoved(video),
  });
  stream.destroy();
  video.remove();
}

/** A pixel read proves a decoded frame reached the page, not just that the clock ran. */
function canvasMoved(video: HTMLVideoElement): boolean | string {
  try {
    const canvas = document.createElement("canvas");
    canvas.width = 16;
    canvas.height = 9;
    const context = canvas.getContext("2d")!;
    context.drawImage(video, 0, 0, 16, 9);
    return context.getImageData(0, 0, 16, 9).data.some((v, i) => i % 4 !== 3 && v > 0);
  } catch (err) {
    return String(err);
  }
}
