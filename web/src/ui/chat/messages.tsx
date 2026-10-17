/** Message rows: user bubble, assistant blocks + metadata line, system notices, queued shadows. */
import { memo } from "preact/compat";
import { useEffect, useState } from "preact/hooks";
import type { Block, MessageMetadata, QueuedMessageInfo, ToolResultBlock, ImageRef } from "../../daemon/types";
import { LEGACY_CALL_STATUS_KIND, MODEL_ONLY_NOTICE_KINDS, CONTEXT_COMPACTION_FINISHED_KIND } from "../../daemon/types";
import type { AssistantMsg, InstructionsMsg, Msg, PendingAI, SystemMsg, UserMsg } from "../../state/transcript/model";
import type { TranscriptStore } from "../../state/transcripts";
import { noticeColor } from "../../theme/themes";
import { useApp } from "../context";
import { formatDuration, tokensPerSecond } from "../format";
import { openActionSheet } from "../overlay/overlay";
import { BlockView, ImageStrip, type BlockContext } from "./blocks";
import { isExpanded, toggleExpanded } from "./expansion";
import { IconChevronRight, IconCopy } from "../icons";

export interface RowFlags {
  /** Show the metadata line (last assistant fragment of a visual group). */
  meta: MessageMetadata | null;
}

export const MessageRow = memo(function MessageRow({ msg, store, meta }: { msg: Msg; store: TranscriptStore; meta: MessageMetadata | null }) {
  switch (msg.kind) {
    case "user":
      return msg.metadata?.system ? <SystemRow msg={{ kind: "system", key: msg.key, text: msg.text }} /> : <UserRow msg={msg} store={store} />;
    case "assistant":
      return <AssistantRow msg={msg} store={store} meta={meta} />;
    case "system":
      return <SystemRow msg={msg} />;
    case "instructions":
      return <InstructionsRow msg={msg} store={store} />;
  }
});

/** Pull <exocortex_file …> attachments out of user text. */
function splitUserText(text: string): { text: string; files: { name: string; size: number }[] } {
  const files: { name: string; size: number }[] = [];
  const stripped = text.replace(/<exocortex_file name_base64="([^"]*)" size_bytes="(\d+)"[^>]*>[\s\S]*?<\/exocortex_file>/g, (_m, b64: string, size: string) => {
    let name = "file";
    try { name = decodeURIComponent(escape(atob(b64))); } catch { /* keep default */ }
    files.push({ name, size: Number(size) });
    return "";
  });
  return { text: stripped.trim(), files };
}

function UserRow({ msg, store }: { msg: UserMsg; store: TranscriptStore }) {
  const app = useApp();
  const { text, files } = splitUserText(msg.text);
  const automated = !!msg.automation;
  const onLong = (e: Event) => {
    e.preventDefault();
    app.haptic("medium");
    openActionSheet({ actions: [{ label: "Copy message", icon: <IconCopy />, run: () => app.copy(msg.text) }] });
  };
  return (
    <div class={`row-user${msg.optimistic ? " optimistic" : ""}${automated ? " automated" : ""}`} data-key={msg.key}>
      {automated && <div class="automation-label meta">⚙ {msg.automation!.kind.replace(/_/g, " ")}</div>}
      <div class="bubble selectable" onContextMenu={onLong}>
        {text && <div class="bubble-text">{text}</div>}
        {files.length > 0 && <div class="bubble-files meta">{files.map((f) => <span>📎 {f.name}</span>)}</div>}
      </div>
      {msg.images?.length ? <ImageStrip images={msg.images} convId={store.convId} /> : null}
    </div>
  );
}

function SystemRow({ msg }: { msg: SystemMsg }) {
  const kind = msg.metadata?.kind;
  if (kind && MODEL_ONLY_NOTICE_KINDS.includes(kind)) return <div data-key={msg.key} class="row-hidden" />;
  if (kind === CONTEXT_COMPACTION_FINISHED_KIND) {
    return <div class="row-divider eyebrow" data-key={msg.key}><span>Compaction finished</span></div>;
  }
  const muted = kind === LEGACY_CALL_STATUS_KIND;
  const color = noticeColor(msg.color);
  return (
    <div class={`row-system selectable${muted ? " muted" : ""}`} data-key={msg.key} style={color ? { color } : undefined}>
      {msg.text}
    </div>
  );
}

