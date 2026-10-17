/**
 * Queued message rows and their actions (PAR-256…261): tap → Edit…, Edit in
 * composer, Move earlier/later, Copy, Remove. Optimistic entries show a
 * spinner; a removal stays visible ("Removing…") until acknowledged.
 */
import type { QueuedMessageInfo } from "../../daemon/types";
import { splitEnvelopes } from "../../state/attachments";
import { queueLabel } from "../../state/queue-ops";
import type { App } from "../../state/app";
import { ImageStrip } from "../chat/blocks";
import { useApp } from "../context";
import { IconCopy, IconTrash } from "../icons";
import { openActionSheet } from "../overlay/overlay";
import { IconMoveDown, IconMoveUp, IconPencil, IconRewind } from "../media/icons";
import { openQueueEditor } from "./QueueEditorSheet";
import "./turns.css";

/** Display order: next-turn, then message-end, then idle-queue entries; daemon (FIFO) order within each. */
export function orderQueued(q: readonly QueuedMessageInfo[]): QueuedMessageInfo[] {
  const rank = (m: QueuedMessageInfo) => (m.source === "global-idle" ? 2 : m.timing === "next-turn" ? 0 : 1);
  return q.map((m, i) => ({ m, i })).sort((a, b) => rank(a.m) - rank(b.m) || a.i - b.i).map((x) => x.m);
}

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
  app.haptic("medium");
  openActionSheet({
    title: "Queued message",
    message: `Delivers ${queueLabel(q)}${q.command ? ` · runs ${q.command.name}` : ""}${optimistic ? " · waiting for Exocortex…" : ""}`,
    actions: [
      { label: "Edit…", detail: q.command ? "Arguments of the queued command" : "Text, delivery and images", icon: <IconPencil />, disabled: !editable, run: () => openQueueEditor(q.id) },
      { label: "Edit in composer", detail: "Remove from the queue and put it back in the draft", icon: <IconRewind />, disabled: !!q.command, run: () => void app.queueOps.pullBack(q) },
      ...(bounds.up || bounds.down ? [
        { label: "Move earlier", icon: <IconMoveUp />, disabled: !bounds.up || optimistic, run: () => void app.queueOps.move(q.id, "up") },
        { label: "Move later", icon: <IconMoveDown />, disabled: !bounds.down || optimistic, run: () => void app.queueOps.move(q.id, "down") },
      ] : []),
      { label: "Copy text", icon: <IconCopy />, run: () => app.copy(q.text) },
      { label: "Remove from queue", icon: <IconTrash />, destructive: true, run: () => void app.queueOps.remove(q.id) },
    ],
  });
}

export function QueuedRow({ q }: { q: QueuedMessageInfo }) {
  const app = useApp();
  const optimistic = app.queueOps.isOptimistic(q.id);
  const removing = app.queueOps.removing.value.has(q.id);
  const error = app.queueOps.errors.value.get(q.id);
  const { text, files } = splitEnvelopes(q.text);
  const onLong = (e: Event) => { e.preventDefault(); openQueuedActions(app, q); };
  return (
    <div class={`row-user queued${removing ? " removing" : ""}`} data-key={`q:${q.id}`}>
      <button class="queued-hit" aria-label="Queued message actions" onClick={() => openQueuedActions(app, q)} onContextMenu={onLong}>
        <div class="bubble">
          {text && <div class="bubble-text">{text}</div>}
          {files.length > 0 && <div class="bubble-files meta">{files.map((f) => <span>📎 {f.name}</span>)}</div>}
          {!text && !files.length && q.images?.length ? <div class="bubble-text muted">{q.images.length} image{q.images.length === 1 ? "" : "s"}</div> : null}
        </div>
      </button>
      {q.images?.length ? <ImageStrip images={q.images} convId={q.convId} /> : null}
      <div class={`queued-label meta${error ? " error-text" : ""}`}>
        {(optimistic || removing) && <span class="spinner queued-spin" />}
        {removing ? "Removing…" : error ? error : `queued · ${queueLabel(q)}${q.command ? ` · ${q.command.name}` : ""}`}
      </div>
    </div>
  );
}
