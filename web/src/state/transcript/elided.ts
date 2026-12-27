/**
 * Elided history blocks (Exocortex protocol `history-folded-elision`; TUI:
 * tui/src/events/elided-blocks.ts).
 *
 * Folded, the transcript shows a turn's reply and none of its work, so pages
 * requested folded arrive with the tool calls and thinking the view hides
 * emptied and marked `elided` with where they live. Nothing reads that content
 * until the work is shown (an opened fold, Show all work, Find in chat, Copy):
 * the client fetches it first with `load_display_blocks`. Pure helpers here;
 * the requests live in state/elided-loader.ts.
 */
import type { Block, ElidedBlockRef } from "../../daemon/types";
import { sameWireValue, type AssistantMsg, type Msg } from "./model";

/** Most ranges one request names (the daemon accepts up to 1,000). */
export const MAX_RANGES_PER_REQUEST = 500;
/** About one screen of tool calls and thinking: the open's prefetch reply limit (TUI: PREFETCH_SCREEN_BYTES). */
export const PREFETCH_SCREEN_BYTES = 32 * 1024;
/** Blocks (a message counts as a few) above the first one in view that Show all work fetches first (TUI: UNFOLD_KEEP_BLOCKS). */
export const UNFOLD_KEEP_BLOCKS = 90;
const UNFOLD_MESSAGE_BLOCKS = 3;

export interface BlockRange { entry: number; start: number; end: number }
export interface LoadedRange { entry: number; start: number; blocks: Block[] }

export const refKey = (ref: ElidedBlockRef): string => `${ref.entry}:${ref.block}`;

export function elidedRef(block: Block): ElidedBlockRef | undefined {
  return block.type === "tool_call" || block.type === "thinking" ? block.elided : undefined;
}

/** Elided blocks of `msgs` in history order, except those `skip` names (refKey). */
export function elidedRefs(msgs: readonly Msg[], skip?: ReadonlySet<string>): ElidedBlockRef[] {
  const refs: ElidedBlockRef[] = [];
  for (const m of msgs) {
    if (m.kind !== "assistant") continue;
    for (const b of m.blocks) {
      const ref = elidedRef(b);
      if (ref && !skip?.has(refKey(ref))) refs.push(ref);
    }
  }
  return refs;
}

export function hasElided(msgs: readonly Msg[], skip?: ReadonlySet<string>): boolean {
  for (const m of msgs) {
    if (m.kind !== "assistant") continue;
    for (const b of m.blocks) {
      const ref = elidedRef(b);
      if (ref && !skip?.has(refKey(ref))) return true;
    }
  }
  return false;
}

/**
 * One range per entry, from its first elided block to its last, in the order
 * given: the blocks between (tool results without output, text) are small and
 * come back unchanged, and a long turn is one range instead of hundreds.
 */
export function rangesFor(refs: readonly ElidedBlockRef[], limit = MAX_RANGES_PER_REQUEST): BlockRange[] {
  const ranges: BlockRange[] = [];
  const byEntry = new Map<number, BlockRange>();
  for (const ref of refs) {
    const range = byEntry.get(ref.entry);
    if (range) {
      range.start = Math.min(range.start, ref.block);
      range.end = Math.max(range.end, ref.block + 1);
      continue;
    }
    if (ranges.length >= limit) continue;
    const next = { entry: ref.entry, start: ref.block, end: ref.block + 1 };
    byEntry.set(ref.entry, next);
    ranges.push(next);
  }
  return ranges;
}

/** Elided blocks `lookup` has content for, put in place. Returns `msgs` itself when nothing changed. */
function patch(msgs: Msg[], lookup: (m: AssistantMsg, ref: ElidedBlockRef) => Block | undefined): Msg[] {
  let out: Msg[] | null = null;
  msgs.forEach((m, i) => {
    if (m.kind !== "assistant") return;
    let blocks: Block[] | null = null;
    m.blocks.forEach((b, bi) => {
      const ref = elidedRef(b);
      if (!ref) return;
      const full = lookup(m, ref);
      if (!full || full.type !== b.type || elidedRef(full)) return;
      if (full.type === "tool_call" && b.type === "tool_call" && full.toolCallId !== b.toolCallId) return;
      blocks ??= m.blocks.slice();
      blocks[bi] = full;
    });
    if (!blocks) return;
    out ??= msgs.slice();
    out[i] = { ...m, blocks };
  });
  return out ?? msgs;
}

