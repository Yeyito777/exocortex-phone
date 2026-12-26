/**
 * Optimistic sidebar edits (pin, mark, mute, rename, move, delete) shown before
 * the daemon answers. Each edit records the fields it expects per item; the
 * store projects unsettled edits over every authoritative update so unrelated
 * traffic cannot flicker them back (tui/src/sidebar/pendingmoves.ts).
 *
 * An edit settles when the authoritative state shows it, or when the daemon's
 * own answer for those items arrives (`answeredBy`; its values then win). It is
 * dropped on rejection, on a failed verification, or after a 10 s TTL.
 */
import type { ConversationSummary, Event, FolderSummary } from "../daemon/types";
import type { ItemKey } from "./sidebar-model";

export const PENDING_TTL_MS = 10_000;

export interface ExpectedFields {
  sortOrder?: number;
  parentId?: string | null;
  pinned?: boolean;
  marked?: boolean;
  muted?: boolean;
  title?: string;
  /** The item is gone (deleted). */
  removed?: true;
}

export interface PendingEdit {
  id: string;
  label: string;
  expected: Map<ItemKey, ExpectedFields>;
  /** The daemon's answer for this edit (values may differ from the projection). */
  answeredBy?: (e: Event) => boolean;
  acknowledged: boolean;
  expiresAt: number;
}

type AnyItem = ConversationSummary | FolderSummary;

function matches(item: AnyItem | undefined, f: ExpectedFields, isConv: boolean): boolean {
  if (f.removed) return !item;
  if (!item) return false;
  if (f.sortOrder !== undefined && item.sortOrder !== f.sortOrder) return false;
  if (f.pinned !== undefined && item.pinned !== f.pinned) return false;
  if (f.muted !== undefined && (item.muted === true) !== f.muted) return false;
  if (isConv) {
    const c = item as ConversationSummary;
    if (f.parentId !== undefined && (c.folderId ?? null) !== f.parentId) return false;
    if (f.marked !== undefined && c.marked !== f.marked) return false;
    if (f.title !== undefined && c.title !== f.title) return false;
  } else {
    const fo = item as FolderSummary;
    if (f.parentId !== undefined && (fo.parentId ?? null) !== f.parentId) return false;
    if (f.title !== undefined && fo.name !== f.title) return false;
  }
  return true;
}

function applyFields<T extends AnyItem>(item: T, f: ExpectedFields, isConv: boolean): T {
  const next: Record<string, unknown> = { ...item };
  if (f.sortOrder !== undefined) next.sortOrder = f.sortOrder;
  if (f.pinned !== undefined) next.pinned = f.pinned;
  if (f.muted !== undefined) next.muted = f.muted;
  if (isConv) {
    if (f.parentId !== undefined) next.folderId = f.parentId;
    if (f.marked !== undefined) next.marked = f.marked;
    if (f.title !== undefined) next.title = f.title;
  } else {
    if (f.parentId !== undefined) next.parentId = f.parentId;
    if (f.title !== undefined) next.name = f.title;
  }
  return next as T;
}

export class PendingEdits {
  private edits: PendingEdit[] = [];
  private seq = 0;
  /** Overlay results per (edit, source object) so re-projection keeps identities. */
  private memo = new WeakMap<object, { sig: string; out: AnyItem }>();

  constructor(private readonly now: () => number = Date.now) {}

  get size(): number {
    return this.edits.length;
  }

  add(edit: Omit<PendingEdit, "id" | "acknowledged" | "expiresAt"> & { id?: string }): PendingEdit {
    this.prune();
    const e: PendingEdit = { ...edit, id: edit.id ?? `edit-${++this.seq}`, acknowledged: false, expiresAt: this.now() + PENDING_TTL_MS };
    this.edits.push(e);
    return e;
  }

  get(id: string): PendingEdit | undefined {
    return this.edits.find((e) => e.id === id);
  }

  /** Settled (shown by the daemon) or already gone from the queue after settling. */
  isSettled(id: string): boolean {
    const e = this.get(id);
    return !e || e.acknowledged;
  }

