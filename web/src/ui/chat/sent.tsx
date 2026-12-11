/**
 * Owner chat rows (Exocortex docs/owner-chat.md): a message the agent sent
 * the owner (send_user_message), the chat view's metadata row and working
 * row, and a chat send the daemon refused.
 */
import type { Block, ConversationSummary, MessageMetadata, MessageQuote } from "../../daemon/types";
import { chronoCallLine, formatChronoProgress, inlineLongSleepStartedAt, isTurnChronoSleep } from "../../daemon/protocol/chrono";
import type { FailedSend } from "../../state/app";
import type { Msg, SystemMsg } from "../../state/transcript/model";
import type { TranscriptStore } from "../../state/transcripts";
import { plainExcerpt } from "../../state/chat-reply";
import { useApp } from "../context";
import { formatDuration } from "../format";
import { useLocalDay, useSecondTick } from "../time";
import { ImageStrip } from "./blocks";
import { Markdown } from "./Markdown";
import { openMessageActions } from "./message-actions";
import { groupClass, type RowGroup } from "./groups";
import { chatClock, chatMetadataText, sentMessageLine, sentWorkStartedAt } from "./metadata";
import { ownerWaitingSince } from "./fold";

/**
 * A message the agent sent the owner: its text as the agent's, the files sent
 * with it, and one dim row. In the chat view `Opus-5.5 | 2m 5s | 8:29am |
 * phone` (no ↗, Exocortex ac93a9cb), elsewhere `↗ 3:41pm · phone`. Every view shows it.
 */
export function SentRow({ msg, store, chat, group = null }: { msg: SystemMsg; store: TranscriptStore; chat: boolean; group?: RowGroup }) {
  const app = useApp();
  useLocalDay();
  const images = msg.metadata?.sent?.images ?? [];
  const agentName = useAgentName(store.convId);
  const ctx = { app, store, convId: store.convId };
  const meta = msg.metadata;
  const line = chat && meta
    ? chatMetadataText(meta, { now: Date.now(), sent: { route: meta.sent?.route, pushFailed: meta.sent?.pushFailed, workStartedAt: workStart(store, msg) } })
    : sentMessageLine(meta, Date.now());
  return (
    <div class={`row-assistant row-sent${groupClass(group)}`} data-key={msg.key}>
      {meta?.sent?.replyTo && <QuoteRow quote={meta.sent.replyTo} agent={agentName} />}
      <div class="blk-text selectable"><Markdown text={msg.text} /></div>
      {images.length > 0 && <ImageStrip images={images} convId={store.convId} />}
      {/* In a message group only the last keeps its info line. */}
      {!(chat && (group === "first" || group === "mid")) && <button class="meta-line sent-line" aria-label={`Sent to you${meta?.sent?.route === "phone" ? ", also to your phone" : meta?.sent?.pushFailed ? ", the push to your phone failed" : ""}. ${line.replace(/^↗ /, "")}`} aria-description="Double tap for message actions" onClick={() => openMessageActions(msg, ctx)}>
        <span class="meta-rest">{line}</span>
      </button>}
    </div>
  );
}

export { plainExcerpt };

/**
 * The quote row above a reply (the agent's reply_to, or his own reply):
 * `▎ <excerpt…>`, no author name (chats are one-to-one; TUI c7ad8ab1), the bar
 * in the quoted author's colour (his accent, the agent's muted), always one
 * row. VoiceOver still names whose it is. Above his bubble it ends at the
 * bubble's right edge (`mine`).
 */
export function QuoteRow({ quote, agent, mine = false }: { quote: MessageQuote; agent: string; mine?: boolean }) {
  const owner = quote.author === "owner";
  const author = owner ? "you" : agent;
  const excerpt = plainExcerpt(quote.excerpt ?? "") || "(earlier message)";
  return (
    <div class={`sent-quote meta${owner ? " owner" : ""}${mine ? " mine" : ""}`} aria-label={`In reply to ${owner ? "your message" : author}: ${excerpt}`}>
      <span class="sent-quote-bar">▎</span>
      <span class="sent-quote-excerpt">{excerpt}</span>
    </div>
  );
}

