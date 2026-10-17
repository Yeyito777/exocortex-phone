import { memo } from "preact/compat";
import { useMemo, useRef } from "preact/hooks";
import { libsVersion } from "../../markdown/lazy";
import { renderMarkdown, type RenderedBlock } from "../../markdown/render";

/**
 * Markdown text. Each top-level block is its own element keyed by position, so
 * while streaming only the growing tail block's innerHTML changes. If a
 * canonical replacement is not a simple append, the previous blocks stay until
 * the new HTML is ready (computed synchronously here, so never empty).
 */
export const Markdown = memo(function Markdown({ text }: { text: string }) {
  const libs = libsVersion.value;
  const prev = useRef<RenderedBlock[]>([]);
  const blocks = useMemo(() => {
    try {
      return renderMarkdown(text);
    } catch {
      return prev.current;
    }
  }, [text, libs]);
  prev.current = blocks;
  return (
    <div class="md">
      {blocks.map((b, i) => <div class="mdb" key={i} dangerouslySetInnerHTML={{ __html: b.html }} />)}
    </div>
  );
});
