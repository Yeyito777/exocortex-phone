/**
 * Full-screen transcript image viewer (PAR-252/254, old app
 * `TranscriptImageView.swift`): swipe between a message's images ("2/5"),
 * pinch-zoom 1×–6× with pan, double-tap to zoom, swipe down to close,
 * "Decoding image…" while loading, "Image unavailable" with Retry, and
 * Share / Save (`share.present`, `media.save`).
 *
 *   openImageViewer({ images, index, convId })
 *
 * Inline base64 images display directly; history refs load through
 * `get_image` previews (state/images.ts) at 2048 px.
 */
import { signal } from "@preact/signals";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { ImageAttachment, ImageRef } from "../../daemon/types";
import type { App } from "../../state/app";
import { bytesToBase64 } from "../../util/wav";
import { useApp } from "../context";
import { IconClose } from "../icons";
import { IconSave, IconShare } from "./icons";
import "./viewer.css";

export type ViewerImage = ImageRef | ImageAttachment;

interface ViewerState { images: ViewerImage[]; index: number; convId: string | undefined; id: number }

const viewer = signal<ViewerState | null>(null);
let seq = 0;

export function openImageViewer(opts: { images: ViewerImage[]; index: number; convId?: string }): void {
  if (!opts.images.length) return;
  viewer.value = { images: opts.images, index: Math.max(0, Math.min(opts.index, opts.images.length - 1)), convId: opts.convId, id: ++seq };
}

export function closeImageViewer(): void {
  viewer.value = null;
}

/** Mounted once in Root. */
export function ImageViewerHost() {
  const app = useApp();
  const v = viewer.value;
  useEffect(() => {
    if (!v) return;
    app.ui.sheetOpen.value = true;
    return () => { app.ui.sheetOpen.value = false; };
  }, [v?.id]);
  return v ? <Viewer key={v.id} state={v} /> : null;
}

function imageId(img: ViewerImage): string | undefined {
  return "id" in img ? img.id : img.imageId;
}

function inlineURL(img: ViewerImage): string | null {
  return "base64" in img && img.base64 ? `data:${img.mediaType};base64,${img.base64}` : null;
}

function displayName(img: ViewerImage, i: number): string {
  if ("name" in img && img.name) return img.name;
  const ext = img.mediaType === "image/jpeg" ? "jpg" : img.mediaType.split("/")[1] ?? "png";
  return `image-${i + 1}.${ext}`;
}

