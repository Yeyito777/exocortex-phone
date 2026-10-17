/**
 * Image previews via `get_image` (docs/inline-images.md): PNG fitted to a box,
 * cached as object URLs (LRU). Inline base64 user images skip the round trip.
 */
import { signal, type Signal } from "@preact/signals";
import type { DaemonClient } from "../daemon/client";
import type { ImageDataEvent } from "../daemon/types";

export type ImageState = { status: "loading" } | { status: "ready"; url: string; width: number; height: number } | { status: "error"; message: string };

const MAX_ENTRIES = 80;
/** At most this many get_image requests in flight (TUI inlineimages.ts). */
const MAX_IN_FLIGHT = 3;
/** Retry backoff 250 ms → 4 s. */
const RETRY_DELAYS_MS = [250, 500, 1000, 2000, 4000];

export class ImageStore {
  private readonly entries = new Map<string, Signal<ImageState>>();
  private inFlight = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(private readonly client: DaemonClient) {}

  /** Reactive preview for `imageId` fitted to width×height device pixels. */
  preview(imageId: string, convId: string | undefined, width: number, height: number): Signal<ImageState> {
    const bucketW = Math.min(2048, Math.ceil(width / 128) * 128);
    const bucketH = Math.min(2048, Math.ceil(height / 128) * 128);
    const key = `${imageId}@${bucketW}x${bucketH}`;
    let s = this.entries.get(key);
    if (s) {
      this.entries.delete(key);
      this.entries.set(key, s);
      if (s.value.status === "error") void this.fetch(s, imageId, convId, bucketW, bucketH, 0);
      return s;
    }
    s = signal<ImageState>({ status: "loading" });
    this.entries.set(key, s);
    this.evict();
    void this.fetch(s, imageId, convId, bucketW, bucketH, 0);
    return s;
  }

  private async slot(): Promise<() => void> {
    if (this.inFlight >= MAX_IN_FLIGHT) await new Promise<void>((r) => this.waiting.push(r));
    this.inFlight += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.inFlight -= 1;
      this.waiting.shift()?.();
    };
  }

  private async fetch(s: Signal<ImageState>, imageId: string, convId: string | undefined, width: number, height: number, attempt: number): Promise<void> {
    s.value = { status: "loading" };
    const release = await this.slot();
    try {
      const e = await this.client.request<ImageDataEvent>(
        { type: "get_image", reqId: this.client.newReqId("img"), imageId, format: "png", width, height, ...(convId ? { convId } : {}) },
        { timeoutMs: 30_000, accept: (ev) => ev.type === "image_data" },
      );
      const bytes = Uint8Array.from(atob(e.base64), (c) => c.charCodeAt(0));
      const url = URL.createObjectURL(new Blob([bytes], { type: "image/png" }));
      s.value = { status: "ready", url, width: e.width, height: e.height };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // A just-pasted image may not be in the store yet: retry with backoff 250 ms → 4 s.
      if (attempt < RETRY_DELAYS_MS.length && /not found|timed out|connection/i.test(message)) {
        release();
        setTimeout(() => void this.fetch(s, imageId, convId, width, height, attempt + 1), RETRY_DELAYS_MS[attempt]);
        return;
      }
      s.value = { status: "error", message: /disabled|experimental/i.test(message) ? "Images are disabled on the daemon" : "Image unavailable" };
    } finally {
      release();
    }
  }

  private evict(): void {
    while (this.entries.size > MAX_ENTRIES) {
      const [key, s] = this.entries.entries().next().value as [string, Signal<ImageState>];
      if (s.value.status === "ready") URL.revokeObjectURL(s.value.url);
      this.entries.delete(key);
    }
  }
}