/** Put fetched blocks (display_blocks_loaded) in place of the elided ones they answer. */
export function applyDisplayBlocks(msgs: Msg[], ranges: readonly LoadedRange[]): Msg[] {
  const loaded = new Map<string, Block>();
  for (const range of ranges) range.blocks.forEach((block, offset) => loaded.set(`${range.entry}:${range.start + offset}`, block));
  return loaded.size ? patch(msgs, (_, ref) => loaded.get(refKey(ref))) : msgs;
}

/**
 * A render key may be just the absolute index (legacy history), or a
 * reused clock after an offline rewind. Check the overlapping work before
 * inheriting any of it. Folded calls retain their IDs, thinking does not.
 * A non-reset live update can also continue an older reply with no clock,
 * including adjoining pages and corrections to the visible reply text.
 */
export function sameAssistantWork(old: AssistantMsg, next: AssistantMsg, source: "reload" | "update" = "reload"): boolean {
  if (old === next) return true;
  const a = old.blockStart ?? 0, b = next.blockStart ?? 0;
  const end = Math.min(a + old.blocks.length, b + next.blocks.length);
  if (old.metadata?.startedAt !== next.metadata?.startedAt) return false;
  let identified = source === "update" || old.metadata?.startedAt !== undefined;
  for (let i = Math.max(a, b); i < end; i++) {
    const left = old.blocks[i - a]!, right = next.blocks[i - b]!;
    if (left.type !== right.type) return false;
    if (left.type === "tool_call" || left.type === "tool_result") {
      const tool = right as typeof left;
      if (left.toolCallId !== tool.toolCallId || left.toolName !== tool.toolName) return false;
      // A provider may reuse call ids. Only compare data that both pages
      // reveal: folded calls omit input and compact results omit output.
      if (left.type === "tool_call" && right.type === "tool_call") {
        if (!left.elided && !right.elided && !sameWireValue(left.input, right.input)) return false;
      } else if (left.type === "tool_result" && right.type === "tool_result") {
        if (left.outputRef !== undefined && right.outputRef !== undefined && left.outputRef !== right.outputRef) return false;
        if (left.isError !== right.isError || (left.output && right.output && left.output !== right.output)) return false;
        if ((left.images?.length || right.images?.length) && !sameWireValue(left.images, right.images)) return false;
      }
      identified = true;
    } else if (source === "update" && left.type === "text") continue;
    else if (!elidedRef(left) && !elidedRef(right) && left.text !== (right as typeof left).text) return false;
  }
  return identified;
}

/**
 * A reload (reconnect, history_updated, reopen) brings folded pages again:
 * work already fetched for the same message stays in.
 */
export function keepFetched(prev: readonly Msg[], next: Msg[]): Msg[] {
  if (!hasElided(next)) return next;
  const before = new Map<string, AssistantMsg>();
  for (const m of prev) if (m.kind === "assistant" && m.idx !== undefined) before.set(m.key, m);
  if (!before.size) return next;
  for (const m of next) {
    if (m.kind !== "assistant") continue;
    const old = before.get(m.key);
    if (old && !sameAssistantWork(old, m)) before.delete(m.key);
  }
  return patch(next, (m, ref) => {
    const old = before.get(m.key);
    if (!old || old.idx !== ref.entry) return undefined;
    return old.blocks[ref.block - (old.blockStart ?? 0)];
  });
}

// ── Show all work: what is around the view first ────────────────────

/**
 * Elided blocks from about UNFOLD_KEEP_BLOCKS blocks above the first message
 * in view (`topKey`; null at the bottom) to the end: what Show all work needs
 * before it shows (TUI: trimHistoryAboveView keeps the same stretch). The
 * history further up fetches its work as its rows mount, so a folded window
 * (which covers far more history than the unfolded view needs) never costs
 * more than the unfolded view would have loaded.
 */
