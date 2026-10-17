/**
 * Per-chat composer drafts, persisted (debounced) under `drafts/<id>`.
 * Draft ids: a conversation id, or `new` / `new.<folderId>` for an unsent new chat.
 */
import { signal, type Signal } from "@preact/signals";
import { keySegment, type Persist } from "./persist";

export interface Draft {
  text: string;
  updatedAt: number;
}

export const NEW_DRAFT = "new";
export function newDraftId(folderId: string | null | undefined): string {
  return folderId ? `${NEW_DRAFT}.${folderId}` : NEW_DRAFT;
}

const SAVE_DELAY_MS = 500;

export class DraftStore {
  private readonly drafts = new Map<string, Signal<string>>();
  private loaded = false;
  /** Saved drafts could not be read (PAR-188): edits stay in memory, the stored files are never overwritten. */
  readonly loadError = signal<string | null>(null);
  private readonly dirty = new Set<string>();

  constructor(private readonly persist: Persist) {}

  /** Load every stored draft (cold start). Typing before this resolves is never overwritten. */
  async load(): Promise<void> {
    let values: Record<string, unknown>;
    try {
      const keys = await this.persist.list("drafts/");
      values = await this.persist.getManyJSON(keys);
    } catch (err) {
      this.loadError.value = `Saved drafts could not be read. They have not been changed; new edits stay in memory. Retry when this iPhone is unlocked. (${err instanceof Error ? err.message : String(err)})`;
      return;
    }
    this.loadError.value = null;
    for (const [key, value] of Object.entries(values)) {
      const d = value as Partial<Draft>;
      if (typeof d?.text !== "string") continue;
      const id = key.slice("drafts/".length);
      const s = this.signalFor(id);
      // If the user already typed, keep the saved text first rather than silently dropping it.
      if (!s.value) s.value = d.text;
      else if (s.value !== d.text && !s.value.startsWith(d.text)) s.value = `${d.text}\n${s.value}`;
    }
    this.loaded = true;
    // Edits made while storage was unreadable are written now (merged above).
    for (const id of this.dirty) this.schedule(id);
    this.dirty.clear();
  }

  get isLoaded(): boolean {
    return this.loaded;
  }

  /** Reactive draft text for an id. */
  signalFor(id: string): Signal<string> {
    let s = this.drafts.get(id);
    if (!s) this.drafts.set(id, (s = signal("")));
    return s;
  }

  get(id: string): string {
    return this.drafts.get(id)?.value ?? "";
  }

  set(id: string, text: string): void {
    const s = this.signalFor(id);
    if (s.value === text) return;
    s.value = text;
    if (this.loadError.peek()) this.dirty.add(id);
    else this.schedule(id);
  }

  private schedule(id: string): void {
    this.persist.schedule(`drafts/${keySegment(id)}`, SAVE_DELAY_MS, () => {
      const v = this.get(id);
      return v ? ({ text: v, updatedAt: Date.now() } satisfies Draft) : null;
    });
  }

  clear(id: string): void {
    this.set(id, "");
  }

  /** Move a new-chat draft onto the conversation it became. */
  move(from: string, to: string): void {
    const text = this.get(from);
    if (!text) return;
    this.set(to, text);
    this.clear(from);
  }
}
