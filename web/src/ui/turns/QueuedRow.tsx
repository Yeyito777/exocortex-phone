/**
 * Queued message rows and their actions (PAR-256…261): tap → Edit…, Edit in
 * composer, Move earlier/later, Copy, Remove. Optimistic entries show a
 * spinner; a removal stays visible ("Removing…") until acknowledged.
 */
import { groupClass, type RowGroup } from "../chat/groups";
import { ownerRelayedText, type QueuedMessageInfo } from "../../daemon/types";
import { AUTOMATION_LABELS, notificationBubble } from "../chat/fold";
import { splitEnvelopes } from "../../state/attachments";
import { queueLabel } from "../../state/queue-ops";
import { orderQueued, queueLabel as tuiQueueLabel } from "../chat/queue-labels";
import type { App } from "../../state/app";
import { ImageStrip } from "../chat/blocks";
import { QuoteRow } from "../chat/sent";
import { queuedReplyTarget, quoteFor } from "../../state/chat-reply";
import { useApp } from "../context";
import { IconArrowDown, IconArrowUp, IconCopy, IconPencil, IconReply, IconRewind, IconTrash } from "../icons";
import { openActionSheet } from "../overlay/overlay";
import { openQueueEditor } from "./QueueEditorSheet";
import "./turns.css";

/** Display order and labels follow the TUI (ui/chat/queue-labels.ts, PAR-143). */
export { orderQueued };

/** Neighbours an entry can swap with (the daemon's move_queued_message FIFO). */
function moveBounds(app: App, q: QueuedMessageInfo): { up: boolean; down: boolean } {
  const all = app.sidebar.queue.peek();
  const peers = all.filter((m) => (q.source === "global-idle" ? m.source === "global-idle" : m.source !== "global-idle" && m.convId === q.convId));
  const i = peers.findIndex((m) => m.id === q.id);
  return { up: i > 0, down: i >= 0 && i < peers.length - 1 };
}

export function openQueuedActions(app: App, q: QueuedMessageInfo): void {
  const optimistic = app.queueOps.isOptimistic(q.id);
  const bounds = moveBounds(app, q);
  const editable = !optimistic && !q.automation;
  const chat = app.viewOf(q.convId) === "chat";
  const target = !optimistic && chat ? queuedReplyTarget(q) : null;
  app.haptic("medium");
  openActionSheet({
    title: chat ? "Message" : "Queued message",
    message: chat ? "" : `Delivers ${queueLabel(q)}${q.command ? ` · runs ${q.command.name}` : ""}${optimistic ? " · waiting for Exocortex…" : ""}`,
    actions: [
      ...(target ? [{ label: "Reply", icon: <IconReply />, run: () => { app.replyTo(q.convId, target); } }] : []),
      { label: "Edit…", detail: chat ? "" : q.command ? "Arguments of the queued command" : "Text, delivery and images", icon: <IconPencil />, disabled: !editable, run: () => openQueueEditor(q.id, chat) },
      { label: "Edit in composer", detail: chat ? "" : "Remove from the queue and put it back in the draft", icon: <IconRewind />, disabled: !!q.command, run: () => void app.queueOps.pullBack(q) },
      ...(bounds.up || bounds.down ? [
        { label: "Move earlier", icon: <IconArrowUp stroke-width="1.8" />, disabled: !bounds.up || optimistic, run: () => void app.queueOps.move(q.id, "up") },
        { label: "Move later", icon: <IconArrowDown stroke-width="1.8" />, disabled: !bounds.down || optimistic, run: () => void app.queueOps.move(q.id, "down") },
      ] : []),
      { label: "Copy text", icon: <IconCopy />, run: () => app.copy(q.text) },
      { label: chat ? "Remove" : "Remove from queue", icon: <IconTrash />, destructive: true, run: () => void app.queueOps.remove(q) },
    ],
  });
}

