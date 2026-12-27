import { memo } from "preact/compat";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { libsVersion } from "../../markdown/lazy";
import { renderMarkdown, type RenderedBlock } from "../../markdown/render";
import { dlog } from "../../util/debug";

/**
 * While streaming, re-render at most every `interval` ms, growing with the
 * text size (a huge growing block would otherwise re-layout every frame).
 */
function useThrottledText(text: string, live: boolean): string {
  const [shown, setShown] = useState(text);
  const last = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const latest = useRef(text);
  latest.current = text;
  const interval = live ? Math.min(250, Math.max(0, (text.length - 4000) / 40)) : 0;
  useEffect(() => {
    if (!interval) {
      if (timer.current) { clearTimeout(timer.current); timer.current = null; }
      if (shown !== text) setShown(text);
      last.current = performance.now();
      return;
    }
    if (timer.current) return;
    const wait = Math.max(0, interval - (performance.now() - last.current));
    timer.current = setTimeout(() => {
      timer.current = null;
      last.current = performance.now();
      setShown(latest.current);
    }, wait);
  }, [text, interval]);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);
  return interval ? shown : text;
}

// Clicks are delegated by the transcript. Keep each mounted preview's
// original source available independently of renderer cache turnover.
const mounted = new WeakMap<Element, string[]>();
function bindSources(el: Element, sources?: string[]) {
  if (sources) mounted.set(el, sources);
  else mounted.delete(el);
}

export function fullSource(el: HTMLElement): string | undefined {
  const root = el.closest(".mdb");
  return root ? mounted.get(root)?.[Number(el.dataset.src)] : undefined;
}

/** Keep the browser's actual scroller (and the Wrap toggle) alive while the
 * markdown renderer replaces a growing fence or table, even at completion. */
const ScrollBlock = memo(function ScrollBlock({ html, sources }: Pick<RenderedBlock, "html" | "sources">) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => bindSources(ref.current!, sources), [sources]);
  useLayoutEffect(() => {
    const root = ref.current!;
    const block = root.firstElementChild as HTMLElement | null;
    if (!block) { root.innerHTML = html; return; }
    const template = document.createElement("template");
    template.innerHTML = html;
    const next = template.content.firstElementChild as HTMLElement;
    const scroller = block.querySelector(":scope > pre, :scope > .table-scroll");
    const incoming = next.querySelector(":scope > pre, :scope > .table-scroll");
    if (!scroller || !incoming || scroller.tagName !== incoming.tagName || block.dataset.lang !== next.dataset.lang) {
      root.replaceChildren(next);
      return;
    }
    scroller.className = incoming.className;
    scroller.replaceChildren(...incoming.childNodes);
    block.querySelector(".code-note, .table-note")?.remove();
    const note = next.querySelector(".code-note, .table-note");
    if (note) scroller.after(note);
  }, [html]);
  return <div class="mdb" ref={ref} />;
});

/**
 * Markdown text. Each top-level block is its own element keyed by position, so
 * while streaming only the growing tail block's innerHTML changes. If a
 * canonical replacement is not a simple append, the previous blocks stay until
 * the new HTML is ready (computed synchronously here, so never empty).
 */
export const Markdown = memo(function Markdown({ text, live = false }: { text: string; live?: boolean }) {
  const libs = libsVersion.value;
  const shown = useThrottledText(text, live);
  const prev = useRef<RenderedBlock[]>([]);
  const blocks = useMemo(() => {
    try {
      const t0 = performance.now();
      const out = renderMarkdown(shown, live);
      const ms = performance.now() - t0;
      if (ms > 8) dlog(`[md] render ${ms.toFixed(1)} ms for ${shown.length} chars live=${live}`);
      return out;
    } catch {
      return prev.current;
    }
  }, [shown, libs, live]);
  prev.current = blocks;
  return (
    <div class="md">
      {blocks.map((b, i) => b.html.startsWith('<div class="code-block"') || b.html.startsWith('<div class="md-table"')
        ? <ScrollBlock key={i} html={b.html} sources={b.sources} />
        : <div class="mdb" key={i} ref={el => { if (el) bindSources(el, b.sources); }} dangerouslySetInnerHTML={{ __html: b.html }} />)}
    </div>
  );
});
