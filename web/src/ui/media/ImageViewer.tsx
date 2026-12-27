/**
 * Full-screen transcript image viewer (PAR-252/254, old app
 * `TranscriptImageView.swift`): swipe between a message's images ("2/5"),
 * pinch-zoom 1×–6× with pan, double-tap to zoom, swipe down to close,
 * "Decoding image…" while loading, "Image unavailable" with Retry, and
 * Share / Save (`share.present`, `media.save`).
 *
 *   openImageViewer({ images, index, convId })
 *
 * The host is mounted once in Root; the viewer itself (./Viewer.tsx) is a
 * lazy chunk loaded on first open.
 */
import { signal } from "@preact/signals";
import { useEffect, useState } from "preact/hooks";
import type { ImageAttachment, ImageRef } from "../../daemon/types";
import { useApp } from "../context";
import { lazy } from "../lazy";

export type ViewerImage = ImageRef | ImageAttachment;

export interface ViewerState { images: ViewerImage[]; index: number; convId: string | undefined; id: number }

const viewer = signal<ViewerState | null>(null);
let seq = 0;
const loadViewer = lazy(() => import("./Viewer"));

export function openImageViewer(opts: { images: ViewerImage[]; index: number; convId?: string }): void {
  if (!opts.images.length) return;
  viewer.value = { images: opts.images, index: Math.max(0, Math.min(opts.index, opts.images.length - 1)), convId: opts.convId, id: ++seq };
}

export function closeImageViewer(id?: number): void {
  if (id === undefined || viewer.peek()?.id === id) viewer.value = null;
}

/** Mounted once in Root. */
export function ImageViewerHost() {
  const app = useApp();
  const v = viewer.value;
  const [mod, setMod] = useState<Awaited<ReturnType<typeof loadViewer>> | null>(null);
  useEffect(() => {
    if (!v) return;
    app.ui.viewerOpen.value = true;
    if (!mod) loadViewer().then(setMod, (err: unknown) => { closeImageViewer(v.id); app.ui.toast(`Could not open the image: ${err instanceof Error ? err.message : String(err)}`, "error"); });
    return () => { app.ui.viewerOpen.value = false; };
  }, [v?.id]);
  return v && mod ? <mod.Viewer key={v.id} state={v} /> : null;
}
