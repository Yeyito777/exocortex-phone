/**
 * Assistant response metadata (PAR-116–119), following tui/src/metadata.ts and
 * the segment aggregation of tui/src/conversation.ts:
 *
 *   MODEL | N.N tok/s | DURATION [| N TOKENS]
 *
 * One footer closes each run of consecutive assistant messages; its values
 * aggregate the assistant messages back to the last real user message (or a
 * terminal stream notice). A gap of more than 2 h between segments restarts it.
 */
import type { MessageMetadata } from "../../daemon/types";
import { combineMessageMetadata } from "../../daemon/types";
import { generationTokensPerSecond } from "../../daemon/protocol/generation-throughput";
import { formatModelDisplayName } from "../../daemon/protocol/model-display";
import type { Msg } from "../../state/transcript/model";
import { formatDuration } from "../format";

const MAX_SUMMARY_METADATA_SPAN_MS = 48 * 60 * 60 * 1000;
const MAX_ASSISTANT_SEGMENT_IDLE_GAP_MS = 2 * 60 * 60 * 1000;

function hasSummaryText(m: Msg): boolean {
  return m.kind === "assistant" && m.blocks.some((b) => b.type === "text" && b.text.startsWith("[Summary"));
}

/** Overbroad persisted summary spans (older compaction) never count as work time. */
function forAggregation(m: Msg): MessageMetadata | null {
  if (m.kind !== "assistant" || !m.metadata) return null;
  const span = m.metadata.endedAt == null ? 0 : m.metadata.endedAt - m.metadata.startedAt;
  if (m.metadata.workTimerStartedAt === undefined && span > MAX_SUMMARY_METADATA_SPAN_MS && hasSummaryText(m)) return null;
  return m.metadata;
}

export function combineSegmentMetadata(current: MessageMetadata | null, next: MessageMetadata | null | undefined): MessageMetadata | null {
  if (!current || !next) return combineMessageMetadata(current, next);
  const currentEnd = current.endedAt ?? current.startedAt;
  const nextEnd = next.endedAt ?? next.startedAt;
  const gap = next.startedAt > currentEnd ? next.startedAt - currentEnd : current.startedAt > nextEnd ? current.startedAt - nextEnd : 0;
  if (gap > MAX_ASSISTANT_SEGMENT_IDLE_GAP_MS) return { ...next };
  return combineMessageMetadata(current, next);
}

export function isTerminalNotice(m: Msg | undefined): boolean {
  return m?.kind === "system" && (m.text.startsWith("✗") || m.color === "error");
}

function isBoundary(m: Msg): boolean {
  return (m.kind === "user" && m.metadata?.system !== true) || isTerminalNotice(m);
}

/** Metadata of the segment ending at `end` (inclusive), optionally followed by the live tail. */
export function segmentMetadata(msgs: readonly Msg[], end: number, pending?: MessageMetadata | null): MessageMetadata | null {
  let start = end + 1;
  while (start > 0 && !isBoundary(msgs[start - 1]!)) start--;
  let meta: MessageMetadata | null = null;
  for (let i = start; i <= end; i++) {
    const m = msgs[i]!;
    if (m.kind === "assistant") meta = combineSegmentMetadata(meta, forAggregation(m));
  }
  if (pending !== undefined) meta = combineSegmentMetadata(meta, pending);
  return meta;
}

/**
 * Footer metadata per message index (TUI: only the last of consecutive
 * assistant messages carries one; `pendingFollows` = a live tail continues it).
 */
export function footerMetadata(msgs: readonly Msg[], pendingFollows: boolean): Map<number, MessageMetadata> {
  const out = new Map<number, MessageMetadata>();
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i]!;
    if (m.kind !== "assistant") continue;
    const next = msgs[i + 1];
    const continues = next ? next.kind === "assistant" : pendingFollows;
    if (continues) continue;
    const meta = segmentMetadata(msgs, i);
    if (meta) out.set(i, meta);
  }
  return out;
}

export interface MetadataParts {
  model: string;
  rate: string;
  duration: string;
  tokens: string | null;
}

export function metadataParts(meta: MessageMetadata, opts: { now: number; active?: boolean; showTokens?: boolean }): MetadataParts {
  const end = opts.active ? opts.now : meta.endedAt ?? opts.now;
  const tp = meta.generationThroughput;
  const measured = generationTokensPerSecond(tp?.model === meta.model ? tp : undefined);
  // An optimistic/new message shows 0, never a previous message's rate.
  const rate = measured ?? (meta.endedAt === null ? 0 : null);
  return {
    model: formatModelDisplayName(meta.model || "") || "—",
    rate: rate === null ? "—" : rate.toFixed(1),
    duration: formatDuration(end - (meta.workTimerStartedAt ?? meta.startedAt)),
    tokens: opts.showTokens ? formatTokenCount(meta.tokens) : null,
  };
}

export function metadataText(p: MetadataParts): string {
  return [p.model, `${p.rate} tok/s`, p.duration, ...(p.tokens !== null ? [`${p.tokens} tokens`] : [])].join(" | ");
}

/** VoiceOver reads every value, comma-separated. */
export function metadataLabel(p: MetadataParts): string {
  return [`Model ${p.model}`, p.rate === "—" ? "throughput unknown" : `${p.rate} tokens per second`, `duration ${p.duration}`, ...(p.tokens !== null ? [`${p.tokens} tokens`] : [])].join(", ");
}

function formatTokenCount(tokens: number): string {
  if (Number.isInteger(tokens) && tokens > -1000 && tokens < 1000) return `${tokens}`;
  return tokens.toLocaleString("en-US");
}
