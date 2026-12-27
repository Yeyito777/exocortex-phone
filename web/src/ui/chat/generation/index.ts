/** Header/menu hooks for the model inspector and draft actions (§9, §13). */
import type { App } from "../../../state/app";
import type { ResolvedGeneration } from "../../../state/generation";
import { modelInfo } from "../../../state/models";
import type { SheetAction } from "../../overlay/overlay";
import { confirmAction } from "../../overlay/overlay";
import { composerExtensions, extensionBusy, extensionContentCount } from "../composer/slots";
import { lazy, openLazy } from "../../lazy";

const sheet = lazy(() => import("./GenerationSheet"));

/** The model/effort/speed inspector (a lazy chunk). */
export function openGenerationSheet(app: App, convId: string | null, draftId: string): void {
  openLazy(sheet, (m) => m.openGenerationSheet(app, convId, draftId));
}

/** "Opus 5.5 · high · fast": the catalog label, else the raw id (PAR-279). */
export function generationLabel(app: App, g: ResolvedGeneration, opts: { effort?: boolean } = {}): string {
  if (!g.model) return "Daemon default";
  const label = modelInfo(app.daemon.providers.value, g.provider, g.model)?.label ?? g.model;
  if (opts.effort === false) return label;
  return `${label}${g.effort ? ` · ${g.effort}` : ""}${g.fastMode === "ultrafast" ? " · ultrafast" : g.fastMode ? " · fast" : ""}`;
}

export function modelMenuAction(app: App, convId: string | null, draftId: string): SheetAction {
  return { label: "Model, effort & speed…", detail: generationLabel(app, app.generation.resolve(convId, draftId)), run: () => openGenerationSheet(app, convId, draftId) };
}

/** PAR-190: discard the draft's text and attachments (attachments via composer extensions). */
export function discardDraftAction(app: App, draftId: string): SheetAction {
  const text = app.drafts.get(draftId);
  const attachments = app.attachments.signalFor(draftId);
  const files = attachments.peek();
  const recording = app.voice.savedFor(draftId);
  const busy = () => app.composer.submitting.peek().has(draftId) || extensionBusy(app, draftId);
  const empty = !text && extensionContentCount(app, draftId) === 0;
  return {
    label: "Discard unsent draft",
    destructive: true,
    disabled: empty || busy(),
    run: () => confirmAction({
      title: "Discard this chat’s unsent text and attachments?",
      confirm: "Discard draft",
      run: () => {
        // The menu and confirmation can outlive an import, a recording,
        // a late send refusal or even the chat they were opened from.
        if (busy() || app.currentDraftId() !== draftId || app.drafts.get(draftId) !== text
          || attachments.peek() !== files || app.voice.savedFor(draftId) !== recording) {
          app.ui.toast("Draft changed. Review it before discarding.", "warning");
          return;
        }
        app.drafts.clear(draftId);
        app.composer.setError(draftId, null);
        for (const x of composerExtensions()) x.discard?.(app, draftId);
        app.haptic("medium");
      },
    }),
  };
}