/** The agent's name in a quote: its conversation's title (first line). */
export function useAgentName(convId: string): string {
  const app = useApp();
  return app.sidebar.conversations.value.get(convId)?.title?.split("\n")[0] || "agent";
}

/** When the sent message's turn started: from the loaded history, or the running turn's start. */
function workStart(store: TranscriptStore, msg: Msg): number | null {
  const s = store.current;
  const all = s.tail.length ? [...s.messages, ...s.tail] : s.messages;
  const at = all.indexOf(msg);
  if (at < 0) return null;
  // From its turn's start, or his message when that came later (he joined the turn; TUI ee0e0af3).
  const start = sentWorkStartedAt(all, at) ?? s.pending?.metadata.startedAt ?? null;
  const since = ownerWaitingSince(all, at);
  return start === null ? since : since === null ? start : Math.max(start, since);
}

/** The chat view's row under a reply to the owner: `Opus-5.5 | 6m 34s | 8:17am`. */
export function ChatMetaLine({ meta, onTap }: { meta: MessageMetadata; onTap?: () => void }) {
  useLocalDay(); // "today"/"yesterday" in the finish time roll over at local midnight
  const text = chatMetadataText(meta, { now: Date.now() });
  return (
    <button class="meta-line chat-meta" aria-label={text.replace(/ \| /g, ", ")} aria-description="Double tap for message actions" onClick={onTap}>
      <span class="meta-rest">{text}</span>
    </button>
  );
}

/**
 * The chat view's live row for a reply on its way: `⠋ Working · 16s` (this
 * turn's time), nothing else; `Working · retrying · 16s` while the provider
 * call is being retried (F14).
 */
export function ChatWorkingRow({ startedAt, retrying = false }: { startedAt: number; retrying?: boolean }) {
  const now = useSecondTick(true);
  const time = formatDuration(Math.max(0, now - startedAt));
  return (
    <div class="turn-fold working-row chat-working" role="status" aria-label={`Working${retrying ? ", retrying" : ""}, ${time}`}>
      <span class="spinner mini" />
      <span class="eyebrow shimmer">Working</span>
      <span class="eyebrow turn-fold-label">{retrying ? `· retrying · ${time}` : `· ${time}`}</span>
    </div>
  );
}

/** The chat view's day divider (Discord's): a thin dim rule with the full date centred in it. */
export function ChatDayRow({ rowKey, label }: { rowKey: string; label: string }) {
  return (
    <div data-key={rowKey} class="chat-day" role="separator" aria-label={label}>
      <span class="chat-day-label">{label}</span>
    </div>
  );
}

/**
 * An error or stop ending a turn, in the chat view (F14): a centred dim system
 * row with its clock, `✗ DeepSeek API error (500): … | 6:52am`, red only on
 * the ✗. A stop he asked for (`✗ Interrupted`) is all dim: `Interrupted | 6:52am`.
 */
export function ChatNoticeRow({ msg, at }: { msg: SystemMsg; at: number | null }) {
  useLocalDay();
  const body = msg.text.replace(/^✗\s*/, "");
  const interrupted = body === "Interrupted";
  const clock = chatClock(at, Date.now());
  const text = `${body}${clock ? ` | ${clock}` : ""}`;
  return (
    <div class={`chat-notice${interrupted ? " interrupted" : ""}`} data-key={msg.key} role="note" aria-label={interrupted ? `Interrupted${clock ? `, ${clock}` : ""}` : `Couldn't reply: ${text.replace(/ \| /g, ", ")}`}>
      {!interrupted && <span class="chat-notice-mark">✗ </span>}
      <span class="selectable">{text}</span>
    </div>
  );
}

/**
 * A chat send the daemon refused: his bubble stays where he sent it, marked
 * (TUI `✗ not delivered: <reason>`, F8). `sending`: held while the link is
 * down, a dim `sending…` under it until it goes (F9); to a model not signed
 * in, `waiting for sign-in` (F19).
 */
