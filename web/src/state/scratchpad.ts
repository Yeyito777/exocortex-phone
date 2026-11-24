/**
 * Scratchpad (PAR-409–411, Exocortex docs/scratchpad.md): a conversation's
 * scratchpad.md rides on its summary as a 12-hex hash (`summary.scratchpad`,
 * absent when the file is missing or blank); the contents travel apart, keyed
 * by hash, in the bootstrap `scratchpads` event and in `scratchpad_updated`.
 * The phone keeps contents by hash (persisted under `cache/scratchpads`, LRU
 * bounded) and tells the daemon which hashes it holds (`scratchpadHashes`) so
 * the bootstrap leaves them out. The card shows only the contents its summary's
 * hash names: never another version.
 *
 * The parser is the TUI's (tui/src/scratchpadpanel.ts): `#` headings, `- [ ]`
 * and `- [x]` to-dos, `-` bullets, plain notes, `**urgent**` runs, nested
 * items indented a level per two leading spaces (at most three), blank lines
 * dropped.
 */
import { signal } from "@preact/signals";
import type { Event } from "../daemon/types";
import type { Persist } from "./persist";

export type ScratchpadLineKind = "heading" | "open" | "done" | "bullet" | "note";

/** Part of a line; `urgent` text was `**bold**` in the file. */
export interface ScratchpadRun {
  text: string;
  urgent: boolean;
}

export interface ScratchpadLine {
  kind: ScratchpadLineKind;
  /** Nesting level, 0–3. */
  level: number;
  runs: ScratchpadRun[];
}

/** `**text**` → urgent runs; an unpaired `**` stays as written. */
export function scratchpadRuns(text: string): ScratchpadRun[] {
  const runs: ScratchpadRun[] = [];
  let last = 0;
  for (const match of text.matchAll(/\*\*(.+?)\*\*/g)) {
    if (match.index > last) runs.push({ text: text.slice(last, match.index), urgent: false });
    runs.push({ text: match[1]!, urgent: true });
    last = match.index + match[0].length;
  }
  if (last < text.length) runs.push({ text: text.slice(last), urgent: false });
  return runs;
}

function cleanLine(line: string): string {
  return line.replace(/\t/g, "  ").replace(/[\x00-\x1F\x7F-\x9F]/g, "").trimEnd();
}

const levelOf = (leading: string) => Math.min(3, Math.floor(leading.length / 2));

/** The lines the card shows, blank lines dropped. */
export function parseScratchpad(content: string): ScratchpadLine[] {
  const lines: ScratchpadLine[] = [];
  for (const raw of content.split(/\r?\n/)) {
    const line = cleanLine(raw);
    if (!line.trim()) continue;
    const heading = /^\s*#{1,6}\s+(.*?)(?:\s+#+)?$/.exec(line);
    if (heading) {
      lines.push({ kind: "heading", level: 0, runs: scratchpadRuns(heading[1]!) });
      continue;
    }
    const todo = /^(\s*)[-*+]\s+\[([ xX])\](?:\s+(.*))?$/.exec(line);
    if (todo) {
      lines.push({ kind: todo[2] === " " ? "open" : "done", level: levelOf(todo[1]!), runs: scratchpadRuns(todo[3] ?? "") });
      continue;
    }
    const bullet = /^(\s*)[-*+]\s+(.*)$/.exec(line);
    if (bullet) {
      lines.push({ kind: "bullet", level: levelOf(bullet[1]!), runs: scratchpadRuns(bullet[2]!) });
      continue;
    }
    lines.push({ kind: "note", level: 0, runs: scratchpadRuns(line.trim()) });
  }
  return lines;
}

/** The header's count: open to-dos, or nothing when the file has no checkboxes. */
export function scratchpadHeaderCount(lines: readonly ScratchpadLine[]): string {
  if (!lines.some((l) => l.kind === "open" || l.kind === "done")) return "";
  return String(lines.filter((l) => l.kind === "open").length);
}

/** The collapsed card's cap, as the TUI's Tasks/Scratchpad cards (rows, incl. "▸ N more"). */
export const SCRATCHPAD_COLLAPSED_ROWS = 10;

export interface ScratchpadLimits {
  maxEntries: number;
  maxBytes: number;
}
export const DEFAULT_SCRATCHPAD_LIMITS: ScratchpadLimits = { maxEntries: 256, maxBytes: 1024 * 1024 };
/** At most this many conversations remember an open card. */
const MAX_OPEN = 200;
const CACHE_KEY = "cache/scratchpads";
const OPEN_KEY = "ui/scratchpad-open";

