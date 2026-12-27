/**
 * Remote path completion (PAR-235), after the TUI's
 * `remote-path-completion.ts`: `list_path_directory {directory, prefix}` →
 * `path_directory_entries`, cached by prompt-spelled directory + prefix.
 * Fresh for 15 s, served stale (while revalidating) up to 5 min; in-flight
 * requests expire after 8 s. Directories first; dotfiles only for a "." prefix.
 */
import { signal } from "@preact/signals";
import { DaemonError, type DaemonClient } from "../daemon/client";
import type { PathDirectoryEntriesEvent, PathDirectoryEntry, PathDirectoryListing } from "../daemon/types";

const FRESH_MS = 15_000;
const STALE_MS = 5 * 60_000;
const INFLIGHT_MS = 8_000;
const MAX_LISTINGS = 192;

export interface PathItem {
  name: string;
  desc: "dir" | "file";
}

interface Cached { listing: PathDirectoryListing; receivedAt: number; usedAt: number }
interface Inflight { directory: string; prefix: string; at: number }

export function pathParts(token: string): { directory: string; prefix: string } | null {
  if (token === "~") return { directory: "~/", prefix: "" };
  const slash = token.lastIndexOf("/");
  if (slash < 0) return null;
  return { directory: token.slice(0, slash + 1), prefix: token.slice(slash + 1) };
}

export function matchesFromEntries(token: string, entries: readonly PathDirectoryEntry[]): PathItem[] {
  const parts = pathParts(token);
  if (!parts) return [];
  const { directory, prefix } = parts;
  return entries
    .filter((e) => e.name.startsWith(prefix) && (prefix.startsWith(".") || !e.name.startsWith(".")))
    .sort((a, b) => (a.type === "dir" ? 0 : 1) - (b.type === "dir" ? 0 : 1) || a.name.localeCompare(b.name))
    .map((e) => ({ name: `${directory}${e.name}${e.type === "dir" ? "/" : ""}`, desc: e.type }));
}

export class PathCompletionStore {
  /** Bumped when a listing arrives (re-render suggestions). */
  readonly version = signal(0);
  private readonly cache = new Map<string, Cached>();
  private readonly inflight = new Map<string, Inflight>();

  constructor(private readonly client: DaemonClient, private readonly now: () => number = Date.now) {}

  /** Cached matches for a token (requesting a refresh when stale), or null when unknown. */
  matches(token: string): PathItem[] | null {
    if (token === "~") return [{ name: "~/", desc: "dir" }];
    const cached = this.find(token);
    if (!cached) {
      this.request(token);
      return null;
    }
    cached.usedAt = this.now();
    if (this.now() - cached.receivedAt > FRESH_MS) this.request(token);
    return matchesFromEntries(token, cached.listing.entries);
  }

  request(token: string): void {
    const parts = pathParts(token);
    if (!parts || this.client.status.peek() !== "ready") return;
    const t = this.now();
    for (const [id, r] of this.inflight) if (t - r.at > INFLIGHT_MS) this.inflight.delete(id);
    const covered = [...this.inflight.values()].some((r) => r.directory === parts.directory
      && parts.prefix.startsWith(r.prefix) && (r.prefix.length > 0 || parts.prefix.length === 0));
    if (covered) return;
    const reqId = this.client.newReqId("path");
    this.inflight.set(reqId, { directory: parts.directory, prefix: parts.prefix, at: t });
    this.client.request<PathDirectoryEntriesEvent>({ type: "list_path_directory", reqId, directory: parts.directory, prefix: parts.prefix }, {
      timeoutMs: INFLIGHT_MS,
      accept: (e) => e.type === "path_directory_entries",
    }).then((e) => {
      for (const l of e.listings) this.store(l);
      const hit = this.find(token);
      return hit && e.listings.includes(hit.listing);
    }, (err: unknown) => {
      // Old daemons reject the command: an empty result, never a local fallback.
      // A timeout or lost connection is retried by the next keystroke instead.
      if (!(err instanceof DaemonError)) return false;
      this.store({ directory: parts.directory, prefix: parts.prefix, entries: [] });
      return true;
    }).then(updated => {
      this.inflight.delete(reqId);
      // Invalidating the picker without new data repeats the failed request.
      if (updated) this.version.value += 1;
    });
  }

  private find(token: string): Cached | null {
    const parts = pathParts(token);
    if (!parts) return null;
    let best: Cached | null = null;
    for (const [key, c] of this.cache) {
      if (this.now() - c.receivedAt > STALE_MS) { this.cache.delete(key); continue; }
      const l = c.listing;
      if (l.directory !== parts.directory || !parts.prefix.startsWith(l.prefix)) continue;
      if (l.truncated && l.prefix !== parts.prefix) continue;
      if (!best || l.prefix.length > best.listing.prefix.length) best = c;
    }
    return best;
  }

  private store(listing: PathDirectoryListing): void {
    const t = this.now();
    this.cache.set(`${listing.directory}\u0000${listing.prefix}`, { listing, receivedAt: t, usedAt: t });
    if (this.cache.size <= MAX_LISTINGS) return;
    const old = [...this.cache.entries()].sort((a, b) => a[1].usedAt - b[1].usedAt).slice(0, this.cache.size - MAX_LISTINGS);
    for (const [k] of old) this.cache.delete(k);
  }
}
