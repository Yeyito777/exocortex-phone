/**
 * Block renderers for assistant messages. Extension point: to render a new
 * block type (or override one), call
 *
 *   registerBlockRenderer("my_block", ({ block, ctx }) => <div>…</div>);
 *
 * Renderers get the block plus a BlockContext (app, conversation, stable
 * disclosure key, whether it is the live streaming tail, paired tool results).
 * Return null to hide a block.
 */
import { formatVideoDuration } from "../../daemon/protocol/video";
import { memo } from "preact/compat";
import { useComputed } from "@preact/signals";
import type { ComponentChildren, VNode } from "preact";
import type { Block, ImageAttachment, ImageRef, ThinkingBlock, ToolCallBlock, ToolResultBlock } from "../../daemon/types";
import type { App } from "../../state/app";
import type { TranscriptStore } from "../../state/transcripts";
import { useApp } from "../context";
import { IconChevronRight, IconCopy, IconOpen } from "../icons";
import { openReader } from "../reader";
import { trimNewlines, trimTrailingNewlines } from "./newlines";
import { Markdown } from "./Markdown";
import { isExpanded, toggleExpanded } from "./expansion";
import { collapseToolCall, toolCallDisplay, type ToolCallDisplay } from "./tools/display";
import { openImageViewer } from "../media/ImageViewer";

export interface BlockContext {
  app: App;
  store: TranscriptStore;
  convId: string;
  /** Stable disclosure key for this block. */
  key: string;
  /** The block belongs to the live (streaming) tail. */
  live: boolean;
  /** The last block of the live tail (currently growing). */
  growing: boolean;
  /** Results by toolCallId within the visual message group. */
  results: ReadonlyMap<string, ToolResultBlock>;
  /** Tool call ids present in the group (their results render inside the call). */
  calls: ReadonlySet<string>;
}

export type BlockRenderer<B extends Block = Block> = (props: { block: B; ctx: BlockContext }) => VNode | null;

const renderers = new Map<string, BlockRenderer<any>>();

export function registerBlockRenderer<B extends Block>(type: B["type"] | string, renderer: BlockRenderer<B>): void {
  renderers.set(type, renderer);
}

export const BlockView = memo(function BlockView({ block, ctx }: { block: Block; ctx: BlockContext }) {
  const R = renderers.get(block.type);
  return R ? <R block={block} ctx={ctx} /> : null;
}, ({ block, ctx }, next) => {
  // The tail recreates contexts, but a settled block only needs its own
  // content and pairing. A later result must still update the earlier call.
  const other = next.ctx;
  if (block !== next.block || ctx.live !== other.live || ctx.growing !== other.growing ||
      ctx.key !== other.key || ctx.store !== other.store || ctx.app !== other.app) return false;
  if (block.type === "tool_call") return ctx.results.get(block.toolCallId) === other.results.get(block.toolCallId);
  if (block.type === "tool_result") return ctx.calls.has(block.toolCallId) === other.calls.has(block.toolCallId);
  return block.type === "thinking" || block.type === "text";
});

// ── text ────────────────────────────────────────────────────────────

registerBlockRenderer("text", ({ block, ctx }) => {
  const text = (block as { text: string }).text;
  if (!text.trim()) return null;
  if (text.replace(/^\n+/, "").startsWith("[Context:")) return <div class="blk-context selectable">{text.replace(/^\n+/, "")}</div>;
  return <div class="blk-text selectable"><Markdown text={text} live={ctx.growing} /></div>;
});

// ── thinking ────────────────────────────────────────────────────────

registerBlockRenderer<ThinkingBlock>("thinking", ({ block, ctx }) => {
  // Claude ends each thinking block with "\n\n"; edge newlines are not content.
  const text = trimNewlines(block.text);
  if (!text.trim() && !ctx.growing) return null;
  const open = isExpanded(ctx.convId, ctx.key, ctx.app.settings.value.value.expandThinking);
  const lastLine = ctx.growing && !open ? text.slice(text.lastIndexOf("\n") + 1) : "";
  return (
    <div class={`blk-disclosure blk-thinking${open ? " open" : ""}`}>
      <div class="disc-row">
        <button class="disc-head" aria-expanded={open} onClick={() => { ctx.app.haptic("selection"); toggleExpanded(ctx.convId, ctx.key); }}>
          <span class="disc-chevron"><IconChevronRight /></span>
          <span class={`eyebrow disc-label${ctx.growing ? " shimmer" : ""}`}>Thinking</span>
          {lastLine && <span class="disc-preview">{lastLine}</span>}
        </button>
        {open && <button class="disc-open eyebrow" onClick={() => openReader({ title: "Thinking", text })}>Open</button>}
      </div>
      {open && <div class="disc-body thinking-body selectable"><Markdown text={text} live={ctx.growing} /></div>}
    </div>
  );
});

// ── tools ───────────────────────────────────────────────────────────

/** Verbatim preview size of an expanded tool output (bytes ≈ UTF-16 units here). */
export const TOOL_OUTPUT_PREVIEW = 6000;
/** Approximate characters per tool-call row on a phone (12 px monospace). */
const TOOL_COLS = 44;