export function refsFromView(msgs: readonly Msg[], topKey: string | null, skip?: ReadonlySet<string>): ElidedBlockRef[] {
  let at = topKey === null ? msgs.length - 1 : msgs.findIndex((m) => m.key === topKey);
  if (at < 0) at = msgs.length - 1;
  if (at < 0) return [];
  const top = msgs[at]!;
  let keepFrom = topKey === null && top.kind === "assistant" ? top.blocks.length : 0;
  let budget = UNFOLD_KEEP_BLOCKS;
  for (;;) {
    const m = msgs[at]!;
    if (m.kind === "assistant") {
      if (keepFrom > budget) { keepFrom -= budget; break; }
      budget -= keepFrom;
      keepFrom = 0;
    } else {
      budget -= UNFOLD_MESSAGE_BLOCKS;
    }
    if (budget <= 0 || at === 0) break;
    at--;
    const previous = msgs[at]!;
    keepFrom = previous.kind === "assistant" ? previous.blocks.length : 0;
  }
  const refs: ElidedBlockRef[] = [];
  for (let i = at; i < msgs.length; i++) {
    const m = msgs[i]!;
    if (m.kind !== "assistant") continue;
    for (let b = i === at ? keepFrom : 0; b < m.blocks.length; b++) {
      const ref = elidedRef(m.blocks[b]!);
      if (ref && !skip?.has(refKey(ref))) refs.push(ref);
    }
  }
  return refs;
}

/** Those of `refs` still elided in `msgs` (and not in `skip`). */
export function stillElided(msgs: readonly Msg[], refs: readonly ElidedBlockRef[], skip?: ReadonlySet<string>): ElidedBlockRef[] {
  if (!refs.length) return [];
  const now = new Set(elidedRefs(msgs, skip).map(refKey));
  return refs.filter((ref) => now.has(refKey(ref)));
}

// ── The newest screen ───────────────────────────────────────────────
// After an open, the folded work of the newest screen is fetched in the
// background, so opening the newest fold or Show all work at the bottom shows
// it without a round trip (TUI: prefetchBottomScreen).

/** Rows a block shows once folded work is shown, at `cols` wide (TUI: shownRows). */
function shownRows(block: Block, cols: number): number {
  const wrapped = (text: string) => text.split("\n").reduce((rows, line) => rows + Math.max(1, Math.ceil(line.length / cols)), 0);
  switch (block.type) {
    case "text": return block.text.trim() ? wrapped(block.text) : 0;
    case "thinking": return block.text.trim() ? wrapped(block.text) : 0;
    // Long non-shell calls collapse to a few rows; counting one row errs low.
    case "tool_call": return block.toolName === "bash" || block.toolName === "Bash" || block.toolName === "exec_command" ? wrapped(block.summary) : 1;
    case "tool_result": return 0;
  }
}

/**
 * Elided blocks from the bottom up, newest first, until the blocks below them
 * fill a screen of `rows` × `cols` once folded work is shown.
 */
export function bottomScreenRefs(msgs: readonly Msg[], rows: number, cols: number, skip?: ReadonlySet<string>): ElidedBlockRef[] {
  const refs: ElidedBlockRef[] = [];
  let used = 0;
  for (let i = msgs.length - 1; i >= 0 && used < rows && refs.length < MAX_RANGES_PER_REQUEST; i--) {
    const m = msgs[i]!;
    if (m.kind !== "assistant") {
      used += m.kind === "instructions" ? 0 : 2;
      continue;
    }
    for (let b = m.blocks.length - 1; b >= 0 && used < rows; b--) {
      const block = m.blocks[b]!;
      const ref = elidedRef(block);
      if (ref && !skip?.has(refKey(ref))) {
        refs.push(ref);
        used += 1;
      } else {
        used += shownRows(block, cols);
      }
    }
  }
  return refs;
}
