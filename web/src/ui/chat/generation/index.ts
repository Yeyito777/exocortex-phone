/** Header/menu hooks for the model inspector and draft actions (§9, §13). */
import type { App } from "../../../state/app";
import type { ResolvedGeneration } from "../../../state/generation";
import { modelInfo } from "../../../state/models";
import type { SheetAction } from "../../overlay/overlay";
import { confirmAction } from "../../overlay/overlay";
import { composerExtensions, extensionContentCount } from "../composer/slots";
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
  const empty = !app.drafts.get(draftId) && extensionContentCount(app, draftId) === 0;
  return {
    label: "Discard unsent draft",
    destructive: true,
    disabled: empty || app.composer.submitting.value.has(draftId),
    run: () => confirmAction({
      title: "Discard this chat’s unsent text and attachments?",
      confirm: "Discard draft",
      run: () => {
        if (app.composer.submitting.value.has(draftId)) return;
        app.drafts.clear(draftId);
        app.composer.setError(draftId, null);
        for (const x of composerExtensions()) x.discard?.(app, draftId);
        app.haptic("medium");
      },
    }),
  };
}
