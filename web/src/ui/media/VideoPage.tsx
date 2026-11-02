/** A video's page in the viewer: plays at once with sound, the poster until the first frame (docs/VIDEO.md). */
import { useEffect, useRef, useState } from "preact/hooks";
import type { VideoRef } from "../../daemon/protocol/messages";
import type { App } from "../../state/app";
import { httpGetBytes } from "../../state/ops/update-server";
import { VideoStream, type MediaSourceLike, type PlaylistAnswer, type StreamStatus, type VideoLike } from "../../state/video-stream";

const REQUEST_TIMEOUT_MS = 60_000;

function createMediaSource(): MediaSourceLike | null {
  const scope = window as unknown as { ManagedMediaSource?: new () => MediaSourceLike; MediaSource?: new () => MediaSourceLike };
  const Source = scope.ManagedMediaSource ?? scope.MediaSource;
  return Source ? new Source() : null;
}

function streamDeps(app: App, id: string, onStatus: (s: StreamStatus) => void) {
  const base = `/v1/video/${id}`;
  const bytes = async (path: string): Promise<Uint8Array> => {
    const r = await httpGetBytes(app.bridge, path, REQUEST_TIMEOUT_MS);
    if (r.status !== 200) throw new Error(`The update server answered ${r.status}.`);
    return r.body;
  };
  return {
    async playlist(retry: boolean): Promise<PlaylistAnswer | null> {
      const r = await httpGetBytes(app.bridge, `${base}/playlist${retry ? "?retry=1" : ""}`, REQUEST_TIMEOUT_MS);
      if (r.status === 404) return null;
      if (r.status !== 200) throw new Error(`The update server answered ${r.status}.`);
      return JSON.parse(new TextDecoder().decode(r.body)) as PlaylistAnswer;
    },
    init: () => bytes(`${base}/init`),
    segment: (index: number) => bytes(`${base}/seg/${index}`),
    createMediaSource,
    onStatus,
    log: (message: string, data?: unknown) => app.bridge.send("shell.log", { level: "warn", message, ...(data ? { data } : {}) }),
  };
}

/** The stored file, for Share and Save. */
export async function fetchOriginal(app: App, video: VideoRef): Promise<Uint8Array> {
  const r = await httpGetBytes(app.bridge, `/v1/video/${video.id}/original`, 5 * 60_000);
  if (r.status === 413) throw new Error("The video is too large to share from the phone.");
  if (r.status !== 200) throw new Error(`The update server answered ${r.status}.`);
  return r.body;
}

export function VideoPage({ app, video, posterId, convId, active }: { app: App; video: VideoRef; posterId: string | undefined; convId: string | undefined; active: boolean }) {
  const element = useRef<HTMLVideoElement>(null);
  const [status, setStatus] = useState<StreamStatus>({ kind: "preparing" });
  const [attempt, setAttempt] = useState(0);
  // WebKit keeps painting the poster over a playing media source video, so it goes at the first frame.
  const [playing, setPlaying] = useState(false);
  const poster = posterId ? app.images.preview(posterId, convId, 2048, 2048).value : null;
  const started = useRef(false);
  if (active) started.current = true;

  useEffect(() => {
    const el = element.current;
    if (!el || !started.current) return;
    const stream = new VideoStream(el as unknown as VideoLike, streamDeps(app, video.id, setStatus), {
      ...(video.durationMs ? { durationMs: video.durationMs } : {}),
      retry: attempt > 0,
      label: `${video.mediaType} ${video.codec ?? ""}`.trim(),
    });
    return () => stream.destroy();
  }, [started.current, attempt]);

  useEffect(() => {
    const el = element.current;
    if (!el) return;
    if (active) void el.play().catch(() => {});
    else el.pause();
  }, [active, status.kind]);

  return (
    <div class="video-page">
      <video
        ref={element}
        class="video-player"
        controls={status.kind === "playing"}
        playsInline
        preload="auto"
        loop={video.mediaType === "image/gif"}
        onPlaying={() => setPlaying(true)}
        {...(poster?.status === "ready" && !playing ? { poster: poster.url } : {})}
      />
      {status.kind === "preparing" && <div class="video-status"><span class="spinner" /></div>}
      {status.kind === "failed" && (
        <div class="video-status failed">
          <div class="viewer-status-title">Video unavailable</div>
          <div class="meta">{status.message}</div>
          <button class="btn secondary" onClick={() => { setPlaying(false); setStatus({ kind: "preparing" }); setAttempt((a) => a + 1); }}>Retry</button>
        </div>
      )}
    </div>
  );
}
