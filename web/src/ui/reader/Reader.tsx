/**
 * Full text reader (PAR-332): every "Open" / "Read full" lands here. A tall
 * sheet with Done, Copy full text and Share, selectable monospaced text that
 * follows the text-size setting, and Find ("i/N" or "No matches", previous /
 * next, 150 ms debounce, at most 500 matches). The current match is selected
 * and scrolled into view; all matches are painted with the CSS Custom
 * Highlight API where available (no DOM mutation of the — possibly huge — text).
 *
 *   openReader({ title: "Bash output", text })
 */
import type { App } from "../../state/app";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { useApp } from "../context";
import { openSheet } from "../overlay/overlay";
import { IconChevronDown, IconCopy, IconSearch } from "../icons";
import { IconChevronUp, IconShare } from "./icons";
import "./reader.css";

export const READER_MAX_MATCHES = 500;
const FIND_DEBOUNCE_MS = 150;

export interface ReaderOptions {
  title: string;
  text: string;
  /** Initial find query (e.g. from "Find in chat"). */
  query?: string;
}

export function openReader(opts: ReaderOptions): () => void {
  return openSheet((close) => <Reader {...opts} onDone={close} />, { title: opts.title, tall: true });
}

/** Case-insensitive match offsets (at most `max`). */
export function findMatches(text: string, query: string, max = READER_MAX_MATCHES): number[] {
  const q = query.toLowerCase();
  if (!q) return [];
  const hay = text.length === text.toLowerCase().length ? text.toLowerCase() : null;
  const out: number[] = [];
  if (hay) {
    for (let i = hay.indexOf(q); i >= 0 && out.length < max; i = hay.indexOf(q, i + Math.max(1, q.length))) out.push(i);
    return out;
  }
  // Lowercasing changed the length (rare scripts): compare window by window.
  for (let i = 0; i + q.length <= text.length && out.length < max; i++) {
    if (text.slice(i, i + q.length).toLowerCase() === q) { out.push(i); i += q.length - 1; }
  }
  return out;
}

export function shareText(app: App, text: string): void {
  if (!app.bridge.has("share.present")) { app.copy(text); return; }
  app.haptic("light");
  void app.bridge.call("share.present", { text }).catch(() => {});
}

type HighlightRegistry = { set(name: string, h: unknown): void; delete(name: string): void };
const highlights = (): HighlightRegistry | null => (typeof CSS !== "undefined" && "highlights" in CSS ? (CSS as unknown as { highlights: HighlightRegistry }).highlights : null);
const HighlightCtor = (globalThis as unknown as { Highlight?: new (...r: Range[]) => unknown }).Highlight;

function Reader({ title, text, query: initialQuery, onDone }: ReaderOptions & { onDone(): void }) {
  const app = useApp();
  const pre = useRef<HTMLPreElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const [findOpen, setFindOpen] = useState(!!initialQuery);
  const [query, setQuery] = useState(initialQuery ?? "");
  const [debounced, setDebounced] = useState(initialQuery ?? "");
  const [current, setCurrent] = useState(0);

  useEffect(() => {
    const t = setTimeout(() => setDebounced(query), FIND_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [query]);
  const matches = useMemo(() => findMatches(text, debounced), [text, debounced]);
  useEffect(() => setCurrent(0), [matches]);

  // Paint all matches + select/scroll to the current one.
  useEffect(() => {
    const node = pre.current?.firstChild;
    const reg = highlights();
    if (!node || node.nodeType !== Node.TEXT_NODE) return;
    const len = debounced.length;
    if (reg && HighlightCtor) {
      if (matches.length) {
        reg.set("reader-match", new HighlightCtor(...matches.map((i) => { const r = new Range(); r.setStart(node, i); r.setEnd(node, i + len); return r; })));
      } else reg.delete("reader-match");
    }
    const at = matches[current];
    if (at === undefined) return;
    const range = new Range();
    range.setStart(node, at);
    range.setEnd(node, at + len);
    if (reg && HighlightCtor) reg.set("reader-current", new HighlightCtor(range));
    else { const sel = getSelection(); sel?.removeAllRanges(); sel?.addRange(range); }
    const sc = scroller.current;
    if (sc) {
      const r = range.getBoundingClientRect();
      const box = sc.getBoundingClientRect();
      if (r.top < box.top + 8 || r.bottom > box.bottom - 8) sc.scrollTop += r.top - box.top - box.height / 3;
    }
  }, [matches, current, debounced]);
  useEffect(() => () => { highlights()?.delete("reader-match"); highlights()?.delete("reader-current"); }, []);

  const step = (d: number) => {
    if (!matches.length) return;
    app.haptic("selection");
    setCurrent((c) => (c + d + matches.length) % matches.length);
  };
  const status = !debounced ? "" : matches.length ? `${current + 1}/${matches.length}${matches.length >= READER_MAX_MATCHES ? "+" : ""}` : "No matches";

  return (
    <div class="reader">
      <div class="reader-bar">
        <button class="reader-btn primary" onClick={onDone}>Done</button>
        <span class="reader-meta meta">{text.length.toLocaleString("en-US")} characters</span>
        <button class={`reader-icon${findOpen ? " on" : ""}`} aria-label="Find in text" aria-pressed={findOpen} onClick={() => setFindOpen(!findOpen)}><IconSearch /></button>
        <button class="reader-icon" aria-label="Copy full text" onClick={() => app.copy(text)}><IconCopy /></button>
        <button class="reader-icon" aria-label="Share" onClick={() => shareText(app, text)}><IconShare /></button>
      </div>
      {findOpen && (
        <div class="reader-find">
          <input
            class="reader-find-input"
            type="search"
            placeholder={`Find in ${title}`}
            aria-label="Find"
            value={query}
            autoFocus={!initialQuery}
            enterKeyHint="search"
            onInput={(e) => setQuery((e.target as HTMLInputElement).value)}
            onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); step(e.shiftKey ? -1 : 1); } }}
          />
          <span class="reader-find-status meta" aria-live="polite">{status}</span>
          <button class="reader-icon" aria-label="Previous match" disabled={!matches.length} onClick={() => step(-1)}><IconChevronUp /></button>
          <button class="reader-icon" aria-label="Next match" disabled={!matches.length} onClick={() => step(1)}><IconChevronDown /></button>
        </div>
      )}
      <div class="reader-scroll" ref={scroller}>
        <pre class="reader-text selectable" ref={pre}>{text}</pre>
      </div>
    </div>
  );
}
