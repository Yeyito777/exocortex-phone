/**
 * Assistant response metadata (PAR-116–119), following tui/src/metadata.ts and
 * the segment aggregation of tui/src/conversation.ts:
 *
 *   MODEL | N.N tok/s | DURATION-OR-FINISH TIME [| N TOKENS]
 *
 * While the AI works the third part is the live duration timer. Once a message
 * is final it is replaced by the finish time (TUI `formatFinishTime`, 12-hour
 * clock): `endedAt` in the phone's local zone. Messages without `endedAt`
 * keep the duration, which also stays in the data (`MetadataParts.duration`).
 *
 * One footer closes each run of consecutive assistant messages; its values
 * aggregate the assistant messages back to the last real user message (or a
 * terminal stream notice). A gap of more than 2 h between segments restarts it.
 */
import type { MessageMetadata } from "../../daemon/types";
import { AGENT_MESSAGE_KIND, combineMessageMetadata } from "../../daemon/types";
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
  return m?.kind === "system" && m.metadata?.kind !== AGENT_MESSAGE_KIND && (m.text.startsWith("✗") || m.color === "error");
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

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

interface ClockParts { year: number; month: number; day: number; hour: number; minute: number }

const clockFormatters = new Map<string, Intl.DateTimeFormat>();

/** Wall-clock fields of an instant in `timeZone` (default: the phone's zone). */
function clockParts(ms: number, timeZone?: string): ClockParts {
  const key = timeZone ?? "";
  let formatter = clockFormatters.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric",
    });
    clockFormatters.set(key, formatter);
  }
  const parts: Record<string, number> = {};
  for (const part of formatter.formatToParts(ms)) if (part.type !== "literal") parts[part.type] = Number(part.value);
  return { year: parts.year!, month: parts.month!, day: parts.day!, hour: parts.hour! % 24, minute: parts.minute! };
}

/** Local calendar day of `ms`; changes exactly when the "today"/"yesterday" labels change. */
export function localDayKey(ms: number, timeZone?: string): string {
  const { year, month, day } = clockParts(ms, timeZone);
  return `${year}-${month}-${day}`;
}

/**
 * When the AI finished, in the viewer's zone on a 12-hour clock (TUI `formatFinishTime`):
 * `2:03pm` today, `yesterday 10:41pm`, `Oct 19 9:12am`, `Oct 19 2025 9:12am` in another year.
 * Null for a missing/invalid timestamp.
 */
export function formatFinishTime(endedAt: number | null | undefined, now: number, timeZone?: string): string | null {
  if (typeof endedAt !== "number" || !Number.isFinite(endedAt)) return null;
  const then = clockParts(endedAt, timeZone);
  const current = clockParts(now, timeZone);
  const time = `${then.hour % 12 || 12}:${String(then.minute).padStart(2, "0")}${then.hour < 12 ? "am" : "pm"}`;
  const dayDiff = Math.round((Date.UTC(current.year, current.month - 1, current.day)
    - Date.UTC(then.year, then.month - 1, then.day)) / 86_400_000);
  if (dayDiff === 0) return time;
  if (dayDiff === 1) return `yesterday ${time}`;
  const year = then.year === current.year ? "" : ` ${then.year}`;
  return `${MONTHS[then.month - 1]} ${then.day}${year} ${time}`;
}

/** A 12-hour clock with no day (`9:12pm`). */
export function formatClock(ms: number | null | undefined, timeZone?: string): string | null {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return null;
  const then = clockParts(ms, timeZone);
  return `${then.hour % 12 || 12}:${String(then.minute).padStart(2, "0")}${then.hour < 12 ? "am" : "pm"}`;
}

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const FULL_MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/**
 * The chat view's info-line clock with its day: `9:14am` today,
 * `Yesterday 3:03pm`, the weekday 2-6 days ago (`Tuesday 2:10pm`), else
 * `Dec 8 2:10pm`, `Dec 8 2025 2:10pm` in another year. Measured against `now`,
 * so it rolls over at midnight.
 */
export function chatClock(ms: number | null | undefined, now: number, timeZone?: string): string | null {
  const time = formatClock(ms, timeZone);
  if (time === null) return null;
  const then = clockParts(ms!, timeZone);
  const current = clockParts(now, timeZone);
  const dayDiff = Math.round((Date.UTC(current.year, current.month - 1, current.day)
    - Date.UTC(then.year, then.month - 1, then.day)) / 86_400_000);
  if (dayDiff === 0) return time;
  if (dayDiff === 1) return `Yesterday ${time}`;
  if (dayDiff > 1 && dayDiff < 7) return `${WEEKDAYS[new Date(Date.UTC(then.year, then.month - 1, then.day)).getUTCDay()]} ${time}`;
  return `${MONTHS[then.month - 1]} ${then.day}${then.year === current.year ? "" : ` ${then.year}`} ${time}`;
}

/** The chat view's day divider (Discord's): always the full date, `December 10, 2026`. */
export function chatDayLabel(ms: number, timeZone?: string): string {
  const then = clockParts(ms, timeZone);
  return `${FULL_MONTHS[then.month - 1]} ${then.day}, ${then.year}`;
}

export interface MetadataParts {
  model: string;
  rate: string;
  duration: string;
  tokens: string | null;
  /** Finish time as displayed ("2:03pm"); replaces `duration` on screen. Null while live or without `endedAt`. */
  finished: string | null;
}

export function metadataParts(meta: MessageMetadata, opts: { now: number; active?: boolean; showTokens?: boolean; showFinish?: boolean; timeZone?: string }): MetadataParts {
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
    finished: opts.active || opts.showFinish === false ? null : formatFinishTime(meta.endedAt, opts.now, opts.timeZone),
  };
}

