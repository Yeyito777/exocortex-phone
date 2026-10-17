import { memo } from "preact/compat";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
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
      {blocks.map((b, i) => <div class="mdb" key={i} dangerouslySetInnerHTML={{ __html: b.html }} />)}
    </div>
  );
});
