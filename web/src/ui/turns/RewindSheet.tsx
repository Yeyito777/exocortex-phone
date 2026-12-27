/**
 * Message rewind/edit (PAR-266…268): the "Edit sent message" sheet (old app
 * `MessageRewindSheet.swift`) and the TUI-style "Edit…" picker over
 * instructions, sent messages and queued items.
 */
import { useEffect, useRef, useState } from "preact/hooks";
import { findCommand } from "../../commands/registry";
import type { App } from "../../state/app";
import type { RewindReview } from "../../state/turns";
import type { UserMsg } from "../../state/transcript/model";
import { useApp } from "../context";
import { openActionSheet, openSheet, type SheetAction } from "../overlay/overlay";
import { IconBackground, IconPencil, IconRewind } from "../icons";
import { registerChatMenuActions } from "../chat/menu";
import { orderQueued } from "./QueuedRow";
import { queueLabel } from "../../state/queue-ops";
import { splitEnvelopes } from "../../state/attachments";
import "./turns.css";

export const REWIND_EXPLAINER = "Rewind removes this message and everything after it from canonical history. Your edited message returns to this chat’s draft; it is not sent automatically.";

export function openRewindSheet(app: App, convId: string, msg: UserMsg): void {
  const check = app.turns.canRewind(convId, msg);
  if (!check.ok) {
    app.ui.toast(check.reason, "warning");
    return;
  }
  let busy = false;
  const reviewed = app.turns.reviewRewind(convId);
  openSheet((close) => <RewindSheet convId={convId} msg={msg} reviewed={reviewed} onDone={close} setBusy={(b) => { busy = b; }} />, {
    title: "Edit sent message",
    canClose: () => !busy,
  });
}

function RewindSheet({ convId, msg, reviewed, onDone, setBusy }: {
  convId: string; msg: UserMsg; reviewed: RewindReview; onDone: () => void; setBusy(b: boolean): void;
}) {
  const app = useApp();
  const parts = useRef(app.turns.editableParts(msg)).current;
  const [text, setText] = useState(parts.text);
  const [busy, setBusyState] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ta = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { setTimeout(() => ta.current?.focus({ preventScroll: true }), 320); }, []);
  const images = parts.attachments.filter((a) => a.kind === "image").length;
  const files = parts.attachments.filter((a) => a.kind === "file").length;
  const streaming = app.isStreaming(convId);
  const rewind = async () => {
    if (busy) return;
    setBusy(true);
    setBusyState(true);
    setError(null);
    try {
      await app.turns.rewind(convId, msg, text, reviewed);
      setBusy(false);
      onDone();
      app.ui.toast("Rewound. Your edited message is in the draft.");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      app.notifyHaptic("error");
    } finally {
      setBusy(false);
      setBusyState(false);
    }
  };
  return (
    <div class="sheet-form">
      <div class="sheet-note">{REWIND_EXPLAINER}</div>
      {images > 0 && <div class="sheet-note accent-text">{images} image{images === 1 ? "" : "s"} will be restored.</div>}
      {files > 0 && <div class="sheet-note accent-text">{files} file{files === 1 ? "" : "s"} will be restored.</div>}
      {error && <div class="sheet-error selectable" role="alert">{error}</div>}
      <textarea ref={ta} class="sheet-textarea" rows={7} value={text} disabled={busy} onInput={(e) => setText((e.target as HTMLTextAreaElement).value)} aria-label="Edited message" />
      {busy && <div class="sheet-progress"><span class="spinner" /> Waiting for daemon acknowledgement…</div>}
      <div class="btn-row">
        <button class="btn secondary block" disabled={busy} onClick={onDone}>Cancel</button>
        <button class="btn destructive block rewind-confirm" disabled={busy || streaming} onClick={() => void rewind()}>Rewind and return to draft</button>
      </div>
    </div>
  );
}

/** Long-press actions for a sent user message (merged into the row's menu). */
export function userMessageActions(app: App, convId: string, msg: UserMsg): SheetAction[] {
  if (msg.optimistic || msg.metadata?.system) return [];
  const check = app.turns.canRewind(convId, msg);
  return [{
    label: "Edit sent message…",
    detail: check.ok ? "Rewind to here and edit it in the composer" : check.reason,
    icon: <IconRewind />,
    disabled: !check.ok,
    run: () => openRewindSheet(app, convId, msg),
  }];
}

function snippet(text: string): string {
  const one = splitEnvelopes(text).text.replace(/\s+/g, " ").trim();
  return one.length > 70 ? `${one.slice(0, 69)}…` : one || "(attachments only)";
}

/**
 * "Edit…" (PAR-268, TUI Ctrl+W): instructions, editable sent messages and
 * queued items. Queued items come first, newest first (the TUI's default).
 */
export function openEditPicker(app: App, convId: string): void {
  const store = app.transcripts.peek(convId);
  const actions: SheetAction[] = [];
  const chat = app.viewOf(convId) === "chat";
  const queued = orderQueued(app.sidebar.queueByConv.value.get(convId) ?? []).reverse();
  for (const q of queued) {
    actions.push({
      label: snippet(q.text), detail: chat ? "Edit in composer" : `Queued · ${queueLabel(q)} · back to the composer`, icon: <IconPencil />,
      disabled: !!q.command,
      run: () => void app.queueOps.pullBack(q),
    });
  }
  const sent = (store?.current.messages ?? []).filter((m): m is UserMsg => m.kind === "user" && !m.metadata?.system);
  for (const m of sent.slice(-12).reverse()) {
    const check = app.turns.canRewind(convId, m);
    if (!check.ok && m.contextCheckpoint?.editable === false) continue;
    const at = m.metadata?.startedAt ? new Date(m.metadata.startedAt).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "";
    actions.push({
      label: snippet(m.text), detail: check.ok ? `Sent ${at} · rewind and edit` : check.reason, icon: <IconRewind />, disabled: !check.ok,
      run: () => openRewindSheet(app, convId, m),
    });
  }
  const instructions = store?.current.messages.find((m) => m.kind === "instructions");
  if (instructions && instructions.kind === "instructions" && findCommand("/instructions x")) {
    const draftEmpty = !app.drafts.get(convId).trim();
    const occupied = "Clear the draft first to edit the instructions";
    actions.push({
      label: "System instructions", detail: draftEmpty ? snippet(instructions.text) : occupied, icon: <IconPencil />,
      disabled: !draftEmpty,
      run: () => {
        // Both the draft and the instructions can change under the menu.
        if (app.drafts.get(convId).trim()) return app.ui.toast(occupied, "warning");
        const current = app.transcripts.peek(convId)?.current.messages.find(m => m.kind === "instructions");
        if (!current) return app.ui.toast("No system instructions set for this conversation.");
        app.drafts.set(convId, `/instructions ${current.text}`);
      },
    });
  }
  if (!actions.length) {
    app.ui.toast("Nothing to edit in this chat yet.");
    return;
  }
  openActionSheet({ title: "Edit…", actions });
}

// Chat menu: Edit… (PAR-268) and, while a tool runs, Move tool to background (PAR-265).
registerChatMenuActions("turns", (app, convId) => {
  const target = app.turns.runningTools(convId);
  return [
    ...(target ? [{ label: "Move tool to background", icon: <IconBackground />, run: () => app.turns.backgroundTool(convId, target) }] : []),
    { label: "Edit…", detail: app.viewOf(convId) === "chat" ? "" : "Rewind a sent message or edit the queue", icon: <IconPencil />, run: () => openEditPicker(app, convId) },
  ];
});