  /** Forget an edit (rejected / failed verification). Later edits stay. */
  drop(id: string): boolean {
    const n = this.edits.length;
    this.edits = this.edits.filter((e) => e.id !== id);
    return this.edits.length !== n;
  }

  /** Drop everything (e.g. after a refresh the daemon is the truth again). */
  clear(): void {
    this.edits = [];
  }

  /** A rapid reversal can match the original state before the first edit
   * has arrived. Settle writes to each field in order, independently of
   * unrelated edits on the same row. */
  private settle(confirmed: (edit: PendingEdit) => boolean): void {
    if (this.edits.length === 1) {
      const edit = this.edits[0]!;
      if (!edit.acknowledged && confirmed(edit)) edit.acknowledged = true;
      return;
    }
    const waiting = new Map<ItemKey, ExpectedFields>();
    for (const edit of this.edits) {
      if (edit.acknowledged) continue;
      const blocked = [...edit.expected].some(([key, fields]) => {
        const earlier = waiting.get(key);
        return earlier && Object.keys(fields).some((name) => name in earlier);
      });
      if (!blocked && confirmed(edit)) edit.acknowledged = true;
      else for (const [key, fields] of edit.expected) waiting.set(key, { ...waiting.get(key), ...fields });
    }
  }

  /** Mark edits answered by `e` (call after the authoritative state applied it). */
  observeEvent(e: Event): void {
    this.settle((edit) => !!edit.answeredBy?.(e));
  }

  /** Mark edits the authoritative state already shows. */
  observeState(convs: ReadonlyMap<string, ConversationSummary>, folders: ReadonlyMap<string, FolderSummary>): void {
    this.settle((edit) => {
      for (const [key, f] of edit.expected) {
        const isConv = key.startsWith("c:");
        const id = key.slice(2);
        if (!matches(isConv ? convs.get(id) : folders.get(id), f, isConv)) return false;
      }
      return true;
    });
  }

  prune(): boolean {
    const now = this.now();
    const n = this.edits.length;
    this.edits = this.edits.filter((e) => e.expiresAt > now);
    // Once every earlier edit is settled, the later ones carry the final state.
    while (this.edits[0]?.acknowledged) this.edits.shift();
    return this.edits.length !== n;
  }

  /** Authoritative maps with every unsettled edit projected on top (same maps when none). */
  overlay(
    convs: ReadonlyMap<string, ConversationSummary>,
    folders: ReadonlyMap<string, FolderSummary>,
  ): { conversations: ReadonlyMap<string, ConversationSummary>; folders: ReadonlyMap<string, FolderSummary> } {
    this.prune();
    const live = this.edits.filter((e) => !e.acknowledged);
    if (!live.length) return { conversations: convs, folders };
    let c: Map<string, ConversationSummary> | null = null;
    let f: Map<string, FolderSummary> | null = null;
    // Merge each item's expectations in edit order (later edits win).
    const merged = new Map<ItemKey, ExpectedFields>();
    for (const edit of live) for (const [key, fields] of edit.expected) merged.set(key, { ...merged.get(key), ...fields });
    for (const [key, fields] of merged) {
      const isConv = key.startsWith("c:");
      const id = key.slice(2);
      const src = isConv ? (c ?? convs).get(id) : (f ?? folders).get(id);
      if (!src) continue;
      if (isConv) c ??= new Map(convs);
      else f ??= new Map(folders);
      if (fields.removed) {
        (isConv ? c! : f!).delete(id);
        continue;
      }
      const sig = JSON.stringify(fields);
      const hit = this.memo.get(src);
      const out = hit && hit.sig === sig ? hit.out : applyFields(src, fields, isConv);
      if (out !== hit?.out) this.memo.set(src, { sig, out });
      if (isConv) c!.set(id, out as ConversationSummary);
      else f!.set(id, out as FolderSummary);
    }
    return { conversations: c ?? convs, folders: f ?? folders };
  }
}
