/**
 * Owner chat rows (Exocortex docs/owner-chat.md): a message the agent sent
 * the owner (send_user_message), the chat view's metadata row and working
 * row, and a chat send the daemon refused.
 */
import { useComputed } from "@preact/signals";
import type { ConversationSummary, MessageMetadata, MessageQuote } from "../../daemon/types";
import { inlineLongSleepStartedAt } from "../../daemon/protocol/chrono";
import type { FailedSend } from "../../state/app";
import type { Msg, SystemMsg, UserMsg } from "../../state/transcript/model";
import type { TranscriptStore } from "../../state/transcripts";
import { plainExcerpt } from "../../state/chat-reply";
import { confirmAction, openActionSheet } from "../overlay/overlay";
import { useApp } from "../context";
import { formatDuration } from "../format";
import { useLocalDay, useSecondTick } from "../time";
import { UserText } from "./UserText";
import { ImageStrip } from "./blocks";
import { Markdown } from "./Markdown";
import { openMessageActions } from "./message-actions";
import { groupClass, type RowGroup } from "./groups";
import { agentMessageLine, chatClock, chatMetadataText, formatClock, sentMessageLine, sentWorkStartedAt } from "./metadata";
import { agentMessageFrom, ownerWaitingSince } from "./fold";

/**
 * A message the agent sent the owner: its text as the agent's, the files sent
 * with it, and one dim row. In the chat view its time, the rest (`Opus-5.5 |
 * 2m 5s | 8:29am | phone`) in its menu; elsewhere `↗ 3:41pm · phone`. Every view shows it.
 */
export function SentRow({ msg, store, chat, group = null }: { msg: SystemMsg; store: TranscriptStore; chat: boolean; group?: RowGroup }) {
  const app = useApp();
  useLocalDay();
  const images = msg.metadata?.sent?.images ?? [];
  const agentName = useAgentName(store.convId);
  const ctx = { app, store, convId: store.convId };
  const meta = msg.metadata;
  const showLine = !chat || (group !== "first" && group !== "mid");
  const workStartedAt = useWorkStart(store, msg, showLine && chat);
  const details = showLine && chat && meta
    ? chatMetadataText(meta, { now: Date.now(), sent: { route: meta.sent?.route, pushFailed: meta.sent?.pushFailed, workStartedAt } }) : undefined;
  const line = details !== undefined ? formatClock(meta?.startedAt) ?? "" : sentMessageLine(meta, Date.now());
  return (
    <div class={`row-assistant row-sent${groupClass(group)}`} data-key={msg.key}>
      {meta?.sent?.replyTo && <QuoteRow quote={meta.sent.replyTo} agent={agentName} />}
      <div class="blk-text selectable"><Markdown text={msg.text} /></div>
      {images.length > 0 && <ImageStrip images={images} convId={store.convId} />}
      {/* In a message group only the last keeps its info line. */}
      {showLine && <button class="meta-line sent-line" aria-label={`Sent to you${meta?.sent?.route === "phone" ? ", also to your phone" : meta?.sent?.pushFailed ? ", the push to your phone failed" : ""}. ${line.replace(/^↗ /, "")}`} aria-description="Double tap for message actions" onClick={() => openMessageActions(msg, ctx, undefined, [], details)}>
        <span class="meta-rest">{line}</span>
      </button>}
    </div>
  );
}

export { plainExcerpt };

/**
 * A message the agent sent another conversation with `exo message` (its report
 * to its parent, a reply to one that asked it): its text muted, and one dim row
 * saying where it went. In the chat view `→ Paramount | Opus-5.5 | 40s | 2:27pm`,
 * elsewhere `→ Paramount | 2:27pm` (TUI pushAgentMessage). Not a message to him:
 * it never pings or marks unread, and takes no reply or reaction.
 */
export function AgentMessageRow({ msg, store, chat }: { msg: SystemMsg; store: TranscriptStore; chat: boolean }) {
  const app = useApp();
  useLocalDay();
  const meta = msg.metadata;
  const id = meta?.agentMessage?.to ?? "";
  const to = (id && app.sidebar.conversations.value.get(id)?.title?.split("\n")[0]?.replace(/\s+/g, " ").trim()) || id || "another conversation";
  const workStartedAt = useWorkStart(store, msg, chat);
  // `→ <title>` gives way first (ellipsis), so the model, time and clock always show.
  const line = chat && meta
    ? chatMetadataText(meta, { now: Date.now(), sent: { workStartedAt }, to })
    : agentMessageLine(meta, to, Date.now());
  const rest = line.slice(`→ ${to}`.length);
  return (
    <div class="row-assistant row-agent-message" data-key={msg.key}>
      <div class="blk-text selectable"><Markdown text={msg.text} /></div>
      <button class="meta-line agent-message-line" aria-label={`Sent to ${to}, not to you${rest.replace(/ \| /g, ", ")}`} aria-description="Double tap for message actions" onClick={() => openMessageActions(msg, { app, store, convId: store.convId })}>
        <span class="meta-model">→ {to}</span>
        {rest && <span class="meta-rest">{rest}</span>}
      </button>
    </div>
  );
}

/**
 * A message another agent sent this conversation with `exo message` (a
 * subagent's report, a reply to one this conversation sent), outside the chat:
 * a dim `← <its title> | woken by: <…>` row, then its words as that agent's,
 * the header the model reads left off (TUI turncollapse.ts agentMessagePlan).
 */
