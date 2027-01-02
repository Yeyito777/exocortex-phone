/**
 * Composer slots for attachments and voice (PAR-237…249):
 *
 *   <ComposerNotice>   error label + saved-recording bar above the island
 *   <AttachmentTray>   chips inside the island (hidden while recording)
 *   <AttachButton>     leading "+" (photos, camera, files, paste image, voice)
 *   <MicButton>        trailing mic when the draft is empty: hold to talk, release to send
 *   <VoiceStrip>       replaces the editor row while recording hands-free or dictating (48pt)
 *
 * Every action captures the draft id it started from, so imports and
 * transcripts land there even after the user switched chats (PAR-189).
 */
import { useEffect, useLayoutEffect, useRef } from "preact/hooks";
import { ATTACH_ERRORS, AttachError, fromMediaFile, MAX_ATTACHMENTS, MAX_IMAGE_BYTES, type ComposerAttachment } from "../../state/attachments";
import { VOICE_TEXT } from "../../state/voice";
import { transcriptControl } from "../chat/control";
import { useApp } from "../context";
import { IconArrowUp, IconCamera, IconCheck, IconChevronLeft, IconClose, IconDoc, IconLock, IconMic, IconPaste, IconPause, IconPhoto, IconPlus, IconTrash, IconWarning } from "../icons";
import { hasActiveSheet, openActionSheet } from "../overlay/overlay";
import { VoicePlayer } from "./VoiceNote";
import "./media.css";

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / (1024 * 1024)).toFixed(n < 10 * 1024 * 1024 ? 1 : 0)} MB`;
}

export function formatClock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

// ── "+" menu ────────────────────────────────────────────────────────

export function AttachButton({ draftId }: { draftId: string }) {
  const app = useApp();
  const count = app.attachments.signalFor(draftId).value.length;
  const full = count >= MAX_ATTACHMENTS;
  const run = (source: "photos" | "camera" | "files" | "paste") => () => void app.attachments.import(draftId, source);
  const open = () => {
    app.haptic("light");
    openActionSheet({
      title: "Add",
      ...(full ? { message: `You can attach up to ${MAX_ATTACHMENTS} items to one message.` } : {}),
      actions: [
        { label: "Photo library", icon: <IconPhoto />, disabled: full, run: run("photos") },
        { label: "Take photo", icon: <IconCamera />, disabled: full, run: run("camera") },
        { label: "Browse files", detail: "PDF or text, up to 120,000 characters", icon: <IconDoc />, disabled: full, run: run("files") },
        { label: "Paste image", icon: <IconPaste />, disabled: full, run: run("paste") },
        { label: "Dictate", icon: <IconMic />, run: () => void app.voice.start(draftId) },
      ],
    });
  };
  return (
    <button class="cbtn attach" aria-label="Add attachment" onPointerDown={(e) => e.preventDefault()} onClick={open}>
      <IconPlus />
    </button>
  );
}

// ── the mic ─────────────────────────────────────────────────────────

/** Shorter than this is a tap: the recording goes on hands-free. */
const TAP_MS = 350;
/** How far the thumb slides to discard, and to go hands-free. */
const DISCARD_PX = 110;
const LOCK_PX = 72;

/** Send what was recorded; the chat goes to the bottom, where the bubble lands. */
export function sendRecording(app: ReturnType<typeof useApp>, draftId: string): void {
  if (app.ui.openConvId.peek() === draftId && app.viewOf(draftId) === "chat") transcriptControl(draftId)?.toLatest();
  void app.voice.send(draftId);
}

/**
 * Hold to talk, release to send. Sliding left discards, sliding up (or a
 * short tap) leaves both hands free. The button stays mounted and under the
 * thumb for the whole press, so iOS keeps delivering the touch.
 */
export function MicButton({ draftId }: { draftId: string }) {
  const app = useApp();
  const hold = app.voice.hold.value;
  const held = hold?.draftId === draftId ? hold : null;
  const press = useRef<{ pointer: number; x: number; y: number; at: number; axis: "x" | "y" | null } | null>(null);
  useEffect(() => () => { if (press.current) app.voice.release(); }, []);

  const end = (outcome: "send" | "discard" | "lock") => {
    press.current = null;
    if (outcome === "send") return sendRecording(app, draftId);
    if (outcome === "lock") return app.voice.release();
    app.voice.hold.value = null;
    void app.voice.cancel(draftId);
  };
  const down = (e: PointerEvent) => {
    e.preventDefault(); // the keyboard, if up, stays up
    if (e.button || press.current || app.voice.busy) return;
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    press.current = { pointer: e.pointerId, x: e.clientX, y: e.clientY, at: e.timeStamp, axis: null };
    app.voice.press(draftId);
  };
  const move = (e: PointerEvent) => {
    const p = press.current;
    if (!p || p.pointer !== e.pointerId || !app.voice.hold.peek()) return;
    const dx = p.x - e.clientX;
    const dy = p.y - e.clientY;
    if (!p.axis && Math.max(dx, dy) > 10) p.axis = dx > dy ? "x" : "y";
    // Back near the start the thumb can choose again.
    if (p.axis && Math.max(Math.abs(dx), Math.abs(dy)) < 8) p.axis = null;
    const left = p.axis === "x" ? Math.max(0, Math.min(1, dx / DISCARD_PX)) : 0;
    const up = p.axis === "y" ? Math.max(0, Math.min(1, dy / LOCK_PX)) : 0;
    app.voice.hold.value = { draftId, left, up };
    if (left === 1) end("discard");
    else if (up === 1) end("lock");
  };
  const up = (e: PointerEvent) => {
    const p = press.current;
    if (!p || p.pointer !== e.pointerId) return;
    end(e.timeStamp - p.at < TAP_MS ? "lock" : "send");
  };
  // The system took the touch (an alert, a call): keep what is being said.
  const lost = (e: PointerEvent) => { if (press.current?.pointer === e.pointerId) end("lock"); };
  return (
    <>
      {held && <HoldRow draftId={draftId} left={held.left} />}
      <button class={`cbtn mic${held ? " held" : ""}`} aria-label="Record voice message"
        style={held ? { transform: `translate(${-held.left * DISCARD_PX * 0.55}px, ${-held.up * LOCK_PX * 0.55}px)` } : undefined}
        onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={lost} onLostPointerCapture={lost}
        onContextMenu={(e) => e.preventDefault()}
        // Without this the tap's click lands on Send, which takes the mic's place.
        onTouchEnd={(e) => e.preventDefault()}
        onClick={(e) => { if (e.detail === 0 && !app.voice.busy) { app.voice.press(draftId); app.voice.release(); } }}>
        {held && <span class="mic-lock" style={{ transform: `translateY(${held.up * 14}px)`, opacity: 1 - held.left }} aria-hidden="true"><IconLock /></span>}
        <span class="mic-face"><IconMic /></span>
      </button>
    </>
  );
}

/** Over the editor while the mic is held: the time, the voice, and the way out to the left. */
function HoldRow({ draftId, left }: { draftId: string; left: number }) {
  const app = useApp();
  const recording = app.voice.phaseFor(draftId) === "recording";
  return (
    <div class={`voice-hold${left > 0.6 ? " discarding" : ""}`} aria-hidden="true">
      <span class="voice-hold-trash"><IconTrash /></span>
      {recording ? <VoiceClock /> : <span class="voice-clock">0:00</span>}
      <Waveform />
      <span class="voice-hold-slide" style={{ opacity: 1 - left }}><IconChevronLeft /></span>
    </div>
  );
}

// ── attachment tray ─────────────────────────────────────────────────

export function AttachmentTray({ draftId }: { draftId: string }) {
  const app = useApp();
  const items = app.attachments.signalFor(draftId).value;
  const importing = app.attachments.importingFor(draftId).value;
  if (app.voice.phaseFor(draftId) !== "idle" || (!items.length && !importing)) return null;
  return (
    <div class="att-tray hscroll" role="list" aria-label="Attachments">
      {items.map((a) => <AttachmentChip key={a.id} item={a} onRemove={() => { app.haptic("light"); app.attachments.remove(draftId, a.id); }} />)}
      {importing > 0 && (
        <div class="att-chip preparing" role="listitem">
          <span class="spinner" />
          <span class="att-size">Preparing…</span>
        </div>
      )}
    </div>
  );
}

function AttachmentChip({ item, onRemove }: { item: ComposerAttachment; onRemove: () => void }) {
  const app = useApp();
  if (item.kind === "voice") {
    app.voiceNotes.rememberItems([item]);
    return (
      <div class="att-chip voice" role="listitem">
        <VoicePlayer id={item.id} />
        <button class="att-remove" aria-label="Discard voice message" onClick={onRemove}><IconClose /></button>
      </div>
    );
  }
  const detail = item.kind === "file"
    ? `${formatBytes(item.sizeBytes)}${item.pageCount ? ` · ${item.pageCount} p` : ""}${item.truncated ? " · truncated" : ""}`
    : formatBytes(item.sizeBytes);
  return (
    <div class="att-chip" role="listitem">
      {item.kind === "image"
        ? <img class="att-thumb" src={`data:${item.mediaType};base64,${item.base64}`} alt="" decoding="async" />
        : <span class="att-thumb att-icon"><IconDoc /></span>}
      <span class="att-text">
        <span class="att-name">{item.name}</span>
        <span class={`att-size${item.kind === "file" && item.truncated ? " warn" : ""}`}>{detail}</span>
      </span>
      <button class="att-remove" aria-label={`Remove ${item.name}`} onClick={onRemove}><IconClose /></button>
    </div>
  );
}

// ── notices ─────────────────────────────────────────────────────────

/** The draft's attachment or voice error (null when none). */
export function mediaError(app: ReturnType<typeof useApp>, draftId: string): string | null {
  const attErr = app.attachments.errorFor(draftId).value;
  const voiceErr = app.voice.errorFor(draftId).value;
  return attErr ?? (voiceErr && voiceErr !== VOICE_TEXT.saved ? voiceErr : null);
}

/** Error label (attachment or voice) and the saved-recording bar, above the island. */
export function ComposerNotice({ draftId }: { draftId: string }) {
  const app = useApp();
  const error = mediaError(app, draftId);
  const clear = () => {
    app.attachments.errorFor(draftId).value = null;
    app.voice.errorFor(draftId).value = null;
  };
  return (
    <>
      {error && (
        <div class="composer-notices">
          <div class="composer-error" role="alert">
            <IconWarning />
            <span class="composer-error-text">{error}</span>
            <button class="composer-error-close" aria-label="Dismiss" onClick={clear}><IconClose /></button>
          </div>
        </div>
      )}
      <SavedRecordingBar draftId={draftId} />
    </>
  );
}

/** A recording that was interrupted, or that came back: send it (or, dictated, make it text), or discard it (PAR-249). */
export function SavedRecordingBar({ draftId }: { draftId: string }) {
  const app = useApp();
  const saved = app.voice.phaseFor(draftId) === "idle" ? app.voice.savedFor(draftId) : undefined;
  const ready = app.client.status.value === "ready";
  if (!saved) return null;
  const message = saved.mode === "message";
  const ms = saved.segments.reduce((n, s) => n + (s.durationMs || 0), 0);
  return (
    <div class="composer-notices">
      <div class="saved-voice" role="group" aria-label="Saved voice recording">
        <span class="saved-voice-text"><IconMic />{VOICE_TEXT.saved}{ms > 0 && <span class="muted"> {formatClock(ms)}</span>}</span>
        <span class="saved-voice-actions">
          <button class="cbtn" aria-label="Discard recording" onClick={() => app.voice.discard(draftId)}><IconTrash /></button>
          <button class="cbtn finish" aria-label={message ? "Send voice message" : "Turn into text"} disabled={!message && !ready}
            onClick={() => (message ? sendRecording(app, draftId) : void app.voice.finish(draftId))}>
            <span class="cbtn-face">{message ? <IconArrowUp /> : <IconCheck />}</span>
          </button>
        </span>
      </div>
    </div>
  );
}

// ── recording strip ─────────────────────────────────────────────────

export function VoiceStrip({ draftId }: { draftId: string }) {
  const app = useApp();
  const phase = app.voice.phaseFor(draftId);
  const message = app.voice.modeFor(draftId) === "message" && phase !== "transcribing";
  const finish = () => (message ? sendRecording(app, draftId) : void app.voice.finish(draftId));
  const done = <button class="cbtn finish" aria-label={message ? "Send voice message" : "Turn into text"} onClick={finish}>
    <span class="cbtn-face">{message ? <IconArrowUp /> : <IconCheck />}</span>
  </button>;
  return (
    <div class={`voice-strip phase-${phase}`} key={phase}>
      <button class="cbtn" aria-label={phase === "transcribing" ? "Cancel transcription" : "Discard recording"} onClick={() => void app.voice.cancel(draftId)}>
        {phase === "transcribing" ? <IconClose /> : <IconTrash />}
      </button>
      {phase === "recording" && (
        <>
          <VoiceClock />
          <Waveform />
          <button class="cbtn" aria-label="Pause recording" onClick={() => void app.voice.pause()}><IconPause /></button>
          {done}
        </>
      )}
      {phase === "paused" && (
        <>
          <span class="voice-label"><VoiceClockText /></span>
          <span class="voice-spacer" />
          <button class="cbtn" aria-label="Resume recording" onClick={() => void app.voice.resume()}><IconMic /></button>
          {done}
        </>
      )}
      {(phase === "permission" || phase === "transcribing") && (
        <>
          <span class="spinner voice-spin" />
          <span class="voice-spacer" />
        </>
      )}
    </div>
  );
}

function VoiceClockText() {
  const app = useApp();
  return <>{formatClock(app.voice.elapsedMs.value)}</>;
}

function VoiceClock() {
  const app = useApp();
  const t = formatClock(app.voice.elapsedMs.value);
  return (
    <span class="voice-clock" role="timer" aria-label="Recording" aria-valuetext={t}>
      <span class="rec-dot" />
      {t}
    </span>
  );
}

/** Measured mic levels: 2pt bars, 3pt gaps, height 2 + level×28, newest on the right. */
function Waveform() {
  const app = useApp();
  const samples = app.voice.samples.value;
  return (
    <div class="waveform" aria-hidden="true">
      {samples.map((l, i) => <span key={i} class={`wf-bar${l > 0.01 ? " on" : ""}`} style={{ height: `${2 + l * 28}px` }} />)}
    </div>
  );
}

// ── composer hooks ──────────────────────────────────────────────────

/** Refocus the editor after a transcript lands in this draft. */
export function useTranscriptFocus(draftId: string, focus: () => void): void {
  const app = useApp();
  const inserted = app.voice.inserted.value;
  const seen = useRef(inserted);
  // The signal fires while the strip still hides the textarea. Wait for
  // the DOM commit, without taking focus from another chat or a sheet.
  useLayoutEffect(() => {
    if (!inserted || inserted === seen.current) return;
    seen.current = inserted;
    if (inserted.draftId === draftId && app.currentDraftId() === draftId && app.ui.page.peek() === "chat"
      && app.appState.peek() === "active" && !hasActiveSheet() && !app.ui.viewerOpen.peek()) focus();
  }, [inserted]);
}

/**
 * Paste from the editor: image files in the clipboard event become
 * attachments; an image-only clipboard (no text) falls back to the shell's
 * `media.clipboardImage` (PAR-242).
 */
export function onComposerPaste(app: ReturnType<typeof useApp>, draftId: string, e: ClipboardEvent): void {
  const data = e.clipboardData;
  if (!data) return;
  const files = [...data.files].filter((f) => f.type.startsWith("image/"));
  const hasText = data.types.includes("text/plain") && !!data.getData("text/plain");
  if (files.length) {
    e.preventDefault();
    void addBrowserFiles(app, draftId, files);
    return;
  }
  if (!hasText && data.types.some((t) => t.startsWith("image/") || t === "Files")) {
    e.preventDefault();
    void app.attachments.import(draftId, "paste");
  }
}

async function addBrowserFiles(app: ReturnType<typeof useApp>, draftId: string, files: File[]): Promise<void> {
  const pending = app.attachments.importingFor(draftId);
  app.attachments.errorFor(draftId).value = null;
  pending.value += 1;
  try {
    const start = app.attachments.get(draftId).length;
    const room = app.attachments.remaining(draftId);
    const added: ComposerAttachment[] = [];
    let error: string | null = files.length > room ? ATTACH_ERRORS.tooMany : null;
    for (const [i, f] of files.slice(0, room).entries()) {
      try {
        // Clipboard files bypass the native picker's image resizing.
        if (f.size > MAX_IMAGE_BYTES) throw new AttachError(ATTACH_ERRORS.imageTooLarge);
        const base64 = await new Promise<string>((resolve, reject) => {
          const r = new FileReader();
          r.onload = () => resolve(String(r.result).replace(/^data:[^,]*,/, ""));
          r.onerror = r.onabort = () => reject(r.error);
          r.readAsDataURL(f);
        });
        added.push(fromMediaFile({ name: f.name, mimeType: f.type, sizeBytes: f.size, base64 }, `Pasted image ${start + i + 1}`));
      } catch (err) {
        error = err instanceof AttachError ? err.message : ATTACH_ERRORS.invalidImage;
      }
    }
    if (added.length > app.attachments.remaining(draftId)) error = ATTACH_ERRORS.tooMany;
    app.attachments.add(draftId, added);
    if (error) app.attachments.errorFor(draftId).value = error;
  } finally {
    pending.value = Math.max(0, pending.value - 1);
  }
}
