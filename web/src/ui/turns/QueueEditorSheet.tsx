/**
 * Queue editor (PAR-260, old app `QueueEditorSheet.swift`): edit a queued
 * entry's text, delivery timing and images (`update_queued_message` carries
 * `images`, so entries with images are editable, unlike the old app).
 */
import { useComputed } from "@preact/signals";
import { useEffect, useRef, useState } from "preact/hooks";
import type { ImageAttachment, QueueTiming } from "../../daemon/types";
import { QUEUE_CHANGED, queueTimingOptions, sameQueuedContent } from "../../state/queue-ops";
import { QUEUE_CHOICES } from "../chat/queue-labels";
import { useApp } from "../context";
import { IconClose } from "../icons";
import { openSheet } from "../overlay/overlay";
import "./turns.css";

export function openQueueEditor(queueId: string, chat: boolean): void {
  let busy = false;
  openSheet((close) => <QueueEditor queueId={queueId} chat={chat} onDone={close} setBusy={(b) => { busy = b; }} />, {
    title: chat ? "Edit message" : "Edit queued message",
    canClose: () => !busy,
  });
}

function QueueEditor({ queueId, chat, onDone, setBusy }: { queueId: string; chat: boolean; onDone: () => void; setBusy(b: boolean): void }) {
  const app = useApp();
  const entry = app.queueOps.entry(queueId);
  const initial = useRef(entry);
  const [text, setText] = useState(entry?.text ?? "");
  const [timing, setTiming] = useState<QueueTiming>(entry?.timing ?? "message-end");
  const [images, setImages] = useState<ImageAttachment[]>(entry?.images ?? []);
  const [busy, setBusyState] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ta = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { setTimeout(() => ta.current?.focus({ preventScroll: true }), 320); }, []);
  const gone = !entry;
  const q = initial.current;
  const provider = useComputed(() => q && app.generation.forConversation(q.convId).provider).value;
  if (!q) return <div class="sheet-form"><div class="sheet-note">This message is no longer editable.</div></div>;
  const imagesIncomplete = images.some((img) => !img.base64);
  const idle = q.source === "global-idle";
  const options = queueTimingOptions(provider);
  const selected = timing === "steer" ? options[0] : timing;
  const changed = !sameQueuedContent(q, entry);
  const canSave = !busy && !changed && !imagesIncomplete && (text.trim().length > 0 || images.length > 0);
  const save = async () => {
    if (!canSave) return;
    setBusy(true);
    setBusyState(true);
    setError(null);
    try {
      await app.queueOps.update(q, text, idle ? "message-end" : selected, images);
      setBusy(false);
      onDone();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setError(/not found/i.test(msg) ? "This message can no longer be edited." : msg);
      app.notifyHaptic("error");
    } finally {
      setBusy(false);
      setBusyState(false);
    }
  };
  return (
    <div class="sheet-form">
      {error && <div class="sheet-error" role="alert">{error}</div>}
      {gone && !error && <div class="sheet-note warning-text">This message is no longer editable.</div>}
      {changed && !gone && !busy && !error && <div class="sheet-note warning-text">{QUEUE_CHANGED}</div>}
      {!chat && q.command && <div class="sheet-note">Runs {q.command.name} when ready; edit its arguments.</div>}
      {imagesIncomplete && <div class="sheet-note">One or more images are unavailable.</div>}
      <textarea ref={ta} class="sheet-textarea" rows={6} value={text} disabled={busy} onInput={(e) => setText((e.target as HTMLTextAreaElement).value)} aria-label={chat ? "Message text" : "Queued message text"} />
      {!chat && !idle && !q.command && (
        <div class="seg fill" role="radiogroup" aria-label="Delivery">
          {options.map((t) => (
            <button key={t} role="radio" disabled={busy} aria-checked={selected === t} class={selected === t ? "on" : ""} onClick={() => { app.haptic("selection"); setTiming(t); }}>
              {QUEUE_CHOICES[t].label}
            </button>
          ))}
        </div>
      )}
      {images.length > 0 && (
        <div class="sheet-images hscroll">
          {images.map((img, i) => (
            <div class="sheet-image" key={i}>
              {img.base64 ? <img src={`data:${img.mediaType};base64,${img.base64}`} alt="" /> : <span class="meta">image</span>}
              <button class="att-remove" disabled={busy} aria-label={`Remove image ${i + 1}`} onClick={() => setImages(images.filter((_, j) => j !== i))}><IconClose /></button>
            </div>
          ))}
        </div>
      )}
      <div class="btn-row">
        <button class="btn secondary block" disabled={busy} onClick={onDone}>Cancel</button>
        <button class="btn primary block" disabled={!canSave} onClick={() => void save()}>
          {busy ? <span class="spinner" /> : "Save"}
        </button>
      </div>
    </div>
  );
}