export function AgentFromRow({ msg }: { msg: UserMsg }) {
  const app = useApp();
  const from = agentMessageFrom(msg, (id) => app.sidebar.conversations.value.get(id)?.title?.split("\n")[0]);
  if (!from) return null;
  return (
    <div class="row-assistant row-agent-from" data-key={msg.key}>
      <div class="meta agent-from-line">{from.provenance}</div>
      <div class="blk-text selectable"><Markdown text={from.body} /></div>
    </div>
  );
}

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
  return useComputed(() => app.sidebar.conversations.value.get(convId)?.title?.split("\n")[0] || "agent").value;
}

/** When the sent message's turn started: from the loaded history, or the running turn's start. */
function useWorkStart(store: TranscriptStore, msg: Msg, enabled: boolean): number | null {
  // Recompute on a history change or turn boundary, never on a token.
  const tail = useComputed(() => store.current.tail);
  const liveStart = useComputed(() => store.pending.value?.metadata.startedAt);
  if (!enabled) return null;
  const preview = store.preview.value;
  const messages = preview?.messages ?? store.messages.value;
  const notices = preview?.tail ?? tail.value;
  const all = notices.length ? [...messages, ...notices] : messages;
  const at = all.indexOf(msg);
  if (at < 0) return null;
  // From its turn's start, or his message when that came later (he joined the turn; TUI ee0e0af3).
  const start = sentWorkStartedAt(all, at) ?? preview?.cachedRun?.startedAt ?? liveStart.value ?? null;
  const since = ownerWaitingSince(all, at);
  return start === null ? since : since === null ? start : Math.max(start, since);
}

/** The chat view's row under a reply to the owner: its time. `Opus-5.5 | 6m 34s | 8:17am` heads its menu. */
export function ChatMetaLine({ meta, onTap }: { meta: MessageMetadata; onTap?: (details: string) => void }) {
  const time = formatClock(meta.endedAt ?? meta.startedAt) ?? "";
  return (
    <button class="meta-line chat-meta" aria-label={time} aria-description="Double tap for message actions" onClick={() => onTap?.(chatMetadataText(meta, { now: Date.now() }))}>
      <span class="meta-rest">{time}</span>
    </button>
  );
}

/** Long enough that he may wonder; before it the dots say it all. */
const WORK_TIME_FROM_MS = 10_000;

/**
 * The chat view's live row for a reply on its way: three dots and, once it
 * takes a while, this turn's time; `retrying · 16s` while the provider call is
 * being retried (F14).
 */
export function ChatWorkingRow({ startedAt, retrying = false }: { startedAt: number; retrying?: boolean }) {
  // A preview/cache may know the turn is live before its start time arrives.
  const now = useSecondTick(startedAt > 0);
  const ms = startedAt > 0 ? Math.max(0, now - startedAt) : 0;
  const time = ms >= WORK_TIME_FROM_MS || (retrying && ms > 0) ? formatDuration(ms) : null;
  return (
    <div class="working-row chat-working" role="status" aria-label={`Working${retrying ? ", retrying" : ""}${time ? `, ${time}` : ""}`}>
      <span class="chat-dots"><i /><i /><i /></span>
      {(retrying || time) && <span class="chat-working-time">{[retrying && "retrying", time].filter(Boolean).join(" · ")}</span>}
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
  const app = useApp();
  const agent = useAgentName(failed.convId);
  const kept = !sending && app.chatRecovery.rows.value.find(f => f.id === failed.id && f.convId === failed.convId);
  const busy = !!kept && app.composer.submitting.value.has(kept.creation?.draftId ?? failed.convId);
  const restore = () => {
    if (!kept) return;
    const run = async () => {
      try {
        await app.chatRecovery.returnToDraft(kept);
      } catch (error) {
        app.ui.toast(error instanceof Error ? error.message : String(error), "warning");
      }
    };
    if (kept.unconfirmed) openActionSheet({
      message: "This message may have arrived.", actions: [{ label: "Return to draft", run }],
    });
    else void run();
  };
  return (
    <div class={`row-user ${sending ? "held-send" : "failed-send"}`} data-key={`f:${failed.id}`}>
      {failed.replyTo && <QuoteRow quote={failed.replyTo} agent={agent} mine />}
      <div class="bubble selectable"><UserText text={failed.text} /></div>
      {failed.images?.length ? <ImageStrip images={failed.images} convId={failed.convId} square /> : null}
      {sending
        ? <div class="automation-label meta held-label">{failed.reason === "sign-in" ? "waiting for sign-in" : "sending…"}</div>
        : failed.unconfirmed ? <div class="automation-label meta error-text">delivery unconfirmed</div>
        : <div class="automation-label meta error-text">✗ not delivered: {failed.reason || "refused"}</div>}
      {kept && <div class="tool-actions">
        <button class="tool-action" disabled={busy} onClick={restore}>Return to draft</button>
        <button class="tool-action" disabled={busy} onClick={() => confirmAction({
          title: "Discard this message?", confirm: "Discard", run: () => app.chatRecovery.dismiss(kept),
        })}>Discard</button>
      </div>}
    </div>
  );
}

/**
 * His live turn asleep inside a long Chrono call (Claude Code sleeping inside
 * the call). The chat view shows no row for it, not even Working, as for a
 * turn suspended in one: the sidebar's sleeping marker covers both (TUI 074afb89).
 */
export function chatTurnSleepsInline(conv: Pick<ConversationSummary, "streaming" | "tasks"> | undefined): boolean {
  return !!conv && inlineLongSleepStartedAt(conv) !== null;
}
