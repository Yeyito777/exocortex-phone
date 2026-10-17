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
import type { ComponentChildren, VNode } from "preact";
import type { Block, ImageAttachment, ImageRef, ThinkingBlock, ToolCallBlock, ToolResultBlock } from "../../daemon/types";
import type { App } from "../../state/app";
import type { TranscriptStore } from "../../state/transcripts";
import { useApp } from "../context";
import { IconChevronRight, IconCopy } from "../icons";
import { Markdown } from "./Markdown";
import { isExpanded, toggleExpanded } from "./expansion";
import { resolveToolStyle } from "./toolstyle";
import { openSheet } from "../overlay/overlay";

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

export function BlockView({ block, ctx }: { block: Block; ctx: BlockContext }) {
  const R = renderers.get(block.type);
  return R ? <R block={block} ctx={ctx} /> : null;
}

// ── text ────────────────────────────────────────────────────────────

registerBlockRenderer("text", ({ block, ctx }) => {
  const text = (block as { text: string }).text;
  if (!text.trim()) return null;
  if (text.startsWith("[Context:")) return <div class="blk-context selectable">{text}</div>;
  return <div class="blk-text selectable"><Markdown text={text} live={ctx.growing} /></div>;
});

// ── thinking ────────────────────────────────────────────────────────

registerBlockRenderer<ThinkingBlock>("thinking", ({ block, ctx }) => {
  const text = block.text.replace(/^\n+|\n+$/g, "");
  if (!text.trim() && !ctx.growing) return null;
  const open = isExpanded(ctx.convId, ctx.key, ctx.app.settings.value.value.expandThinking);
  const lastLine = ctx.growing && !open ? text.split("\n").filter(Boolean).pop() ?? "" : "";
  return (
    <div class={`blk-disclosure blk-thinking${open ? " open" : ""}`}>
      <button class="disc-head" onClick={() => { ctx.app.haptic("selection"); toggleExpanded(ctx.convId, ctx.key); }}>
        <span class="disc-chevron"><IconChevronRight /></span>
        <span class={`eyebrow disc-label${ctx.growing ? " shimmer" : ""}`}>Thinking</span>
        {lastLine && <span class="disc-preview">{lastLine}</span>}
      </button>
      {open && <div class="disc-body thinking-body selectable">{text}</div>}
    </div>
  );
});

// ── tools ───────────────────────────────────────────────────────────

const MAX_OUTPUT_CHARS = 6000;

registerBlockRenderer<ToolCallBlock>("tool_call", ({ block, ctx }) => {
  const daemon = ctx.app.daemon;
  const style = resolveToolStyle(block, daemon.tools.value, daemon.externalStyles.value);
  const result = ctx.results.get(block.toolCallId);
  const open = isExpanded(ctx.convId, ctx.key, ctx.app.settings.value.value.expandTools);
  const color = style.color ?? "var(--tool)";
  const running = ctx.live && !result;
  const toggle = () => {
    ctx.app.haptic("selection");
    toggleExpanded(ctx.convId, ctx.key);
    if (!open && result && !result.output) ctx.app.loadToolOutputs(ctx.convId, [block.toolCallId]);
  };
  return (
    <div class={`blk-tool${open ? " open" : ""}${result?.isError ? " error" : ""}`} style={{ "--tool-color": color }}>
      <button class="tool-head" onClick={toggle}>
        <span class="tool-label eyebrow">{style.label}</span>
        {result?.isError && <span class="tool-err eyebrow">ERR</span>}
        {running && <span class="spinner tool-spin" />}
        {style.detail && <span class="tool-detail">{style.detail}</span>}
      </button>
      {open && <ToolOutput ctx={ctx} toolCallId={block.toolCallId} result={result} input={block.input} />}
    </div>
  );
});

/** A result whose call is not in the same message (rare) renders on its own. */
registerBlockRenderer<ToolResultBlock>("tool_result", ({ block, ctx }) => {
  if (ctx.calls.has(block.toolCallId)) return null;
  const open = isExpanded(ctx.convId, ctx.key, false);
  return (
    <div class={`blk-tool${open ? " open" : ""}${block.isError ? " error" : ""}`} style={{ "--tool-color": "var(--tool)" }}>
      <button class="tool-head" onClick={() => toggleExpanded(ctx.convId, ctx.key)}>
        <span class="tool-label eyebrow">↳ {block.toolName}</span>
        {block.isError && <span class="tool-err eyebrow">ERR</span>}
      </button>
      {open && <ToolOutput ctx={ctx} toolCallId={block.toolCallId} result={block} />}
    </div>
  );
});

