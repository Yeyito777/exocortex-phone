/**
 * Composer extension point: feature modules add controls and content to the
 * composer island without editing Composer.tsx.
 *
 *   registerComposerExtension({
 *     id: "media",
 *     Leading: AttachButton,            // left of the editor ("+")
 *     IdleTrailing: MicButton,          // in place of Send while there is no content
 *     Tray: AttachmentTray,             // inside the island, above the editor row
 *     Above: RecordingBar,              // above the island
 *     ReplaceRow: VoiceStrip, replacesRow: (app, id) => …,  // editor row hidden (kept mounted)
 *     contentCount: (app, id) => n,     // attachments count as content (enables Send)
 *     busy: (app, id) => importing,     // Send disabled
 *     error: (app, id) => msg | null,   // shown in the single error label (PAR-186 order)
 *     clearError: (app, id) => …,       // its ✕
 *     onPaste: (app, id, e) => …,
 *     discard: (app, id) => …,          // "Discard unsent draft"
 *   });
 *
 * Components receive `{ draftId, convId, focusEditor }`. Extensions render in
 * `order` (default 100), then registration order.
 */
import { signal } from "@preact/signals";
import type { FunctionComponent } from "preact";
import type { App } from "../../../state/app";

export interface ComposerSlotProps {
  draftId: string;
  convId: string | null;
  /** Focus the (always mounted) editor without scrolling the page. */
  focusEditor(): void;
}

type Slot = FunctionComponent<ComposerSlotProps>;

export interface ComposerExtension {
  id: string;
  order?: number;
  Above?: Slot;
  Tray?: Slot;
  Leading?: Slot;
  IdleTrailing?: Slot;
  ReplaceRow?: Slot;
  replacesRow?(app: App, draftId: string): boolean;
  contentCount?(app: App, draftId: string): number;
  busy?(app: App, draftId: string): boolean;
  error?(app: App, draftId: string): string | null;
  /** The error label's ✕: clear this extension's error. */
  clearError?(app: App, draftId: string): void;
  onPaste?(app: App, draftId: string, e: ClipboardEvent): void;
  /** "Discard unsent draft" (PAR-190): drop this extension's part of the draft. */
  discard?(app: App, draftId: string): void;
}

const registry = signal<readonly ComposerExtension[]>([]);

export function registerComposerExtension(ext: ComposerExtension): void {
  const rest = registry.peek().filter((e) => e.id !== ext.id);
  registry.value = [...rest, ext].map((e, i) => ({ e, i }))
    .sort((a, b) => (a.e.order ?? 100) - (b.e.order ?? 100) || a.i - b.i).map((x) => x.e);
}

/** Registered extensions (reactive). */
export function composerExtensions(): readonly ComposerExtension[] {
  return registry.value;
}

export function extensionContentCount(app: App, draftId: string): number {
  let n = 0;
  for (const e of registry.value) n += e.contentCount?.(app, draftId) ?? 0;
  return n;
}

export function extensionBusy(app: App, draftId: string): boolean {
  return registry.value.some((e) => e.busy?.(app, draftId));
}

export function extensionReplacingRow(app: App, draftId: string): ComposerExtension | null {
  return registry.value.find((e) => e.ReplaceRow && e.replacesRow?.(app, draftId)) ?? null;
}

/** Dismiss the shown error (✕): the composer's own and every extension's. */
export function clearComposerError(app: App, draftId: string): void {
  app.composer.setError(draftId, null);
  for (const e of registry.peek()) e.clearError?.(app, draftId);
}

/** PAR-186 order: the composer's own error first, then extensions in order. */
export function composerError(app: App, draftId: string): string | null {
  const own = app.composer.errors.value.get(draftId);
  if (own) return own;
  for (const e of registry.value) {
    const msg = e.error?.(app, draftId);
    if (msg) return msg;
  }
  return null;
}
