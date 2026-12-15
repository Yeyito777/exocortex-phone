import type { ConversationSummary, FolderSummary, QueuedMessageInfo } from "../daemon/types";
import { addToFolderActivity, conversationActivity, emptyFolderActivity, type ConvActivity, type FolderActivity } from "./sidebar-model";

type Queue = ReadonlyMap<string, QueuedMessageInfo[]>;
interface Snapshot {
  conversations: ReadonlyMap<string, ConversationSummary>;
  tree: ReadonlyMap<string, FolderSummary>;
  queue: Queue;
  local: string | null;
  rows: Map<string, ConvActivity>;
  folders: Map<string, FolderActivity>;
  totals: { streaming: number; unread: number; messages: number };
}

function sameCounts<T extends object>(a: T, b: T): boolean {
  for (const key in a) if (a[key] !== b[key]) return false;
  return true;
}

/**
 * One lazy derivation for badges, folder dots and app totals. A batch may
 * contain several summary, queue and local-stream changes before the next read.
 * Subtract each affected chat's previous contribution once, then add its final
 * state. Maps and counts already handed to consumers remain immutable.
 */
export class ActivityIndex {
  private previous?: Snapshot;
  private readonly dirty = new Set<string>();
  private readonly warnings = new Map<string, number>();

  change(id: string): void { this.dirty.add(id); }
  reset(): void {
    this.previous = undefined;
    this.dirty.clear();
    this.warnings.clear();
  }

  read(
    conversations: ReadonlyMap<string, ConversationSummary>, tree: ReadonlyMap<string, FolderSummary>,
    muted: ReadonlySet<string>, queue: Queue, local: string | null,
  ): Snapshot {
    if (this.previous?.tree !== tree) this.reset(); // ancestry or inherited mute
    const prev = this.previous;
    if (prev && prev.queue !== queue) {
      for (const id of prev.queue.keys()) this.change(id);
      for (const id of queue.keys()) this.change(id);
    }
    if (prev && prev.local !== local) {
      if (prev.local) this.change(prev.local);
      if (local) this.change(local);
    }

    let rows = prev?.rows ?? new Map<string, ConvActivity>();
    let folders = prev?.folders ?? new Map<string, FolderActivity>();
    if (!prev) for (const id of tree.keys()) folders.set(id, emptyFolderActivity());
    const totals = prev ? { ...prev.totals } : { streaming: 0, unread: 0, messages: 0 };
    const touched = new Map<string, FolderActivity>();

    const contribute = (c: ConversationSummary, a: ConvActivity, q: Queue, live: string | null, direction: 1 | -1) => {
      if (a.kind === "streaming") totals.streaming += direction;
      if (a.kind === "unread") totals.unread += direction;
      totals.messages += direction * a.messages;
      let fid = c.folderId;
      if (!fid) return;
      const seen = new Set<string>();
      while (fid && !seen.has(fid)) {
        seen.add(fid);
        let agg = touched.get(fid) ?? folders.get(fid);
        if (!agg) break;
        if (prev && agg === prev.folders.get(fid)) {
          agg = { ...agg };
          touched.set(fid, agg);
        }
        this.warnings.set(fid, addToFolderActivity(agg, c, q.get(c.id) ?? [], c.id === live, a, direction, this.warnings.get(fid) ?? 0));
        fid = tree.get(fid)?.parentId;
      }
    };

    for (const id of prev ? this.dirty : conversations.keys()) {
      const old = prev?.conversations.get(id), c = conversations.get(id);
      const before = prev?.rows.get(id);
      const after = c && conversationActivity(c, queue.get(id) ?? [], id === local, !!c.folderId && muted.has(c.folderId));
      if (prev && old && before) contribute(old, before, prev.queue, prev.local, -1);
      if (c && after) contribute(c, after, queue, local, 1);
      if (before && after && sameCounts(before, after)) continue;
      if (prev && rows === prev.rows) rows = new Map(rows);
      if (after) rows.set(id, after);
      else rows.delete(id);
    }
    this.dirty.clear();
    if (prev) {
      for (const [id, a] of touched) {
        if (sameCounts(a, prev.folders.get(id)!)) continue;
        if (folders === prev.folders) folders = new Map(folders);
        folders.set(id, a);
      }
    }
    const stableTotals = prev && sameCounts(prev.totals, totals) ? prev.totals : totals;
    return this.previous = { conversations, tree, queue, local, rows, folders, totals: stableTotals };
  }
}
