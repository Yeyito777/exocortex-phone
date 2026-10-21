/**
 * Tool-call presentation, following tui/src/blockrenderer.ts (`tool_call`):
 * invocation-local styles (`presentation.toolStyle`, validated
 * `presentation.bashStyles`) come before the daemon registry and the global
 * external-tool styles; the call renders as TUI logical lines (bold label in
 * the tool colour, then its detail), bash segmented per executable.
 */
import type { ExternalToolStyle, ToolCallBlock, ToolDisplayInfo } from "../../../daemon/types";
import { exoCallDetail } from "../../../daemon/protocol/messages";
import { sanitizeUntrustedText } from "./sanitize";
import { renderToolCallLogicalLines, type ToolCallLogicalLine } from "./toolcalllogical";

export type { ToolCallLogicalLine };

/** TUI: a non-shell call longer than 12 rows shows 8 until expanded. */
export const COLLAPSE_TOOL_CALL_AFTER_ROWS = 12;
export const COLLAPSED_TOOL_CALL_ROWS = 8;
const SHELL_TOOL_NAMES = new Set(["bash", "Bash", "exec_command"]);

export interface ToolCallDisplay {
  lines: ToolCallLogicalLine[];
  /** Colour of the call's first labelled line (rail, disclosure tint); null = theme `tool`. */
  color: string | null;
  label: string;
  shell: boolean;
}

/** Validated invocation-local bash styles (blockrenderer.ts `callLocalBashStyles`). */
export function callLocalBashStyles(block: ToolCallBlock): ExternalToolStyle[] {
  const styles = block.presentation?.bashStyles;
  if (!Array.isArray(styles)) return [];
  return styles.slice(0, 16).filter((style): style is ExternalToolStyle => (
    !!style
    && typeof style === "object"
    && typeof style.cmd === "string"
    && style.cmd.length > 0
    && style.cmd.length <= 1_024
    && !/[\u0000-\u001f\u007f-\u009f]/.test(style.cmd)
    && typeof style.label === "string"
    && style.label.length > 0
    && style.label.length <= 64
    && !/[\u0000-\u001f\u007f-\u009f]/.test(style.label)
    && typeof style.color === "string"
    && /^#[0-9a-fA-F]{6}$/.test(style.color)
  ));
}

/**
 * An `exo` call shows its full text: a header, then a prompt or message that
 * does not fit it on the lines below (older summaries cut a message at 100
 * chars; the input holds all of it). blockrenderer.ts `toolCallSummary`.
 */
export function toolCallSummary(block: ToolCallBlock): string {
  const input = block.toolName === "exo" && !block.presentation?.detail ? block.input : undefined;
  if (input && ["subagent", "message", "status", "restart", "abort"].some((key) => input[key] !== undefined)) return exoCallDetail(input);
  return block.summary ?? "";
}

const cache = new WeakMap<ToolCallBlock, { registry: unknown; external: unknown; display: ToolCallDisplay }>();

export function toolCallDisplay(
  block: ToolCallBlock,
  registry: ReadonlyMap<string, ToolDisplayInfo>,
  external: readonly ExternalToolStyle[],
): ToolCallDisplay {
  const hit = cache.get(block);
  if (hit && hit.registry === registry && hit.external === external) return hit.display;
  const summary = sanitizeUntrustedText(toolCallSummary(block));
  const local = callLocalBashStyles(block);
  const all = [...registry.values()];
  const localRegistry = block.presentation?.toolStyle
    ? [block.presentation.toolStyle, ...all.filter((t) => t.name !== block.presentation!.toolStyle!.name)]
    : all;
  const lines = renderToolCallLogicalLines(
    block.toolName,
    summary,
    localRegistry,
    local.length ? [...local, ...external] : [...external],
    block.input,
  );
  const first = lines.find((l) => l.hasLabel) ?? lines[0];
  const display: ToolCallDisplay = {
    lines,
    color: first?.display.color ?? null,
    label: first?.display.label ?? block.toolName,
    shell: SHELL_TOOL_NAMES.has(block.toolName),
  };
  cache.set(block, { registry, external, display });
  return display;
}

/** Approximate wrapped rows of one logical line (hard newlines + wrapping at `cols`). */
function rowsOf(text: string, cols: number): number {
  return text.split("\n").reduce((n, line) => n + Math.max(1, Math.ceil(line.length / cols)), 0);
}

/**
 * The TUI collapse rule: shell calls always render in full; other calls over
 * 12 rows show their first 8 rows plus "… +N more lines" until expanded.
 */
export function collapseToolCall(display: ToolCallDisplay, cols: number): { visible: ToolCallLogicalLine[]; hiddenRows: number } {
  const c = Math.max(8, cols);
  const total = display.lines.reduce((n, l) => n + rowsOf(l.text, c), 0);
  if (display.shell || total <= COLLAPSE_TOOL_CALL_AFTER_ROWS) return { visible: display.lines, hiddenRows: 0 };
  const visible: ToolCallLogicalLine[] = [];
  let left = COLLAPSED_TOOL_CALL_ROWS;
  for (const line of display.lines) {
    if (left <= 0) break;
    const kept: string[] = [];
    for (const hard of line.text.split("\n")) {
      if (left <= 0) break;
      const rows = Math.max(1, Math.ceil(hard.length / c));
      kept.push(rows <= left ? hard : hard.slice(0, left * c));
      left -= Math.min(rows, left);
    }
    visible.push({ ...line, text: kept.join("\n") });
  }
  return { visible, hiddenRows: total - COLLAPSED_TOOL_CALL_ROWS };
}