function InstructionsRow({ msg, store }: { msg: InstructionsMsg; store: TranscriptStore }) {
  const app = useApp();
  const open = isExpanded(store.convId, msg.key, false);
  return (
    <div class={`blk-disclosure row-instructions${open ? " open" : ""}`} data-key={msg.key}>
      <button class="disc-head" onClick={() => { app.haptic("selection"); toggleExpanded(store.convId, msg.key); }}>
        <span class="disc-chevron"><IconChevronRight /></span>
        <span class="eyebrow disc-label">Instructions</span>
        {!open && <span class="disc-preview">{msg.text.split("\n")[0]}</span>}
      </button>
      {open && <div class="disc-body selectable">{msg.text}</div>}
    </div>
  );
}

function collectResults(blocks: readonly Block[]): { results: Map<string, ToolResultBlock>; calls: Set<string>; images: ImageRef[] } {
  const results = new Map<string, ToolResultBlock>();
  const calls = new Set<string>();
  const images: ImageRef[] = [];
  for (const b of blocks) {
    if (b.type === "tool_result") {
      results.set(b.toolCallId, b);
      if (b.images?.length) images.push(...b.images);
    } else if (b.type === "tool_call") calls.add(b.toolCallId);
  }
  return { results, calls, images };
}

/** Merge consecutive thinking fragments for display. */
function displayBlocks(blocks: readonly Block[]): Block[] {
  const out: Block[] = [];
  for (const b of blocks) {
    const last = out[out.length - 1];
    if (b.type === "thinking" && last?.type === "thinking") out[out.length - 1] = { type: "thinking", text: `${last.text}\n\n${b.text}` };
    else out.push(b);
  }
  return out;
}

function AssistantRow({ msg, store, meta }: { msg: AssistantMsg; store: TranscriptStore; meta: MessageMetadata | null }) {
  const app = useApp();
  const { results, calls, images } = collectResults(msg.blocks);
  const blocks = displayBlocks(msg.blocks);
  const base = msg.blockStart ?? 0;
  return (
    <div class="row-assistant" data-key={msg.key}>
      {blocks.map((block, i) => {
        const ctx: BlockContext = { app, store, convId: store.convId, key: `${msg.key}/${base + i}`, live: false, growing: false, results, calls };
        return <BlockView key={i} block={block} ctx={ctx} />;
      })}
      {images.length > 0 && <ImageStrip images={images} convId={store.convId} />}
      {meta && <MetaLine meta={meta} live={false} />}
    </div>
  );
}

/** The live assistant tail. Rendered from a rAF-throttled snapshot (see Transcript). */
export function PendingRow({ pending, store, groupMeta }: { pending: PendingAI; store: TranscriptStore; groupMeta: MessageMetadata }) {
  const app = useApp();
  const { results, calls, images } = collectResults(pending.blocks);
  const blocks = displayBlocks(pending.blocks);
  const s = store.state.value!;
  const visible = blocks.some((b) => b.type !== "text" && b.type !== "thinking" || b.text.trim());
  return (
    <div class="row-assistant live" data-key={pending.key}>
      {blocks.map((block, i) => {
        const ctx: BlockContext = { app, store, convId: store.convId, key: `${pending.key}/${i}`, live: true, growing: i === blocks.length - 1, results, calls };
        return <BlockView key={i} block={block} ctx={ctx} />;
      })}
      {images.length > 0 && <ImageStrip images={images} convId={store.convId} />}
      {!visible && !s.retry && !s.compactionStartedAt && !s.connectionWait && <div class="working shimmer eyebrow">Working</div>}
      <LiveStatus store={store} />
      <MetaLine meta={groupMeta} live={true} />
    </div>
  );
}

