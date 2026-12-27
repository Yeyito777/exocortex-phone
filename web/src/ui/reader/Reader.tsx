/**
 * Full text reader (PAR-332), loaded on first use (open it with `openReader`
 * from ./index.ts). A tall sheet with Done, Copy full text and Share,
 * selectable monospaced text that follows the text-size setting, and Find
 * ("i/N" or "No matches", previous / next, 150 ms debounce, at most 500
 * matches). The current match is selected and scrolled into view; all matches
 * are painted with the CSS Custom Highlight API where available (no DOM
 * mutation of the — possibly huge — text). `ReaderView` embeds the same reader
 * in another sheet (System prompt).
 */
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { useApp } from "../context";
import { openSheet } from "../overlay/overlay";
import { IconChevronDown, IconChevronUp, IconCopy, IconSearch, IconShare } from "../icons";
import { findMatches, READER_MAX_MATCHES, shareText, type ReaderOptions } from "./index";
import "./reader.css";

const FIND_DEBOUNCE_MS = 150;

type HighlightRegistry = { set(name: string, h: unknown): void; delete(name: string): void };
const highlights = (): HighlightRegistry | null => (typeof CSS !== "undefined" && "highlights" in CSS ? (CSS as unknown as { highlights: HighlightRegistry }).highlights : null);
const HighlightCtor = (globalThis as unknown as { Highlight?: new (...r: Range[]) => unknown }).Highlight;

export function openReaderSheet(opts: ReaderOptions): void {
  openSheet((close) => <ReaderView {...opts} onDone={close} />, { title: opts.title, tall: true });
}

/** The reader body; without `onDone` (embedded) there is no Done button. `empty` replaces a blank text. */
export function ReaderView({ title, text, query: initialQuery, onDone, empty }: ReaderOptions & { onDone?(): void; empty?: string }) {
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
    reg?.delete("reader-current");
    if (!node || node.nodeType !== Node.TEXT_NODE) {
      reg?.delete("reader-match");
      return;
    }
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
    if (!sc) return;
    const reveal = () => {
      const r = range.getBoundingClientRect();
      const box = sc.getBoundingClientRect();
      if (r.top < box.top + 8 || r.bottom > box.bottom - 8) sc.scrollTop += r.top - box.top - box.height / 3;
    };
    reveal();
    // The keyboard or a rotation can hide the match without a new query.
    const resize = new ResizeObserver(reveal);
    resize.observe(sc);
    return () => {
      resize.disconnect();
      if (!reg || !HighlightCtor) {
        const sel = getSelection();
        if (sel?.rangeCount && sel.getRangeAt(0) === range) sel.removeAllRanges();
      }
    };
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
      <div class="reader-controls">
        <div class="reader-bar">
          {onDone && <button class="btn plain reader-done" onClick={onDone}>Done</button>}
          <span class="reader-meta meta">{text ? `${text.length.toLocaleString("en-US")} characters` : ""}</span>
          <button class={`reader-icon${findOpen ? " on" : ""}`} aria-label="Find in text" aria-pressed={findOpen} disabled={!text} onClick={() => setFindOpen(!findOpen)}><IconSearch /></button>
          <button class="reader-icon" aria-label="Copy full text" disabled={!text} onClick={() => app.copy(text)}><IconCopy /></button>
          <button class="reader-icon" aria-label="Share" disabled={!text} onClick={() => shareText(app, text)}><IconShare /></button>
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
      </div>
      <div class="reader-scroll" ref={scroller}>
        {text || !empty ? <pre class="reader-text selectable" ref={pre}>{text}</pre> : <div class="reader-empty meta">{empty}</div>}
      </div>
    </div>
  );
}
