/**
 * Next-message suggestion chip (PAR-401), above the composer island: the
 * daemon's predicted next message, shown while the draft is empty and the
 * chat is idle. Tapping it puts the text in the draft to edit or send; it is
 * never sent by itself. Typing anything hides it.
 */
import { useApp } from "../../context";
import { IconSparkle } from "../../icons";
import type { App } from "../../../state/app";
import type { ComposerSlotProps } from "./slots";

export function visibleSuggestion(app: App, draftId: string, convId: string | null): string | null {
  if (!convId || draftId !== convId) return null;
  const text = app.suggestions.for(convId);
  if (!text || app.drafts.signalFor(draftId).value !== "") return null;
  if (app.attachments.signalFor(draftId).value.length || app.voice.phaseFor(draftId) !== "idle") return null;
  return app.isStreaming(convId) ? null : text;
}

function SuggestionChip({ draftId, convId, focusEditor }: ComposerSlotProps) {
  const app = useApp();
  const text = visibleSuggestion(app, draftId, convId);
  if (!text) return null;
  const accept = () => {
    app.haptic("selection");
    app.drafts.set(draftId, text);
    focusEditor();
  };
  return (
    <div class="composer-notices">
      <button class="suggestion-chip" aria-label={`Use suggested message: ${text}`} onPointerDown={(e) => e.preventDefault()} onClick={accept}>
        <IconSparkle />
        <span class="suggestion-text">{text}</span>
      </button>
    </div>
  );
}

export const SUGGESTION_COMPOSER_EXTENSION = { id: "suggestion", order: 200, Above: SuggestionChip };