function Viewer({ state }: { state: ViewerState }) {
  const app = useApp();
  const pager = useRef<HTMLDivElement>(null);
  const [index, setIndex] = useState(state.index);
  const [zoomed, setZoomed] = useState(false);
  const [shown, setShown] = useState(false);
  const [dragY, setDragY] = useState(0);
  const [busy, setBusy] = useState<"share" | "save" | null>(null);
  const n = state.images.length;

  useLayoutEffect(() => {
    const el = pager.current;
    if (el) el.scrollLeft = state.index * el.clientWidth;
    const r = requestAnimationFrame(() => setShown(true));
    return () => cancelAnimationFrame(r);
  }, []);

  const close = () => {
    setShown(false);
    setTimeout(closeImageViewer, 200);
  };

  const onScroll = () => {
    const el = pager.current;
    if (!el) return;
    const i = Math.round(el.scrollLeft / Math.max(1, el.clientWidth));
    if (i !== index && i >= 0 && i < n) {
      setIndex(i);
      app.haptic("selection");
    }
  };

  // Swipe down (unzoomed) to dismiss.
  const drag = useRef<{ x: number; y: number; active: boolean } | null>(null);
  const onTouchStart = (e: TouchEvent) => {
    if (zoomed || e.touches.length !== 1) { drag.current = null; return; }
    const t = e.touches[0]!;
    drag.current = { x: t.clientX, y: t.clientY, active: false };
  };
  const onTouchMove = (e: TouchEvent) => {
    const d = drag.current;
    if (!d || e.touches.length !== 1) return;
    const t = e.touches[0]!;
    const dy = t.clientY - d.y;
    const dx = t.clientX - d.x;
    if (!d.active && dy > 12 && Math.abs(dy) > Math.abs(dx) * 1.4) d.active = true;
    if (d.active) {
      e.preventDefault();
      setDragY(Math.max(0, dy));
    }
  };
  const onTouchEnd = () => {
    const d = drag.current;
    drag.current = null;
    if (d?.active && dragY > 110) close();
    else setDragY(0);
  };

  const current = state.images[index]!;
  const bytesOf = async (img: ViewerImage): Promise<{ base64: string; mimeType: string } | null> => {
    if ("base64" in img && img.base64) return { base64: img.base64, mimeType: img.mediaType };
    const id = imageId(img);
    if (!id) return null;
    const s = app.images.preview(id, state.convId, 2048, 2048).peek();
    if (s.status !== "ready") return null;
    const buf = new Uint8Array(await (await fetch(s.url)).arrayBuffer());
    return { base64: bytesToBase64(buf), mimeType: "image/png" };
  };
  const share = async () => {
    setBusy("share");
    try {
      const b = await bytesOf(current);
      if (!b) throw new Error("The image is not loaded yet.");
      const name = displayName(current, index).replace(/\.\w+$/, b.mimeType === "image/png" ? ".png" : b.mimeType === "image/jpeg" ? ".jpg" : "$&");
      await app.bridge.call("share.present", { files: [{ name, mimeType: b.mimeType, base64: b.base64 }] });
    } catch (err) {
      if (!/cancel/i.test(String(err))) app.ui.toast(`Share failed: ${err instanceof Error ? err.message : String(err)}`, "error");
    } finally {
      setBusy(null);
    }
  };
  const save = async () => {
    setBusy("save");
    try {
      const b = await bytesOf(current);
      if (!b) throw new Error("The image is not loaded yet.");
      const res = await app.bridge.call("media.save", { base64: b.base64, mimeType: b.mimeType, name: displayName(current, index) });
      if (res?.saved) {
        app.notifyHaptic("success");
        app.ui.toast("Saved to Photos");
      }
    } catch (err) {
      if (!/cancel/i.test(String(err))) app.ui.toast(`Save failed: ${err instanceof Error ? err.message : String(err)}`, "error");
    } finally {
      setBusy(null);
    }
  };

  const fade = Math.max(0.25, 1 - dragY / 500);
  return (
    <div
      class={`viewer-layer${shown ? " shown" : ""}`}
      role="dialog"
      aria-label="Image viewer"
      style={{ "--viewer-bg-opacity": String(fade) }}
      onTouchStart={onTouchStart}
      onTouchMove={onTouchMove}
      onTouchEnd={onTouchEnd}
      onTouchCancel={onTouchEnd}
    >
      <div class="viewer-backdrop" />
      <div class="viewer-top">
        <button class="icon-btn viewer-close" aria-label="Close" onClick={close}><IconClose /></button>
        <span class="viewer-count meta" aria-live="polite">{n > 1 ? `${index + 1}/${n}` : ""}</span>
        <span class="viewer-top-spacer" />
      </div>
      <div
        class={`viewer-pager${zoomed ? " locked" : ""}`}
        ref={pager}
        onScroll={onScroll}
        style={dragY ? { transform: `translateY(${dragY}px) scale(${1 - Math.min(dragY, 300) / 1500})`, transition: "none" } : undefined}
      >
        {state.images.map((img, i) => (
          <div class="viewer-page" key={i}>
            {Math.abs(i - index) <= 1 && <ZoomImage app={app} img={img} convId={state.convId} active={i === index} onZoom={i === index ? setZoomed : undefined} />}
          </div>
        ))}
      </div>
      <div class="viewer-bottom">
        <span class="viewer-meta meta">{metaLine(current)}</span>
        <span class="viewer-actions">
          <button class="icon-btn" aria-label="Share image" disabled={!!busy} onClick={() => void share()}>{busy === "share" ? <span class="spinner" /> : <IconShare />}</button>
          <button class="icon-btn" aria-label="Save image" disabled={!!busy} onClick={() => void save()}>{busy === "save" ? <span class="spinner" /> : <IconSave />}</button>
        </span>
      </div>
    </div>
  );
}

function metaLine(img: ViewerImage): string {
  const parts: string[] = [];
  if (img.width && img.height) parts.push(`${img.width}×${img.height}`);
  if (img.sizeBytes) parts.push(img.sizeBytes < 1024 * 1024 ? `${Math.round(img.sizeBytes / 1024)} KB` : `${(img.sizeBytes / (1024 * 1024)).toFixed(1)} MB`);
  return parts.join(" · ");
}

type Load = { status: "loading" } | { status: "ready"; url: string } | { status: "error" };

function useImageURL(app: App, img: ViewerImage, convId: string | undefined, attempt: number): Load {
  const inline = inlineURL(img);
  const id = imageId(img);
  const preview = !inline && id ? app.images.preview(id, convId, 2048, 2048).value : null;
  const [decoded, setDecoded] = useState<Load>({ status: "loading" });
  const url = inline ?? (preview?.status === "ready" ? preview.url : null);
  useEffect(() => {
    if (!url) return;
    let alive = true;
    setDecoded({ status: "loading" });
    const probe = new Image();
    probe.src = url;
    probe.decode().then(() => { if (alive) setDecoded({ status: "ready", url }); }, () => { if (alive) setDecoded({ status: "error" }); });
    return () => { alive = false; };
  }, [url, attempt]);
  if (!inline && !id) return { status: "error" };
  if (preview && preview.status === "error") return { status: "error" };
  if (!url) return { status: "loading" };
  return decoded;
}