/**
 * `delivered`: the chat view shows his message sent while a turn runs as
 * sent (Exocortex owner chat): a plain bubble, no timing, no spinner. A tap
 * still offers the queue's actions until the daemon delivers it.
 */
export function QueuedRow({ q, delivered = false, group = null }: { q: QueuedMessageInfo; delivered?: boolean; group?: RowGroup }) {
  const app = useApp();
  const optimistic = app.queueOps.isOptimistic(q.id);
  const removing = app.queueOps.removing.value.has(q.id);
  const error = app.queueOps.errors.value.get(q.id);
  const { text, files } = splitEnvelopes(q.text);
  const onLong = (e: Event) => { e.preventDefault(); openQueuedActions(app, q); };
  // A queued notification or another conversation's prompt reads like the delivered ones: the
  // automated bubble, `⚙ <reason> · from <source>` before its timing (TUI parity), never your bubble.
  const automated = !!q.automation && ownerRelayedText(q.text, { automation: q.automation }) === null;
  const why = automated
    ? notificationBubble(q.text, q.automation, AUTOMATION_LABELS[q.automation!.kind] ?? q.automation!.kind, (id) => app.sidebar.conversations.value.get(id)?.title?.split("\n")[0]).label
    : null;
  const waking = app.queueOps.delivering.value.has(q.id);
  if (delivered) {
    // His reply (queue_message.replyTo): the quote he picked, else the message its id names.
    const quote = q.replyTo ? app.queuedReplies.get(q.id) ?? quoteFor(app.transcripts.peek(q.convId)?.current.messages ?? [], q.replyTo, app.sidebar.queueByConv.value.get(q.convId)) : null;
    const agent = app.sidebar.conversations.value.get(q.convId)?.title?.split("\n")[0] || "agent";
    return (
      <div class={`row-user delivered${removing ? " removing" : ""}${groupClass(group)}`} data-key={`q:${q.id}`}>
        {quote && <QuoteRow quote={quote} agent={agent} mine />}
        <button class="queued-hit" aria-label="Your message" onClick={() => openQueuedActions(app, q)} onContextMenu={onLong}>
          <div class="bubble">
            {text && <div class="bubble-text">{text}</div>}
            {files.length > 0 && <div class="bubble-files meta">{files.map((f) => <span>📎 {f.name}</span>)}</div>}
          </div>
        </button>
        {q.images?.length ? <ImageStrip images={q.images} convId={q.convId} square /> : null}
        {(removing || error) && <div class={`queued-label meta${error ? " error-text" : ""}`}>{removing ? "Removing…" : error}</div>}
      </div>
    );
  }
  const label = [why, waking ? null : tuiQueueLabel(q), q.command?.name].filter(Boolean).join(" · ");
  return (
    <div class={`row-user ${waking ? "delivered" : "queued"}${automated ? " automated" : ""}${removing ? " removing" : ""}`} data-key={`q:${q.id}`}>
      <button class="queued-hit" aria-label={automated ? `Queued automated message, ${why!.replace(/^⚙ /, "")}: actions` : "Queued message actions"} onClick={() => openQueuedActions(app, q)} onContextMenu={onLong}>
        <div class="bubble">
          {text && <div class="bubble-text">{text}</div>}
          {files.length > 0 && <div class="bubble-files meta">{files.map((f) => <span>📎 {f.name}</span>)}</div>}
          {!text && !files.length && q.images?.length ? <div class="bubble-text muted">{q.images.length} image{q.images.length === 1 ? "" : "s"}</div> : null}
        </div>
      </button>
      {q.images?.length ? <ImageStrip images={q.images} convId={q.convId} /> : null}
      {(removing || error || label) && (
        <div class={`queued-label meta${error ? " error-text" : ""}`}>
          {((optimistic && !waking) || removing) && <span class="spinner queued-spin" />}
          {removing ? "Removing…" : error || label}
        </div>
      )}
    </div>
  );
}