function toolColor(d: ToolCallDisplay): string {
  return d.color ?? "var(--tool)";
}

/** Output of a tool result: inline (live/included) or lazily loaded via load_tool_outputs. */
export function useToolOutput(ctx: BlockContext, toolCallId: string, result: ToolResultBlock | undefined): { output: string | null; loading: boolean; error: string | null } {
  const included = useComputed(() => ctx.store.current.toolOutputsIncluded);
  const loaded = ctx.store.toolOutputs.value.get(toolCallId);
  const loading = ctx.store.toolOutputsLoading.value.has(toolCallId);
  const error = ctx.store.toolOutputErrors.value.get(toolCallId) ?? null;
  if (!result) return { output: null, loading: false, error: null };
  if (result.output) return { output: result.output, loading: false, error: null };
  if (loaded !== undefined) return { output: loaded, loading: false, error: null };
  // An empty string is a valid output once the daemon says outputs are included (or it came live).
  if (ctx.live || included.value) return { output: "", loading: false, error: null };
  return { output: null, loading, error };
}

/** Child conversation id from an `exo` subagent result (`{"conversation_id": …}`). */
function subagentChild(output: string | null): string | null {
  if (!output || !output.includes("conversation_id")) return null;
  try {
    const v = JSON.parse(output) as { conversation_id?: unknown };
    return typeof v.conversation_id === "string" ? v.conversation_id : null;
  } catch {
    return null;
  }
}

registerBlockRenderer<ToolCallBlock>("tool_call", ({ block, ctx }) => {
  const daemon = ctx.app.daemon;
  const display = toolCallDisplay(block, daemon.tools.value, daemon.externalStyles.value);
  const result = ctx.results.get(block.toolCallId);
  const out = useToolOutput(ctx, block.toolCallId, result);
  // A failed load forces the row open so its retry is visible.
  const open = !!result && (isExpanded(ctx.convId, ctx.key, ctx.app.settings.value.value.expandTools || ctx.app.ui.toolOutput.value) || !!out.error);
  const color = toolColor(display);
  const running = ctx.live && !result;
  const { visible, hiddenRows } = open ? { visible: display.lines, hiddenRows: 0 } : collapseToolCall(display, TOOL_COLS);
  const expandable = !!result && out.output !== "";
  const toggle = () => {
    if (!result) return;
    ctx.app.haptic("selection");
    toggleExpanded(ctx.convId, ctx.key);
    if (!open && out.output === null) ctx.app.loadToolOutputs(ctx.convId, [block.toolCallId]);
  };
  const child = block.toolName === "exo" ? subagentChild(out.output) : null;
  const childKnown = child ? ctx.app.sidebar.conversations.value.has(child) : false;
  return (
    <div
      class={`blk-tool${open ? " open" : ""}${result?.isError ? " error" : ""}${block.elided ? " elided" : ""}`}
      style={{ "--tool-color": color }}
      data-tool-id={result && out.output === null && !out.loading && !out.error ? block.toolCallId : undefined}
    >
      <button class="tool-head" onClick={toggle} aria-expanded={expandable ? open : undefined} disabled={!result && !running}>
        <span class="tool-lines">
          {visible.map((l, i) => {
            const c = l.display.color ?? "var(--tool)";
            const rest = l.hasLabel ? l.text.slice(l.display.label.length) : l.text;
            return (
              <span class="tool-line" key={i} style={{ color: c }}>
                {l.hasLabel && <b class="tool-label">{l.display.label}</b>}{rest || (l.hasLabel ? "" : " ")}
                {i === visible.length - 1 && result?.isError && <span class="tool-x" aria-label="failed"> ✗</span>}
              </span>
            );
          })}
          {hiddenRows > 0 && <span class="tool-line tool-more">… +{hiddenRows} more lines</span>}
        </span>
        <span class="tool-badges">
          {result?.isError && <span class="tool-err eyebrow">ERR</span>}
          {running && <span class="spinner tool-spin" aria-label="Running" />}
          {expandable && <span class="disc-chevron tool-chevron"><IconChevronRight /></span>}
        </span>
      </button>
      {child && childKnown && (
        <button class="tool-action tool-child" onClick={() => ctx.app.openConversation(child)}>Open subagent conversation</button>
      )}
      {open && <ToolOutput ctx={ctx} toolCallId={block.toolCallId} result={result} title={display.label} out={out} />}
    </div>
  );
});

/** A result whose call is not in the same message (rare) renders on its own. */
registerBlockRenderer<ToolResultBlock>("tool_result", ({ block, ctx }) => {
  if (ctx.calls.has(block.toolCallId)) return null;
  const out = useToolOutput(ctx, block.toolCallId, block);
  const open = isExpanded(ctx.convId, ctx.key, false) || !!out.error;
  const toggle = () => {
    ctx.app.haptic("selection");
    toggleExpanded(ctx.convId, ctx.key);
    if (!open && out.output === null) ctx.app.loadToolOutputs(ctx.convId, [block.toolCallId]);
  };
  return (
    <div class={`blk-tool${open ? " open" : ""}${block.isError ? " error" : ""}`} style={{ "--tool-color": "var(--tool)" }}
      data-tool-id={out.output === null && !out.loading && !out.error ? block.toolCallId : undefined}>
      <button class="tool-head" onClick={toggle} aria-expanded={open}>
        <span class="tool-lines"><span class="tool-line muted">{block.isError ? "✗" : "↳"} {block.toolName}</span></span>
        <span class="tool-badges">{block.isError && <span class="tool-err eyebrow">ERR</span>}<span class="disc-chevron tool-chevron"><IconChevronRight /></span></span>
      </button>
      {open && <ToolOutput ctx={ctx} toolCallId={block.toolCallId} result={block} title={block.toolName} out={out} />}
    </div>
  );
});