/** One page: pinch 1×–6×, pan while zoomed, double-tap toggles 2.5×. */
function ZoomImage({ app, img, convId, active, onZoom }: { app: App; img: ViewerImage; convId: string | undefined; active: boolean; onZoom: ((z: boolean) => void) | undefined }) {
  const [attempt, setAttempt] = useState(0);
  const load = useImageURL(app, img, convId, attempt);
  const box = useRef<HTMLDivElement>(null);
  const t = useRef({ scale: 1, x: 0, y: 0 });
  const gesture = useRef<{ d0: number; s0: number; cx: number; cy: number; x0: number; y0: number; px: number; py: number } | null>(null);
  const lastTap = useRef(0);
  const imgEl = useRef<HTMLImageElement>(null);

  const apply = (animate = false) => {
    const el = imgEl.current;
    if (!el) return;
    const { scale, x, y } = t.current;
    el.style.transition = animate ? "transform 0.22s var(--ease-out)" : "none";
    el.style.transform = `translate(${x}px, ${y}px) scale(${scale})`;
  };
  const clamp = () => {
    const el = box.current;
    const s = t.current;
    if (!el) return;
    s.scale = Math.max(1, Math.min(6, s.scale));
    const maxX = (el.clientWidth * (s.scale - 1)) / 2;
    const maxY = (el.clientHeight * (s.scale - 1)) / 2;
    s.x = Math.max(-maxX, Math.min(maxX, s.x));
    s.y = Math.max(-maxY, Math.min(maxY, s.y));
    if (s.scale === 1) { s.x = 0; s.y = 0; }
  };
  const setZoom = (z: boolean) => onZoom?.(z);
  useEffect(() => {
    if (!active && t.current.scale !== 1) {
      t.current = { scale: 1, x: 0, y: 0 };
      apply();
    }
  }, [active]);

  const onTouchStart = (e: TouchEvent) => {
    const s = t.current;
    if (e.touches.length === 2) {
      const [a, b] = [e.touches[0]!, e.touches[1]!];
      gesture.current = { d0: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY), s0: s.scale, cx: (a.clientX + b.clientX) / 2, cy: (a.clientY + b.clientY) / 2, x0: s.x, y0: s.y, px: 0, py: 0 };
      e.stopPropagation();
    } else if (e.touches.length === 1 && s.scale > 1) {
      const a = e.touches[0]!;
      gesture.current = { d0: 0, s0: s.scale, cx: a.clientX, cy: a.clientY, x0: s.x, y0: s.y, px: a.clientX, py: a.clientY };
      e.stopPropagation();
    }
  };
  const onTouchMove = (e: TouchEvent) => {
    const g = gesture.current;
    const el = box.current;
    if (!g || !el) return;
    const s = t.current;
    const r = el.getBoundingClientRect();
    if (e.touches.length === 2 && g.d0 > 0) {
      e.preventDefault();
      e.stopPropagation();
      const [a, b] = [e.touches[0]!, e.touches[1]!];
      const d = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
      const next = Math.max(0.8, Math.min(7, (g.s0 * d) / g.d0));
      // Keep the pinch centre under the fingers.
      const ox = g.cx - (r.left + r.width / 2);
      const oy = g.cy - (r.top + r.height / 2);
      const k = next / g.s0;
      s.scale = next;
      s.x = ox - (ox - g.x0) * k + ((a.clientX + b.clientX) / 2 - g.cx);
      s.y = oy - (oy - g.y0) * k + ((a.clientY + b.clientY) / 2 - g.cy);
      apply();
    } else if (e.touches.length === 1 && g.d0 === 0) {
      e.preventDefault();
      e.stopPropagation();
      const a = e.touches[0]!;
      s.x = g.x0 + (a.clientX - g.px);
      s.y = g.y0 + (a.clientY - g.py);
      apply();
    }
  };
  const onTouchEnd = (e: TouchEvent) => {
    if (gesture.current) e.stopPropagation();
    if (e.touches.length === 0) {
      gesture.current = null;
      clamp();
      apply(true);
      setZoom(t.current.scale > 1.01);
    }
  };
  const onClick = (e: MouseEvent) => {
    const now = Date.now();
    if (now - lastTap.current < 300) {
      const s = t.current;
      const el = box.current;
      if (s.scale > 1.01 || !el) {
        t.current = { scale: 1, x: 0, y: 0 };
      } else {
        const r = el.getBoundingClientRect();
        const ox = e.clientX - (r.left + r.width / 2);
        const oy = e.clientY - (r.top + r.height / 2);
        t.current = { scale: 2.5, x: -ox * 1.5, y: -oy * 1.5 };
        clamp();
      }
      apply(true);
      setZoom(t.current.scale > 1.01);
      app.haptic("light");
      lastTap.current = 0;
    } else {
      lastTap.current = now;
    }
  };

  return (
    <div class="zoom-box" ref={box} onTouchStart={onTouchStart} onTouchMove={onTouchMove} onTouchEnd={onTouchEnd} onClick={onClick}>
      {load.status === "ready" && <img ref={imgEl} class="zoom-img" src={load.url} alt="Image attachment" draggable={false} />}
      {load.status === "loading" && <div class="viewer-status"><span class="spinner" /><span class="meta">Decoding image…</span></div>}
      {load.status === "error" && (
        <div class="viewer-status">
          <div class="viewer-status-title">Image unavailable</div>
          <div class="meta">The image bytes are missing or could not be decoded.</div>
          <button class="chip-btn accent" onClick={(e) => { e.stopPropagation(); setAttempt((a) => a + 1); }}>Retry</button>
        </div>
      )}
    </div>
  );
}
