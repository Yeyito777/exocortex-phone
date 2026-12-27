/**
 * Composer slots for attachments and voice (PAR-237…249):
 *
 *   <ComposerNotice>   error label + saved-recording bar above the island
 *   <AttachmentTray>   chips inside the island (hidden while recording)
 *   <AttachButton>     leading "+" (photos, camera, files, paste image, voice)
 *   <MicButton>        trailing mic when the draft is empty
 *   <VoiceStrip>       replaces the editor row while recording/transcribing (48pt)
 *
 * Every action captures the draft id it started from, so imports and
 * transcripts land there even after the user switched chats (PAR-189).
 */
import { useLayoutEffect, useRef } from "preact/hooks";
import { ATTACH_ERRORS, AttachError, fromMediaFile, MAX_ATTACHMENTS, MAX_IMAGE_BYTES, type ComposerAttachment } from "../../state/attachments";
import { VOICE_TEXT } from "../../state/voice";
import { useApp } from "../context";
import { IconCamera, IconCheck, IconClose, IconDoc, IconMic, IconPaste, IconPause, IconPhoto, IconPlay, IconPlus, IconWarning } from "../icons";
import { hasActiveSheet, openActionSheet } from "../overlay/overlay";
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
      title: "Add attachment or voice",
      ...(full ? { message: `You can attach up to ${MAX_ATTACHMENTS} items to one message.` } : {}),
      actions: [
        { label: "Photo library", icon: <IconPhoto />, disabled: full, run: run("photos") },
        { label: "Take photo", icon: <IconCamera />, disabled: full, run: run("camera") },
        { label: "Browse files", detail: "PDF or text, up to 120,000 characters", icon: <IconDoc />, disabled: full, run: run("files") },
        { label: "Paste image", icon: <IconPaste />, disabled: full, run: run("paste") },
        { label: "Record voice", icon: <IconMic />, run: () => void app.voice.start(draftId) },
      ],
    });
  };
  return (
    <button class="cbtn attach" aria-label="Add attachment or voice" onPointerDown={(e) => e.preventDefault()} onClick={open}>
      <IconPlus />
    </button>
  );
}

export function MicButton({ draftId }: { draftId: string }) {
  const app = useApp();
  return (
    <button class="cbtn mic" aria-label="Record voice message" onPointerDown={(e) => e.preventDefault()} onClick={() => void app.voice.start(draftId)}>
      <IconMic />
    </button>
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

/** "A saved voice recording is available to retry." with Retry voice / Discard recording (PAR-249). */
export function SavedRecordingBar({ draftId }: { draftId: string }) {
  const app = useApp();
  const saved = app.voice.phaseFor(draftId) === "idle" ? app.voice.savedFor(draftId) : undefined;
  const ready = app.client.status.value === "ready";
  if (!saved) return null;
  return (
    <div class="composer-notices">
      <div class="saved-voice" role="group" aria-label="Saved voice recording">
        <span class="saved-voice-text">{VOICE_TEXT.saved}</span>
        <span class="saved-voice-actions">
          <button class="btn secondary" disabled={!ready} onClick={() => void app.voice.finish(draftId)}>Retry voice</button>
          <button class="btn destructive" onClick={() => app.voice.discard(draftId)}>Discard recording</button>
        </span>
      </div>
    </div>
  );
}

// ── recording strip ─────────────────────────────────────────────────

export function VoiceStrip({ draftId }: { draftId: string }) {
  const app = useApp();
  const phase = app.voice.phaseFor(draftId);
  const finish = () => void app.voice.finish(draftId);
  return (
    <div class={`voice-strip phase-${phase}`} key={phase}>
      <button class="cbtn" aria-label={phase === "transcribing" ? "Cancel transcription" : "Cancel recording"} onClick={() => void app.voice.cancel(draftId)}>
        <IconClose />
      </button>
      {phase === "recording" && (
        <>
          <VoiceClock />
          <Waveform />
          <button class="cbtn" aria-label="Pause recording" onClick={() => void app.voice.pause()}><IconPause /></button>
          <button class="cbtn finish" aria-label="Finish recording and transcribe" onClick={finish}><IconCheck /></button>
        </>
      )}
      {phase === "paused" && (
        <>
          <span class="voice-label">Paused · <VoiceClockText /></span>
          <span class="voice-spacer" />
          <button class="cbtn" aria-label="Resume recording" onClick={() => void app.voice.resume()}><IconPlay /></button>
          <button class="cbtn finish" aria-label="Transcribe saved recording" onClick={finish}><IconCheck /></button>
        </>
      )}
      {(phase === "permission" || phase === "transcribing") && (
        <>
          <span class="spinner voice-spin" />
          <span class="voice-label muted">{phase === "transcribing" ? "Transcribing…" : "Microphone…"}</span>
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