/** The segment after the throughput: the live timer while working, the finish clock once final. */
export function metadataWhen(p: MetadataParts): string {
  return p.finished ?? p.duration;
}

export function metadataText(p: MetadataParts): string {
  return [p.model, `${p.rate} tok/s`, metadataWhen(p), ...(p.tokens !== null ? [`${p.tokens} tokens`] : [])].join(" | ");
}

/** "2:03pm" → "finished at 2:03 PM"; "yesterday 10:41pm" → "finished yesterday at 10:41 PM"; "Oct 19 9:12am" → "finished Oct 19 at 9:12 AM". */
function finishedLabel(finished: string): string {
  const split = finished.lastIndexOf(" ") + 1;
  const date = finished.slice(0, split).trim();
  const time = finished.slice(split).replace(/(am|pm)$/, (m) => ` ${m.toUpperCase()}`);
  return date ? `finished ${date} at ${time}` : `finished at ${time}`;
}

/** VoiceOver reads every value, comma-separated. */
export function metadataLabel(p: MetadataParts): string {
  // The visual drops the duration once the finish clock replaces it, so the label does too.
  return [`Model ${p.model}`, p.rate === "—" ? "throughput unknown" : `${p.rate} tokens per second`, p.finished !== null ? finishedLabel(p.finished) : `duration ${p.duration}`, ...(p.tokens !== null ? [`${p.tokens} tokens`] : [])].join(", ");
}

function formatTokenCount(tokens: number): string {
  if (Number.isInteger(tokens) && tokens > -1000 && tokens < 1000) return `${tokens}`;
  return tokens.toLocaleString("en-US");
}

// ── chat view (owner chat: TUI metadata.ts renderChatMetadata) ──────

/** A model's name in the chat view, as the messages view writes it: `Opus-5.5`, `GPT-6-Astra` (TUI chatModelName, 7a8923b3). */
export function chatModelName(model: string): string {
  return formatModelDisplayName(model || "") || "—";
}

/**
 * The chat view's one dim row under a message to the owner
 * (Exocortex docs/owner-chat.md): `Opus-5.5 | 6m 34s | 8:17am`. A reply's time
 * working is its turn's own (not the run's work timer) and the clock its
 * finish; a sent message reads `Opus-5.5 | 2m 5s | 8:29am | phone`, its time
 * working from its turn's start (`workStartedAt`, left out when unknown) to the
 * send. One whose push to his phone failed while he was away ends
 * `| phone failed` (F21, `sent.pushFailed`). No throughput or token counts; the
 * clock names its day unless it is today (chatClock).
 */
export function chatMetadataText(meta: MessageMetadata, opts: { now: number; active?: boolean; timeZone?: string; sent?: { route?: string; pushFailed?: boolean; workStartedAt: number | null }; to?: string }): string {
  // An agent's message to another conversation: `→ <its title>` leads the row (TUI renderChatMetadata `to`).
  const parts = [...(opts.to !== undefined ? [`→ ${opts.to}`] : []), chatModelName(meta.model)];
  if (opts.sent) {
    const sentAt = meta.startedAt;
    const from = opts.sent.workStartedAt;
    if (from != null && from <= sentAt) parts.push(formatDuration(sentAt - from));
    const time = chatClock(sentAt, opts.now, opts.timeZone);
    if (time) parts.push(time);
    if (opts.sent.route === "phone") parts.push("phone");
    else if (opts.sent.pushFailed) parts.push("phone failed");
    // The chat's sent row carries no ↗ (Exocortex ac93a9cb); the other views keep it.
    return parts.join(" | ");
  }
  const end = opts.active ? opts.now : meta.endedAt ?? opts.now;
  parts.push(formatDuration(Math.max(0, end - meta.startedAt)));
  const time = opts.active ? null : chatClock(meta.endedAt, opts.now, opts.timeZone);
  if (time) parts.push(time);
  return parts.join(" | ");
}

/** The row under a sent message outside the chat view: `↗ 3:41pm`, `· phone` when it was pushed there, `· phone failed` when that failed. */
export function sentMessageLine(meta: MessageMetadata | null | undefined, now: number, timeZone?: string): string {
  const time = formatFinishTime(meta?.startedAt, now, timeZone) ?? "";
  return `↗ ${time}${meta?.sent?.route === "phone" ? " · phone" : meta?.sent?.pushFailed ? " · phone failed" : ""}`;
}

/** The row under an agent's message to another conversation outside the chat view: `→ Paramount | 3:41pm` (TUI agentMessageLine). */
export function agentMessageLine(meta: MessageMetadata | null | undefined, to: string, now: number, timeZone?: string): string {
  const time = formatFinishTime(meta?.startedAt, now, timeZone);
  return `→ ${to}${time ? ` | ${time}` : ""}`;
}

/**
 * When a sent message's turn started working: the earliest start of the
 * agent's messages before it, back to the prompt that started the turn (or that
 * prompt's time when nothing of the agent's is in yet). Null when unknown.
 */
export function sentWorkStartedAt(msgs: readonly Msg[], index: number): number | null {
  let start: number | null = null;
  for (let at = index - 1; at >= 0; at--) {
    const m = msgs[at]!;
    if (m.kind === "user") return start ?? m.metadata?.startedAt ?? null;
    if (m.kind !== "assistant" || !m.metadata) continue;
    if (start === null || m.metadata.startedAt < start) start = m.metadata.startedAt;
  }
  return start;
}
