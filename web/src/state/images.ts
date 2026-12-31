/**
 * Image previews via `get_image` (docs/inline-images.md): PNG fitted to a box,
 * cached as object URLs (LRU). Inline base64 user images skip the round trip.
 */
import { signal, type Signal } from "@preact/signals";
import type { DaemonClient } from "../daemon/client";
import type { ImageDataEvent } from "../daemon/types";
import { base64ToBytes } from "../util/wav";

export type ImageState = { status: "loading" } | { status: "ready"; url: string; width: number; height: number; retry(): void } | { status: "error"; message: string; retry(): void };

const MAX_ENTRIES = 80;
const MAX_BYTES = 12 * 1024 * 1024;
/** At most this many get_image requests in flight (TUI inlineimages.ts). */
const MAX_IN_FLIGHT = 3;
/** Retry backoff 250 ms → 4 s. */
const RETRY_DELAYS_MS = [250, 500, 1000, 2000, 4000];

interface Preview {
  key: string;
  state: Signal<ImageState>;
  watched: boolean;
  bytes: number;
  retry?: ReturnType<typeof setTimeout>;
  queued?: AbortController;
}

export class ImageStore {
  private readonly entries = new Map<string, Preview>();
  private bytes = 0;
  private inFlight = 0;
  private readonly waiting = new Map<Preview, () => void>();

  private readonly unsubscribe: () => void;

  constructor(private readonly client: DaemonClient) {
    this.unsubscribe = client.status.subscribe(status => {
      if (status === "ready") this.drain();
    });
  }

  /** Reactive preview for `imageId` fitted to width×height device pixels. */
  preview(imageId: string, convId: string | undefined, width: number, height: number): Signal<ImageState> {
    const bucketW = Math.min(2048, Math.ceil(width / 128) * 128);
    const bucketH = Math.min(2048, Math.ceil(height / 128) * 128);
    const key = `${imageId}@${bucketW}x${bucketH}`;
    const hit = this.entries.get(key);
    if (hit) {
      this.entries.delete(key);
      this.entries.set(key, hit);
      return hit.state;
    }
    // A rendered thumbnail or viewer still needs its URL, even if it is
    // older than everything else. Trim again when its last reader unmounts.
    const entry: Preview = {
      key, watched: false, bytes: 0,
      state: signal<ImageState>({ status: "loading" }, {
        watched: () => { entry.watched = true; },
        unwatched: () => {
          entry.watched = false;
          if (entry.state.peek().status === "error") this.drop(entry);
          else this.trim();
        },
      }),
    };
    this.entries.set(key, entry);
    this.trim(entry);
    this.enqueue(entry, imageId, convId, bucketW, bucketH, 0);
    return entry.state;
  }

  private enqueue(entry: Preview, imageId: string, convId: string | undefined, width: number, height: number, attempt: number): void {
    const start = () => { void this.fetch(entry, imageId, convId, width, height, attempt); };
    // Keep offline work here so eviction can cancel it before reconnect.
    this.waiting.set(entry, start);
    this.drain();
  }

  private drain(): void {
    while (this.inFlight < MAX_IN_FLIGHT && this.client.status.peek() === "ready") {
      // On reconnect the backlog can span many screens of old thumbnails.
      // Keep FIFO order within visible previews and within prefetches.
      let next = this.waiting.entries().next().value;
      for (const candidate of this.waiting) {
        if (candidate[0].watched) { next = candidate; break; }
      }
      if (!next) break;
      this.waiting.delete(next[0]);
      next[1]();
    }
  }

  private async fetch(entry: Preview, imageId: string, convId: string | undefined, width: number, height: number, attempt: number): Promise<void> {
    this.inFlight++;
    // A successful transport can still deliver bytes the viewer cannot decode.
    // Retry that exact response once, leaving newer responses alone.
    const retry = () => {
      const state = entry.state.peek();
      if (this.entries.get(entry.key) !== entry || state.status === "loading" || state.retry !== retry) return;
      if (state.status === "ready") {
        URL.revokeObjectURL(state.url);
        this.bytes -= entry.bytes;
        entry.bytes = 0;
      }
      entry.state.value = { status: "loading" };
      this.enqueue(entry, imageId, convId, width, height, 0);
    };
    try {
      // A preceding upload may still be blocking native handoff. Eviction
      // can withdraw this read until then. Once sent it counts against the
      // three-request limit until the daemon answers, even after eviction.
      const queued = entry.queued = new AbortController();
      const e = await this.client.request<ImageDataEvent>(
        { type: "get_image", reqId: this.client.newReqId("img"), imageId, format: "png", width, height, ...(convId ? { convId } : {}) },
        {
          timeoutMs: 30_000, accept: (ev) => ev.type === "image_data",
          signal: queued.signal, beforeWrite: () => { entry.queued = undefined; },
        },
      );
      // A switch or warning may have discarded this entry while loading.
      if (this.entries.get(entry.key) !== entry) return;
      const bytes = base64ToBytes(e.base64);
      const url = URL.createObjectURL(new Blob([bytes], { type: "image/png" }));
      entry.bytes = Math.max(bytes.length, e.width * e.height * 4);
      this.bytes += entry.bytes;
      entry.state.value = { status: "ready", url, width: e.width, height: e.height, retry };
      this.trim();
    } catch (err) {
      if (this.entries.get(entry.key) !== entry) return;
      const message = err instanceof Error ? err.message : String(err);
      // A just-pasted image may not be in the store yet: retry with backoff 250 ms → 4 s.
      if (attempt < RETRY_DELAYS_MS.length && /not found|timed out|connection/i.test(message)) {
        entry.retry = setTimeout(() => this.enqueue(entry, imageId, convId, width, height, attempt + 1), RETRY_DELAYS_MS[attempt]);
        return;
      }
      entry.state.value = { status: "error", message: "Image unavailable", retry };
      // Reading a terminal error during render must not start a new request.
      if (!entry.watched) this.drop(entry);
    } finally {
      this.inFlight--;
      this.drain();
    }
  }

  private drop(entry: Preview): void {
    if (this.entries.get(entry.key) !== entry) return;
    this.entries.delete(entry.key);
    this.waiting.delete(entry);
    entry.queued?.abort();
    clearTimeout(entry.retry);
    this.bytes -= entry.bytes;
    const s = entry.state.peek();
    if (s.status === "ready") URL.revokeObjectURL(s.url);
  }

  private trim(justAdded?: Preview): void {
    for (const entry of this.entries.values()) {
      if (this.entries.size <= MAX_ENTRIES && this.bytes <= MAX_BYTES) break;
      if (!entry.watched && entry !== justAdded) this.drop(entry);
    }
  }

  releaseUnused(): void {
    for (const entry of this.entries.values()) if (!entry.watched) this.drop(entry);
  }

  dispose(): void {
    this.unsubscribe();
    for (const entry of this.entries.values()) this.drop(entry);
  }
}