interface CacheFile { v: 1; entries: [string, string][] }
interface OpenFile { v: 1; ids: string[] }

export class ScratchpadStore {
  /** Contents by hash, least recently used first. Replaced (never mutated) on change. */
  readonly contents = signal<ReadonlyMap<string, string>>(new Map());
  /**
   * Conversations whose card is open (shown under the chat header). Closed by
   * default, so it never covers the chat until asked; remembered per conversation.
   */
  readonly open = signal<ReadonlySet<string>>(new Set());
  private bytes = 0;
  private parsedFor: string | null = null;
  private parsed: ScratchpadLine[] = [];

  constructor(private readonly persist: Persist, private readonly limits: ScratchpadLimits = DEFAULT_SCRATCHPAD_LIMITS) {}

  static readonly KEYS = [CACHE_KEY, OPEN_KEY];

  hydrate(cache: unknown, open: unknown): void {
    const c = cache as Partial<CacheFile> | null | undefined;
    if (c?.v === 1 && Array.isArray(c.entries)) {
      const next = new Map<string, string>();
      let bytes = 0;
      for (const item of c.entries) {
        if (Array.isArray(item) && typeof item[0] === "string" && typeof item[1] === "string") {
          next.set(item[0], item[1]);
          bytes += item[1].length;
        }
      }
      this.bytes = bytes;
      this.contents.value = this.evict(next);
    }
    const o = open as Partial<OpenFile> | null | undefined;
    if (o?.v === 1 && Array.isArray(o.ids)) this.open.value = new Set(o.ids.filter((x): x is string => typeof x === "string"));
  }

  /** Hashes held, most recently used first (client_capabilities.scratchpadHashes). */
  hashes(): string[] {
    return [...this.contents.peek().keys()].reverse();
  }

  get(hash: string | undefined): string | undefined {
    return hash ? this.contents.value.get(hash) : undefined;
  }

  /** Parsed lines for a summary's hash: empty without a scratchpad, or before its contents are here. */
  lines(hash: string | undefined): ScratchpadLine[] {
    const content = this.get(hash);
    if (!content) return [];
    if (content !== this.parsedFor) {
      this.parsed = parseScratchpad(content);
      this.parsedFor = content;
    }
    return this.parsed;
  }

  /** Handle `scratchpads` / `scratchpad_updated`; true when the event was one of them. */
  apply(e: Event): boolean {
    if (e.type === "scratchpads") {
      this.putMany(e.scratchpads.map((s) => [s.hash, s.content]));
      return true;
    }
    if (e.type === "scratchpad_updated") {
      // content null: missing or blank, the summary drops its hash. No hash: an older daemon.
      if (e.content != null && e.hash) this.putMany([[e.hash, e.content]]);
      return true;
    }
    return false;
  }

  private putMany(items: [string, string][]): void {
    const prev = this.contents.peek();
    let changed = false;
    const next = new Map(prev);
    for (const [hash, content] of items) {
      if (typeof hash !== "string" || typeof content !== "string") continue;
      if (next.has(hash)) { next.delete(hash); next.set(hash, content); continue; }
      next.set(hash, content);
      this.bytes += content.length;
      changed = true;
    }
    this.contents.value = this.evict(next);
    if (changed) this.persist.schedule(CACHE_KEY, 1000, () => ({ v: 1, entries: [...this.contents.peek()] } satisfies CacheFile));
  }

  private evict(map: Map<string, string>): Map<string, string> {
    while (map.size > this.limits.maxEntries || (map.size > 1 && this.bytes > this.limits.maxBytes)) {
      const [hash, content] = map.entries().next().value!;
      map.delete(hash);
      this.bytes -= content.length;
    }
    return map;
  }

  isOpen(convId: string): boolean {
    return this.open.value.has(convId);
  }

  setOpen(convId: string, open: boolean): void {
    const prev = this.open.peek();
    if (prev.has(convId) === open) return;
    const ids = [...prev].filter((x) => x !== convId);
    if (open) ids.push(convId);
    this.open.value = new Set(ids.slice(-MAX_OPEN));
    void this.persist.setJSON(OPEN_KEY, { v: 1, ids: [...this.open.peek()] } satisfies OpenFile);
  }
}