function LiveStatus({ store }: { store: TranscriptStore }) {
  const s = store.state.value!;
  const now = useNow(1000);
  if (s.retry) {
    const wait = Math.max(0, Math.ceil((s.retry.resetAt ?? s.retry.at) - now) / 1000);
    return <div class="live-status warning">⟳ {s.retry.message} — retrying {s.retry.resetAt ? `at ${new Date(s.retry.resetAt).toLocaleTimeString()}` : `in ${Math.ceil(wait)}s`} ({s.retry.attempt}/{s.retry.maxAttempts})</div>;
  }
  if (s.compactionStartedAt) return <div class="live-status shimmer">Compacting context… {formatDuration(now - s.compactionStartedAt)}</div>;
  if (s.connectionWait) return <div class="live-status warning">{s.connectionWait.label ?? "Waiting for connection…"} {formatDuration(now - s.connectionWait.startedAt)}</div>;
  return null;
}

export function useNow(intervalMs: number, active = true): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(t);
  }, [intervalMs, active]);
  return now;
}

export function MetaLine({ meta, live }: { meta: MessageMetadata; live: boolean }) {
  const app = useApp();
  const now = useNow(1000, live);
  const summaryModel = meta.model;
  const model = app.daemon.modelLabel(undefined, summaryModel);
  const tp = meta.generationThroughput && meta.generationThroughput.model === meta.model ? tokensPerSecond(meta.generationThroughput.rates) : null;
  const rate = tp === null ? (meta.endedAt === null ? "0.0" : "—") : tp.toFixed(1);
  const start = meta.workTimerStartedAt ?? meta.startedAt;
  const duration = formatDuration((meta.endedAt ?? now) - start);
  const parts = [model, `${rate} tok/s`, duration];
  if (meta.tokens) parts.push(`${meta.tokens.toLocaleString("en-US")} tokens`);
  const text = parts.join(" | ");
  return <div class={`meta-line${live ? " live" : ""}`} aria-label={text}>{text}</div>;
}

export function QueuedRow({ q }: { q: QueuedMessageInfo }) {
  const app = useApp();
  const label = q.source === "global-idle"
    ? q.waitTarget?.type === "delay" ? `queued: ${q.waitTarget.label}` : "queued: waiting for idle"
    : q.timing === "next-turn" ? "queued: next turn" : "queued: message end";
  const onTap = () => openActionSheet({
    title: "Queued message",
    actions: [
      { label: "Copy text", icon: <IconCopy />, run: () => app.copy(q.text) },
      { label: "Remove from queue", destructive: true, run: () => app.unqueue(q.id) },
    ],
  });
  return (
    <div class="row-user queued" data-key={`q:${q.id}`} onClick={onTap}>
      <div class="bubble">
        <div class="bubble-text">{q.text}</div>
      </div>
      <div class="queued-label meta">{label}</div>
    </div>
  );
}

/** Combine metadata over a run of assistant fragments (TUI conversation.ts semantics). */
export function combineMeta(list: (MessageMetadata | null | undefined)[]): MessageMetadata | null {
  let out: MessageMetadata | null = null;
  const seenStarts = new Set<number>();
  for (const m of list) {
    if (!m) continue;
    if (!out) {
      out = { ...m };
      seenStarts.add(m.startedAt);
      continue;
    }
    const sameTurn = seenStarts.has(m.startedAt);
    seenStarts.add(m.startedAt);
    out = {
      ...m,
      startedAt: Math.min(out.startedAt, m.startedAt),
      endedAt: out.endedAt == null || m.endedAt == null ? null : Math.max(out.endedAt, m.endedAt),
      tokens: sameTurn ? Math.max(out.tokens, m.tokens) : out.tokens + m.tokens,
      ...(out.workTimerStartedAt !== undefined || m.workTimerStartedAt !== undefined ? { workTimerStartedAt: Math.min(out.workTimerStartedAt ?? out.startedAt, m.workTimerStartedAt ?? m.startedAt) } : {}),
    };
  }
  return out;
}
