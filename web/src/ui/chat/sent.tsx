/**
 * Owner chat rows (Exocortex docs/owner-chat.md): a message the agent sent
 * the owner (send_user_message), the chat view's metadata row and working
 * row, and a chat send the daemon refused.
 */
import type { MessageMetadata } from "../../daemon/types";
import type { FailedSend } from "../../state/app";
import type { Msg, SystemMsg } from "../../state/transcript/model";
import type { TranscriptStore } from "../../state/transcripts";
import { useApp } from "../context";
import { formatDuration } from "../format";
import { useLocalDay, useSecondTick } from "../time";
import { ImageStrip } from "./blocks";
import { Markdown } from "./Markdown";
import { openMessageActions } from "./message-actions";
import { chatMetadataText, formatClock, sentMessageLine, sentWorkStartedAt } from "./metadata";

/**
 * A message the agent sent the owner: its text as the agent's, the files sent
 * with it, and one dim row. In the chat view `↗ Opus-5.5 | 2m 5s | 8:29am |
 * phone`, elsewhere `↗ 3:41pm · phone`. Every view shows it.
 */
export function SentRow({ msg, store, chat }: { msg: SystemMsg; store: TranscriptStore; chat: boolean }) {
  const app = useApp();
  useLocalDay();
  const images = msg.metadata?.sent?.images ?? [];
  const ctx = { app, store, convId: store.convId };
  const meta = msg.metadata;
  const line = chat && meta
    ? chatMetadataText(meta, { now: Date.now(), sent: { route: meta.sent?.route, workStartedAt: workStart(store, msg) } })
    : sentMessageLine(meta, Date.now());
  return (
    <div class="row-assistant row-sent" data-key={msg.key}>
      <div class="blk-text selectable"><Markdown text={msg.text} /></div>
      {images.length > 0 && <ImageStrip images={images} convId={store.convId} />}
      <button class="meta-line sent-line" aria-label={`Sent to you${meta?.sent?.route === "phone" ? ", also to your phone" : meta?.sent?.route === "chat" ? ", not pushed to your phone" : ""}. ${line.replace(/^↗ /, "")}`} aria-description="Double tap for message actions" onClick={() => openMessageActions(msg, ctx)}>
        <span class="meta-rest">{line}</span>
      </button>
    </div>
  );
}

/** When the sent message's turn started: from the loaded history, or the running turn's start. */
function workStart(store: TranscriptStore, msg: Msg): number | null {
  const s = store.current;
  const all = s.tail.length ? [...s.messages, ...s.tail] : s.messages;
  const at = all.indexOf(msg);
  if (at < 0) return null;
  const found = sentWorkStartedAt(all, at);
  return found ?? s.pending?.metadata.startedAt ?? null;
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

/**
 * An error or stop ending a turn, in the chat view (F14): a centred dim system
 * row with its clock, `✗ DeepSeek API error (500): … | 6:52am`, red only on
 * the ✗. A stop he asked for (`✗ Interrupted`) is all dim: `Interrupted | 6:52am`.
 */
export function ChatNoticeRow({ msg, at }: { msg: SystemMsg; at: number | null }) {
  useLocalDay();
  const body = msg.text.replace(/^✗\s*/, "");
  const interrupted = body === "Interrupted";
  const clock = formatClock(at);
  const text = `${body}${clock ? ` | ${clock}` : ""}`;
  return (
    <div class={`chat-notice${interrupted ? " interrupted" : ""}`} data-key={msg.key} role="note" aria-label={interrupted ? `Interrupted${clock ? `, ${clock}` : ""}` : `Couldn't reply: ${text.replace(/ \| /g, ", ")}`}>
      {!interrupted && <span class="chat-notice-mark">✗ </span>}
      <span class="selectable">{text}</span>
    </div>
  );
}

/** A chat send the daemon refused: his bubble stays where it was, marked (TUI `✗ not delivered`). */
export function FailedSendRow({ failed }: { failed: FailedSend }) {
  return (
    <div class="row-user failed-send" data-key={`f:${failed.id}`}>
      <div class="bubble"><div class="bubble-text">{failed.text}</div></div>
      {failed.images?.length ? <ImageStrip images={failed.images} convId={failed.convId} square /> : null}
      <div class="automation-label meta error-text">✗ not delivered: {failed.reason || "refused"}{failed.restored ? " · back in the composer" : ""}</div>
    </div>
  );
}
