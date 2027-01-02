/**
 * Scratchpad (PAR-409–411): the open conversation's scratchpad.md, read-only.
 * In the chat view a button in the header, elsewhere a chip under it
 * ("Scratchpad" and its open to-do count), folds and unfolds a card below it; each conversation remembers whether its card
 * is open, closed by default so it never covers the chat unasked. Like the
 * TUI's card, the open card shows one truncated row per line, capped with
 * "▸ N more"; a tap on it shows every line wrapped (scrolling past its height
 * cap), another tap goes back. Nothing shows when the file is missing or blank,
 * or before the contents its summary's hash names are here.
 */
import { useEffect, useState } from "preact/hooks";
import { SCRATCHPAD_COLLAPSED_ROWS, scratchpadHeaderCount, type ScratchpadLine } from "../../../state/scratchpad";
import { useApp } from "../../context";

const GLYPHS: Record<ScratchpadLine["kind"], string> = { heading: "", open: "○", done: "✓", bullet: "•", note: "" };

export function useScratchpadLines(convId: string): ScratchpadLine[] {
  const app = useApp();
  const hash = app.sidebar.conversations.value.get(convId)?.scratchpad;
  return app.scratchpads.lines(hash);
}

export function ScratchpadChip({ convId }: { convId: string }) {
  const app = useApp();
  const lines = useScratchpadLines(convId);
  if (!lines.length) return null;
  const open = app.scratchpads.isOpen(convId);
  const count = scratchpadHeaderCount(lines);
  return (
    <button
      class="chat-chip scratch-chip"
      data-open={open ? "" : undefined}
      aria-expanded={open}
      aria-label={`Scratchpad${count ? `: ${count} open` : ""}`}
      onClick={() => { app.haptic("selection"); app.scratchpads.setOpen(convId, !open); }}
    >
      <span class="chat-chip-inner">
        <span class="eyebrow">Scratchpad</span>
        {count && <span class="chat-chip-count">{count}</span>}
      </span>
    </button>
  );
}

function LineView({ line }: { line: ScratchpadLine }) {
  const glyph = GLYPHS[line.kind];
  return (
    <div class="scratch-line" data-kind={line.kind} style={line.level ? { paddingLeft: `${line.level * 1.1}em` } : undefined}>
      {glyph && <span class="scratch-glyph">{glyph}</span>}
      <span class="scratch-text">
        {line.runs.map((r, i) => (r.urgent ? <span key={i} class="scratch-urgent">{r.text}</span> : r.text))}
      </span>
    </div>
  );
}

export function ScratchpadCard({ convId }: { convId: string }) {
  const app = useApp();
  const lines = useScratchpadLines(convId);
  const [expanded, setExpanded] = useState(false);
  useEffect(() => setExpanded(false), [convId]);
  // The keyboard leaves little of the chat: the card steps aside while it is up.
  if (!lines.length || !app.scratchpads.isOpen(convId) || app.ui.keyboard.value.visible) return null;
  const fits = lines.length <= SCRATCHPAD_COLLAPSED_ROWS;
  const shown = expanded || fits ? lines : lines.slice(0, SCRATCHPAD_COLLAPSED_ROWS - 1);
  return (
    <div
      class="scratch-card"
      data-expanded={expanded ? "" : undefined}
      role="button"
      aria-label={expanded ? "Scratchpad, every line" : "Scratchpad"}
      onClick={() => setExpanded(!expanded)}
    >
      {shown.map((l, i) => <LineView key={i} line={l} />)}
      {!expanded && !fits && <div class="scratch-line scratch-more">▸ {lines.length - shown.length} more</div>}
    </div>
  );
}