function ToolOutput({ ctx, toolCallId, result, title, out }: { ctx: BlockContext; toolCallId: string; result: ToolResultBlock | undefined; title: string; out: ReturnType<typeof useToolOutput> }) {
  let body: ComponentChildren;
  if (!result) body = <div class="tool-pending meta">{ctx.live ? "Running…" : "No result"}</div>;
  else if (out.output !== null) {
    const output = trimTrailingNewlines(out.output);
    if (!output) body = <div class="tool-pending meta">No output.</div>;
    else {
      const clipped = output.length > TOOL_OUTPUT_PREVIEW;
      body = (
        <>
          <div class="tool-actions">
            <button class="tool-action" onClick={() => openReader({ title, text: output })}><IconOpen /> Read full output</button>
            <button class="tool-action" onClick={() => ctx.app.copy(output)}><IconCopy /> Copy</button>
          </div>
          <pre class={`tool-output selectable${result.isError ? " error" : ""}`}>
            {clipped ? output.slice(0, TOOL_OUTPUT_PREVIEW) : output}
            {clipped && <span class="muted">{"\n… preview; open full output above"}</span>}
          </pre>
        </>
      );
    }
  } else if (out.error) {
    body = (
      <div class="tool-pending">
        <span class="meta error-text">{out.error}</span>
        <button class="btn secondary" onClick={() => ctx.app.loadToolOutputs(ctx.convId, [toolCallId])}>Retry result</button>
      </div>
    );
  } else body = <div class="tool-pending meta"><span class="spinner" /> Loading output…</div>;
  return <div class="tool-body">{body}</div>;
}

// ── images ──────────────────────────────────────────────────────────

/** User attachment thumbnails: 84×84 aspect-fill (PAR-113); model images keep their aspect. */
export function ImageStrip({ images, convId, square }: { images: (ImageRef | ImageAttachment)[]; convId: string; square?: boolean }) {
  if (!images.length) return null;
  // No bytes and no preview id (PAR-255): a plain count instead of empty tiles.
  if (images.every((img) => !("base64" in img && img.base64) && !("id" in img ? img.id : img.imageId))) {
    return <div class="image-missing meta">{images.length} image attachment{images.length === 1 ? "" : "s"}</div>;
  }
  return (
    <div class={`image-strip hscroll${square ? " square" : ""}`}>
      {images.map((img, i) => <Thumb key={i} img={img} convId={convId} all={images} index={i} square={!!square} />)}
    </div>
  );
}

function Thumb({ img, convId, all, index, square }: { img: ImageRef | ImageAttachment; convId: string; all: (ImageRef | ImageAttachment)[]; index: number; square: boolean }) {
  const app = useApp();
  const box = square ? 84 : 168;
  const w = img.width ?? box;
  const h = img.height ?? box;
  const scale = Math.min(1, box / Math.max(w, h));
  const style = square ? { width: `${box}px`, height: `${box}px` } : { width: `${Math.round(w * scale)}px`, height: `${Math.round(h * scale)}px` };
  // Decode small: ~200 px for thumbnails (PAR-347).
  const src = imageSource(app, img, convId, Math.min(256, box * 3));
  const name = "name" in img && img.name ? img.name : `Image ${index + 1}`;
  const video = "video" in img ? img.video : undefined;
  const length = video?.durationMs !== undefined ? formatVideoDuration(video.durationMs) : null;
  return (
    <button class="thumb" style={style} onClick={() => openViewer(all, index, convId)} aria-label={video ? `${name}, play video${length ? `, ${length}` : ""}` : `${name}, open image`}>
      {src.url ? <img src={src.url} alt="" decoding="async" /> : <span class="thumb-status meta">{src.status}</span>}
      {length && <span class="thumb-duration">{length}</span>}
    </button>
  );
}

export function imageSource(app: App, img: ImageRef | ImageAttachment, convId: string, px: number): { url?: string; status: string } {
  if ("base64" in img && img.base64) return { url: `data:${img.mediaType};base64,${img.base64}`, status: "" };
  const id = "id" in img ? img.id : img.imageId;
  if (!id) return { status: "image" };
  const s = app.images.preview(id, convId, px, px).value;
  if (s.status === "ready") return { url: s.url, status: "" };
  return { status: s.status === "loading" ? "loading…" : s.message };
}

function openViewer(images: (ImageRef | ImageAttachment)[], index: number, convId: string): void {
  openImageViewer({ images, index, convId });
}
