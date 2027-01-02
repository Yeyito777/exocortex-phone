/**
 * Height estimates for transcript rows that are not mounted (virtualisation,
 * PAR-341). Estimates only size the spacers; the reading position never
 * depends on them (see Transcript.tsx: spacer drift absorbs any error).
 */
import type { Msg } from "../../state/transcript/model";
import type { AssistantFold } from "./fold";

const LINE = 21.75; // 14.5px × 1.5
const CHAR_W = 8.7; // monospace advance at 14.5px

const memo = new WeakMap<Msg, { width: number; scale: number; fold: unknown; h: number }>();
/** A folded notification or a turn's folded-work row (44 pt targets). */
const FOLD_ROW = 44;

/**
 * Memoised per message object (messages keep identity while unchanged) and
 * fold plan (`folded`: a notification row; `fold`: an assistant row's plan).
 */
export function estimateRowHeight(m: Msg, width: number, scale = 1, fold: AssistantFold | "folded" | null = null): number {
  const hit = memo.get(m);
  if (hit && hit.width === width && hit.scale === scale && hit.fold === fold) return hit.h;
  const h = fold === "folded" ? FOLD_ROW : estimate(m, width, scale, fold);
  memo.set(m, { width, scale, fold, h });
  return h;
}

function estimate(m: Msg, width: number, scale: number, fold: AssistantFold | null): number {
  const cols = Math.max(20, Math.floor(width / (CHAR_W * scale)));
  const lines = (text: string, c = cols) => text.split("\n").reduce((n, l) => n + Math.max(1, Math.ceil(l.length / c)), 0);
  const line = LINE * scale;
  switch (m.kind) {
    case "user":
      if (m.metadata?.voice || m.text.startsWith("[voice:")) return 120 * scale;
      return Math.min(2400, 20 + lines(m.text.slice(0, 6000), cols - 4) * line + (m.images?.length ? 92 : 0) + (m.automation ? 18 : 0));
    case "system":
      return m.metadata?.kind ? 24 : 44;
    case "instructions":
      return 36;
    case "assistant": {
      let h = 18 + (fold?.summary ? FOLD_ROW : 0);
      for (const [i, b] of m.blocks.entries()) {
        if (fold?.hidden?.has(i)) continue;
        if (b.type === "text") h += Math.min(6000, lines(b.text.slice(0, 20_000)) * line + 8 * (b.text.match(/\n\n/g)?.length ?? 0)) + 9;
        else if (b.type === "thinking") h += 43;
        else if (b.type === "tool_call") h += 30 + Math.min(12, lines(b.summary ?? "", cols + 6)) * 18;
      }
      return Math.min(8000, h);
    }
  }
}

/**
 * Sum the spacer on either side of a virtual window. Between history or
 * width changes only rows crossing that boundary can gain a measurement.
 * Scrolling by one row costs one lookup, independent of history length.
 */
export function spacerSum(start: number, estimate: (index: number) => number) {
  let boundary = start, height = 0;
  return (next: number) => {
    const sign = start === 0 ? 1 : -1;
    while (boundary < next) height += sign * estimate(boundary++);
    while (boundary > next) height -= sign * estimate(--boundary);
    return Math.max(0, height);
  };
}
