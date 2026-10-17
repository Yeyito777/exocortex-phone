/**
 * Composer state that outlives the composer component: per-draft error labels
 * (PAR-186: failed sends/commands write to their originating draft, PAR-189)
 * and local command notices for drafts that have no transcript yet (PAR-206).
 */
import { signal } from "@preact/signals";

export interface DraftNotice {
  id: number;
  text: string;
  level: "info" | "warning" | "error";
}

export class ComposerStore {
  /** Error label per draft id (a conversation id or `new[.folder]`). */
  readonly errors = signal<ReadonlyMap<string, string>>(new Map());
  /** Command notices shown in a new chat's empty state, per draft id. */
  readonly notices = signal<ReadonlyMap<string, readonly DraftNotice[]>>(new Map());
  /** Draft ids with a submission in flight. */
  readonly submitting = signal<ReadonlySet<string>>(new Set());
  private seq = 0;
  private lastNoticeAt = 0;

  setError(draftId: string, message: string | null): void {
    const cur = this.errors.value.get(draftId) ?? null;
    if (cur === message) return;
    const next = new Map(this.errors.value);
    if (message) next.set(draftId, message); else next.delete(draftId);
    this.errors.value = next;
  }

  error(draftId: string): string | null {
    return this.errors.value.get(draftId) ?? null;
  }

  addNotice(draftId: string, text: string, level: DraftNotice["level"] = "info"): void {
    const next = new Map(this.notices.value);
    // A new command's results replace the previous ones (a draft has no transcript
    // to scroll); notices of the same submission stack.
    const now = Date.now();
    const keep = now - this.lastNoticeAt < 1500 ? (next.get(draftId) ?? []).slice(-2) : [];
    this.lastNoticeAt = now;
    next.set(draftId, [...keep, { id: ++this.seq, text, level }]);
    this.notices.value = next;
  }

  dismissNotice(draftId: string, id?: number): void {
    const list = this.notices.value.get(draftId);
    if (!list) return;
    const next = new Map(this.notices.value);
    const rest = id === undefined ? [] : list.filter((n) => n.id !== id);
    if (rest.length) next.set(draftId, rest); else next.delete(draftId);
    this.notices.value = next;
  }

  setSubmitting(draftId: string, on: boolean): void {
    const has = this.submitting.value.has(draftId);
    if (has === on) return;
    const next = new Set(this.submitting.value);
    if (on) next.add(draftId); else next.delete(draftId);
    this.submitting.value = next;
  }
}