function ToolOutput({ ctx, toolCallId, result, input }: { ctx: BlockContext; toolCallId: string; result: ToolResultBlock | undefined; input?: Record<string, unknown> }) {
  const loaded = ctx.store.toolOutputs.value.get(toolCallId);
  const loading = ctx.store.toolOutputsLoading.value.has(toolCallId);
  const error = ctx.store.toolOutputErrors.value.get(toolCallId);
  const output = result?.output || loaded || "";
  const command = typeof input?.command === "string" ? input.command : null;
  let body: ComponentChildren;
  if (!result) body = <div class="tool-pending meta">{ctx.live ? "Running…" : "No result"}</div>;
  else if (output) {
    const clipped = output.length > MAX_OUTPUT_CHARS ? output.slice(0, MAX_OUTPUT_CHARS) : output;
    body = (
      <>
        <pre class={`tool-output selectable${result.isError ? " error" : ""}`}>{clipped}{output.length > MAX_OUTPUT_CHARS && <span class="muted">{`\n… ${output.length - MAX_OUTPUT_CHARS} more characters`}</span>}</pre>
        <div class="tool-actions">
          {output.length > MAX_OUTPUT_CHARS && <button class="tool-action" onClick={() => openFullText(result.toolName, output)}>Read full output</button>}
          <button class="tool-action" onClick={() => ctx.app.copy(output)}><IconCopy /> Copy</button>
        </div>
      </>
    );
  } else if (loading) body = <div class="tool-pending meta"><span class="spinner" /> Loading output…</div>;
  else if (error) body = <button class="tool-pending meta error-text" onClick={() => { ctx.app.loadToolOutputs(ctx.convId, [toolCallId]); }}>{error} Tap to retry.</button>;
  else body = <div class="tool-pending meta">(empty output)</div>;
  return (
    <div class="tool-body">
      {command && command.includes("\n") && <pre class="tool-input selectable">{command}</pre>}
      {body}
    </div>
  );
}

function openFullText(title: string, text: string): void {
  openSheet(() => <pre class="full-text selectable">{text}</pre>, { title });
}

// ── images ──────────────────────────────────────────────────────────

export function ImageStrip({ images, convId }: { images: (ImageRef | ImageAttachment)[]; convId: string }) {
  if (!images.length) return null;
  return (
    <div class="image-strip hscroll">
      {images.map((img, i) => <Thumb key={i} img={img} convId={convId} all={images} index={i} />)}
    </div>
  );
}

function Thumb({ img, convId, all, index }: { img: ImageRef | ImageAttachment; convId: string; all: (ImageRef | ImageAttachment)[]; index: number }) {
  const app = useApp();
  const box = 168;
  const w = img.width ?? box;
  const h = img.height ?? box;
  const scale = Math.min(1, box / Math.max(w, h));
  const style = { width: `${Math.round(w * scale)}px`, height: `${Math.round(h * scale)}px` };
  const src = imageSource(app, img, convId, box * 3);
  return (
    <button class="thumb" style={style} onClick={() => openViewer(all, index, convId)}>
      {src.url ? <img src={src.url} alt={"name" in img ? img.name ?? "" : ""} decoding="async" /> : <span class="thumb-status meta">{src.status}</span>}
    </button>
  );
}

function imageSource(app: App, img: ImageRef | ImageAttachment, convId: string, px: number): { url?: string; status: string } {
  if ("base64" in img && img.base64) return { url: `data:${img.mediaType};base64,${img.base64}`, status: "" };
  const id = "id" in img ? img.id : img.imageId;
  if (!id) return { status: "image" };
  const s = app.images.preview(id, convId, px, px).value;
  if (s.status === "ready") return { url: s.url, status: "" };
  return { status: s.status === "loading" ? "loading image…" : s.message };
}

function openViewer(images: (ImageRef | ImageAttachment)[], index: number, convId: string): void {
  openSheet(() => <Viewer images={images} index={index} convId={convId} />, { title: `Image ${index + 1}/${images.length}` });
}

function Viewer({ images, index, convId }: { images: (ImageRef | ImageAttachment)[]; index: number; convId: string }) {
  const app = useApp();
  const img = images[index]!;
  const src = imageSource(app, img, convId, 2048);
  const name = "name" in img && img.name ? img.name : img.mediaType;
  return (
    <div class="viewer">
      {src.url ? <img src={src.url} alt={name} /> : <div class="meta">{src.status}</div>}
      <div class="meta viewer-meta">{name}{img.width ? ` · ${img.width}×${img.height}` : ""} · {Math.round(img.sizeBytes / 1024)} KB</div>
    </div>
  );
}
