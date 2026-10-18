/**
 * Height estimates for transcript rows that are not mounted (virtualisation,
 * PAR-341). Estimates only size the spacers; the reading position never
 * depends on them (see Transcript.tsx: spacer drift absorbs any error).
 */
import type { Msg } from "../../state/transcript/model";

const LINE = 21.75; // 14.5px × 1.5
const CHAR_W = 8.7; // monospace advance at 14.5px

const memo = new WeakMap<Msg, { width: number; scale: number; h: number }>();

/** Memoised per message object (messages keep identity while unchanged). */
export function estimateRowHeight(m: Msg, width: number, scale = 1): number {
  const hit = memo.get(m);
  if (hit && hit.width === width && hit.scale === scale) return hit.h;
  const h = estimate(m, width, scale);
  memo.set(m, { width, scale, h });
  return h;
}

function estimate(m: Msg, width: number, scale: number): number {
  const cols = Math.max(20, Math.floor(width / (CHAR_W * scale)));
  const lines = (text: string, c = cols) => text.split("\n").reduce((n, l) => n + Math.max(1, Math.ceil(l.length / c)), 0);
  const line = LINE * scale;
  switch (m.kind) {
    case "user":
      return Math.min(2400, 20 + lines(m.text.slice(0, 6000), cols - 4) * line + (m.images?.length ? 92 : 0) + (m.automation ? 18 : 0));
    case "system":
      return m.metadata?.kind ? 24 : 44;
    case "instructions":
      return 36;
    case "assistant": {
      let h = 18;
      for (const b of m.blocks) {
        if (b.type === "text") h += Math.min(6000, lines(b.text.slice(0, 20_000)) * line + 8 * (b.text.match(/\n\n/g)?.length ?? 0)) + 9;
        else if (b.type === "thinking") h += 43;
        else if (b.type === "tool_call") h += 30 + Math.min(12, lines(b.summary ?? "", cols + 6)) * 18;
      }
      return Math.min(8000, h);
    }
  }
}