export function FailedSendRow({ failed, sending = false }: { failed: FailedSend; sending?: boolean }) {
  const agent = useAgentName(failed.convId);
  return (
    <div class={`row-user ${sending ? "held-send" : "failed-send"}`} data-key={`f:${failed.id}`}>
      {failed.replyTo && <QuoteRow quote={failed.replyTo} agent={agent} mine />}
      <div class="bubble"><div class="bubble-text">{failed.text}</div></div>
      {failed.images?.length ? <ImageStrip images={failed.images} convId={failed.convId} square /> : null}
      {sending
        ? <div class="automation-label meta held-label">{failed.reason === "sign-in" ? "waiting for sign-in" : "sending…"}</div>
        : <div class="automation-label meta error-text">✗ not delivered: {failed.reason || "refused"}</div>}
    </div>
  );
}

/** A running Chrono call his turn is asleep in: its `what` and its span. */
export interface ChatSleep { what: string; startedAt: number; dueAt: number }

const CHRONO_CALL_TASK_PREFIXES = ["chrono:sleep:", "chrono:wait:"];

/**
 * His turn asleep in a long Chrono call (F10, TUI 900b9b2d chatSleepRow):
 * suspended (`pending` false, a turn Chrono sleep in the tasks) or Claude
 * Code sleeping inside the call (`pending`, past the suspension threshold).
 * The turn's own call is the newest chrono call among its latest blocks. Null
 * when it isn't in one.
 */
export function chatSleep(conv: Pick<ConversationSummary, "streaming" | "tasks"> | undefined, pending: readonly Block[] | null, msgs: readonly Msg[]): ChatSleep | null {
  if (!conv) return null;
  const inline = pending !== null && inlineLongSleepStartedAt(conv) !== null;
  const durable = pending === null && !conv.streaming && (conv.tasks ?? []).some(isTurnChronoSleep);
  if (!inline && !durable) return null;
  const calls = new Map<string, { startedAt: number; dueAt: number }>();
  for (const task of conv.tasks ?? []) {
    if (task.kind !== "chrono" || (task.chronoMode !== "sleep" && task.chronoMode !== "wait") || task.dueAt === undefined) continue;
    const prefix = CHRONO_CALL_TASK_PREFIXES.find((c) => task.id.startsWith(c));
    if (prefix) calls.set(task.id.slice(prefix.length), { startedAt: task.startedAt, dueAt: task.dueAt });
  }
  if (!calls.size) return null;
  const blocks: Block[] = pending ? [...pending].reverse() : [];
  for (let i = msgs.length - 1; i >= 0 && msgs[i]!.kind !== "user"; i--) {
    const m = msgs[i]!;
    if (m.kind === "assistant") blocks.push(...[...m.blocks].reverse());
  }
  for (const b of blocks) {
    if (b.type !== "tool_call" || b.toolName !== "chrono") continue;
    const call = calls.get(b.toolCallId);
    if (!call) continue;
    const line = chronoCallLine(b.input, { subject: b.presentation?.subject, progress: { ...call, now: Date.now() } });
    const what = line?.what.trim() || (b.input.action === "wait" ? "Waiting" : "Sleeping");
    return { what: `${what.charAt(0).toUpperCase()}${what.slice(1)}`, ...call };
  }
  return null;
}

/** `◉ Waiting for the TA's reply · 1m of 6m`, the glyph in the sidebar's sleeping colour. */
export function ChatSleepRow({ sleep, rowKey }: { sleep: ChatSleep; rowKey?: string }) {
  const now = useSecondTick(true);
  const text = `${sleep.what} · ${formatChronoProgress({ startedAt: sleep.startedAt, dueAt: sleep.dueAt, now })}`;
  return (
    <div class="chat-sleep" data-key={rowKey} role="status" aria-label={text}>
      <span class="chat-sleep-glyph">◉</span> <span>{text}</span>
    </div>
  );
}
