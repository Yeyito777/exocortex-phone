/**
 * The attachments + voice composer extension in the shape of feat/composer's
 * `registerComposerExtension` (ui/chat/composer/slots.ts); Composer.tsx
 * registers it:
 *
 *   registerComposerExtension(MEDIA_COMPOSER_EXTENSION);
 */
import type { App } from "../../state/app";
import { AttachButton, AttachmentTray, MicButton, SavedRecordingBar, VoiceStrip, mediaError, onComposerPaste, useTranscriptFocus } from "./ComposerMedia";

interface SlotProps { draftId: string; convId: string | null; focusEditor(): void }

/** Tray slot: the chips, plus refocusing the editor after a transcript lands. */
function TraySlot({ draftId, focusEditor }: SlotProps) {
  useTranscriptFocus(draftId, focusEditor);
  return <AttachmentTray draftId={draftId} />;
}

export const MEDIA_COMPOSER_EXTENSION = {
  id: "media",
  Above: SavedRecordingBar,
  Tray: TraySlot,
  Leading: AttachButton,
  IdleTrailing: MicButton,
  ReplaceRow: VoiceStrip,
  // A held mic needs its button to stay where it is.
  replacesRow: (app: App, draftId: string) => app.voice.phaseFor(draftId) !== "idle" && app.voice.hold.value?.draftId !== draftId,
  contentCount: (app: App, draftId: string) => app.attachments.signalFor(draftId).value.length,
  busy: (app: App, draftId: string) => app.attachments.importingFor(draftId).value > 0 || app.voice.phaseFor(draftId) !== "idle",
  error: (app: App, draftId: string) => mediaError(app, draftId),
  clearError: (app: App, draftId: string) => {
    app.attachments.errorFor(draftId).value = null;
    app.voice.errorFor(draftId).value = null;
  },
  onPaste: (app: App, draftId: string, e: ClipboardEvent) => onComposerPaste(app, draftId, e),
  discard: (app: App, draftId: string) => {
    app.attachments.clear(draftId);
    void app.voice.cancel(draftId);
    app.voice.discard(draftId);
  },
};
