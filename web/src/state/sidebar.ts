/**
 * Sidebar: normalised conversations + folders, the folder tree, activity
 * (streaming / waiting / unread, aggregated up folders exactly like the TUI
 * sidebar) and the flat row list the virtualised sidebar renders.
 *
 * Two layers: the authoritative maps (`authConversations` / `authFolders`, what
 * the daemon last said, plus rows of chats being created) and the displayed
 * maps (`conversations` / `folders`) = authoritative + unsettled optimistic
 * edits (`pending`, see sidebar-pending.ts). Views read the displayed maps; the
 * on-device cache stores the authoritative ones.
 */
import { batch, computed, signal, type ReadonlySignal } from "@preact/signals";
import type { ConversationSummary, Event, FolderSummary, QueuedMessageInfo, SidebarItemRef } from "../daemon/types";
import {
  compareSidebarOrder,
  convKey,
  emptyFolderActivity,
  folderKey,
  searchTitle,
  type ConvActivity,
  type FolderActivity,
  type ItemKey,
} from "./sidebar-model";
import { ActivityIndex } from "./sidebar-activity";
import { PendingEdits } from "./sidebar-pending";

export { conversationActivity } from "./sidebar-model";
export type { ActivityKind, ConvActivity, FolderActivity } from "./sidebar-model";

export type SidebarItem =
  | { type: "folder"; id: string; folder: FolderSummary }
  | { type: "conversation"; id: string; pinned: boolean; sortOrder: number };

export type SidebarRow =
  | { kind: "header"; key: string; label: string; count?: number }
  | { kind: "divider"; key: string; depth: number }
  | { kind: "folder"; key: string; folder: FolderSummary; depth: number; open: boolean }
  | { kind: "conv"; key: string; id: string; depth: number };

function itemPinned(i: SidebarItem): boolean {
  return i.type === "folder" ? i.folder.pinned : i.pinned;
}

function compareItems(a: SidebarItem, b: SidebarItem): number {
  const pa = itemPinned(a);
  const pb = itemPinned(b);
  if (pa !== pb) return pa ? -1 : 1;
  const oa = a.type === "folder" ? a.folder.sortOrder : a.sortOrder;
  const ob = b.type === "folder" ? b.folder.sortOrder : b.sortOrder;
  if (oa !== ob) return oa - ob;
  if (a.type !== b.type) return a.type === "conversation" ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function mutedFolderIds(folders: ReadonlyMap<string, FolderSummary>): Set<string> {
  const out = new Set<string>();
  const isMuted = (id: string | null, depth = 0): boolean => {
    if (!id || depth > 64) return false;
    const f = folders.get(id);
    if (!f) return false;
    return !!f.muted || isMuted(f.parentId, depth + 1);
  };
  for (const id of folders.keys()) if (isMuted(id)) out.add(id);
  return out;
}

/** Search hits are capped (the list is virtualised, but sorting thousands per keystroke is wasted work). */
const SEARCH_LIMIT = 500;

export class SidebarStore {
  /** What the daemon last said (plus optimistic new-chat rows). */
  readonly authConversations = signal<ReadonlyMap<string, ConversationSummary>>(new Map());
  readonly authFolders = signal<ReadonlyMap<string, FolderSummary>>(new Map());
  /** Displayed: authoritative + unsettled optimistic edits. */
  readonly conversations = signal<ReadonlyMap<string, ConversationSummary>>(new Map());
  readonly folders = signal<ReadonlyMap<string, FolderSummary>>(new Map());
  readonly pending = new PendingEdits();
  /** Bumps on structural (non-live) sidebar changes: placement, titles, flags, membership. */
  readonly structureRev = signal(0);
  // Layout depends only on membership/placement. Rows resolve live content by id.
  private readonly layoutRev = signal(0);
  private readonly titleRev = signal(0);
  private readonly index = new ActivityIndex();
  private projected = false;
  /** An authoritative list arrived from the daemon this session. */
  readonly loaded = signal(false);
  readonly fromCache = signal(false);
  /**
   * Folder totals saved with the first-paint cache, which holds only the rows
   * the sidebar shows at once: shown until a whole list (stored or live) is in.
   */
  readonly firstPageCounts = signal<Record<string, number> | null>(null);
  readonly cachedFolderActivity = signal<ReadonlyMap<string, FolderActivity> | null>(null);
  readonly search = signal("");
  readonly expanded = signal<ReadonlySet<string>>(new Set());
  /** Global daemon queue (queue_updated), shared with the chat view. */
  readonly queue = signal<readonly QueuedMessageInfo[]>([]);
  private readonly optimisticQueue = new Set<string>();
  /** New chats shown before the daemon created them; they survive lists that predate them. */
  private readonly optimisticConvs = new Set<string>();
  private ttlTimer: ReturnType<typeof setTimeout> | null = null;

  /** Show a queued message before the daemon confirms it. */
  addOptimisticQueue(entry: QueuedMessageInfo): void {
    this.optimisticQueue.add(entry.id);
    this.queue.value = [...this.queue.value, entry];
  }

  /** A queued entry the daemon has not confirmed yet (reactive: reads `queue`). */
  isOptimisticQueued(queueId: string): boolean {
    void this.queue.value;
    return this.optimisticQueue.has(queueId);
  }

  removeQueued(queueId: string): void {
    this.optimisticQueue.delete(queueId);
    this.queue.value = this.queue.value.filter((q) => q.id !== queueId);
  }

  /** Drop optimistic queue shadows of a conversation that disappeared (PAR-080). */
  removeQueuedFor(convId: string): void {
    const drop = this.queue.peek().filter((q) => q.convId === convId && this.optimisticQueue.has(q.id));
    if (!drop.length) return;
    for (const q of drop) this.optimisticQueue.delete(q.id);
    this.queue.value = this.queue.peek().filter((q) => !drop.includes(q));
  }

  /** Conversation with a local live turn the daemon summary may not reflect yet. */
  readonly localStreaming = signal<string | null>(null);

  readonly queueByConv: ReadonlySignal<ReadonlyMap<string, QueuedMessageInfo[]>>;
  readonly children: ReadonlySignal<ReadonlyMap<string | null, SidebarItem[]>>;
  readonly activity: ReadonlySignal<ReadonlyMap<string, ConvActivity>>;
  readonly folderActivity: ReadonlySignal<ReadonlyMap<string, FolderActivity>>;
  /** Folders muted by themselves or an ancestor. */
  readonly mutedFolders: ReadonlySignal<ReadonlySet<string>>;
  readonly rows: ReadonlySignal<SidebarRow[]>;
  /** Number of matches of the active search (null when not searching). */
  readonly searchCount: ReadonlySignal<number | null>;
  /**
   * Number of streaming conversations / unread ones, and his unread messages
   * over unmuted conversations (the app icon badge).
   */
  readonly totals: ReadonlySignal<{ streaming: number; unread: number; messages: number }>;

  constructor() {
    this.queueByConv = computed(() => {
      const m = new Map<string, QueuedMessageInfo[]>();
      for (const q of this.queue.value) {
        const list = m.get(q.convId);
        if (list) list.push(q);
        else m.set(q.convId, [q]);
      }
      return m;
    });

    this.children = computed(() => {
      const byParent = new Map<string | null, SidebarItem[]>();
      const folders = this.folders.value;
      const push = (parent: string | null | undefined, item: SidebarItem) => {
        const key = parent && folders.has(parent) ? parent : null;
        const list = byParent.get(key);
        if (list) list.push(item);
        else byParent.set(key, [item]);
      };
      for (const f of folders.values()) push(f.parentId, { type: "folder", id: f.id, folder: f });
      void this.layoutRev.value;
      for (const c of this.conversations.peek().values()) push(c.folderId, { type: "conversation", id: c.id, pinned: c.pinned, sortOrder: c.sortOrder });
      for (const list of byParent.values()) list.sort(compareItems);
      return byParent;
    });

    this.mutedFolders = computed(() => mutedFolderIds(this.folders.value));

    const activity = computed(() => this.index.read(
      this.conversations.value, this.folders.value, this.mutedFolders.value,
      this.queueByConv.value, this.localStreaming.value,
    ));
    this.activity = computed(() => activity.value.rows);
    this.totals = computed(() => activity.value.totals);
    this.folderActivity = computed(() => {
      const counts = this.firstPageCounts.value;
      if (counts) {
        const out = new Map<string, FolderActivity>();
        for (const [id, a] of activity.value.folders) out.set(id, { ...a, count: counts[id] ?? a.count });
        return out;
      }
      const cached = this.cachedFolderActivity.value;
      if (!cached) return activity.value.folders;
      const out = new Map<string, FolderActivity>();
      for (const id of this.folders.value.keys()) out.set(id, { ...emptyFolderActivity(), ...cached.get(id) });
      return out;
    });

    // Build the flat order only on first search. Keystrokes scan normalized
    // labels and count every match but retain only the first screenfuls.
    const searchOrder = computed(() => [...this.children.value.values()].flat().sort(compareItems));
    const searchIndex = computed(() => {
      void this.titleRev.value;
      const convs = this.conversations.peek();
      return searchOrder.value.map((item) => {
        const title = item.type === "folder" ? item.folder.name || "Folder" : searchTitle(convs.get(item.id)!);
        return { item, label: title.toLowerCase() };
      });
    });
    const searchHits = computed(() => {
      const query = this.search.value.trim().toLowerCase();
      if (!query) return null;
      let count = 0;
      const items: SidebarItem[] = [];
      for (const { item, label } of searchIndex.value) {
        if (!label.includes(query)) continue;
        count++;
        if (count <= SEARCH_LIMIT) items.push(item);
      }
      return { items, count };
    });
    this.searchCount = computed(() => searchHits.value?.count ?? null);
    this.rows = computed(() => {
      const hits = searchHits.value;
      if (!hits) return this.treeRows();
      const rows: SidebarRow[] = [{ kind: "header", key: "h:search", label: "Search results", count: hits.count }];
      for (const i of hits.items) {
        rows.push(i.type === "folder"
          ? { kind: "folder", key: `f:${i.id}`, folder: i.folder, depth: 0, open: false }
          : { kind: "conv", key: `c:${i.id}`, id: i.id, depth: 0 });
      }
      return rows;
    });
  }

  private treeRows(): SidebarRow[] {
    const rows: SidebarRow[] = [];
    const children = this.children.value;
    const expanded = this.expanded.value;
    const listed = new Set<string>();
    const walk = (parent: string | null, depth: number) => {
      const items = children.get(parent) ?? [];
      let pinned = 0;
      for (const i of items) if (itemPinned(i)) pinned++;
      if (depth === 0 && pinned) rows.push({ kind: "header", key: "h:pinned", label: "Pinned" });
      items.forEach((item, idx) => {
        if (pinned && idx === pinned && pinned < items.length) rows.push({ kind: "divider", key: `d:${parent ?? "root"}`, depth });
        if (item.type === "folder") {
          const open = expanded.has(item.id);
          rows.push({ kind: "folder", key: `f:${item.id}`, folder: item.folder, depth, open });
          if (open && !listed.has(item.id)) {
            listed.add(item.id);
            walk(item.id, depth + 1);
          }
        } else {
          rows.push({ kind: "conv", key: `c:${item.id}`, id: item.id, depth });
        }
      });
    };
    walk(null, 0);
    return rows;
  }

  // ── authoritative ingest ──────────────────────────────────────────

  /** Re-derive the displayed maps (authoritative + unsettled edits). */
  private publish(structural = true, changed?: readonly string[]): void {
    const shown = this.pending.overlay(this.authConversations.peek(), this.authFolders.peek());
    batch(() => {
      const prev = this.conversations.peek();
      if (shown.conversations !== prev) {
        // An optimistic overlay can change several unrelated rows as edits
        // settle. Only apply deltas between two unprojected maps.
        if (changed && shown.conversations === this.authConversations.peek() && !this.projected) {
          for (const id of changed) {
            this.index.change(id);
            const a = prev.get(id), b = shown.conversations.get(id);
            if (!a || !b || a.folderId !== b.folderId || a.pinned !== b.pinned || a.sortOrder !== b.sortOrder) this.layoutRev.value++;
            else if (a.title !== b.title) this.titleRev.value++;
          }
        } else {
          this.index.reset();
          this.layoutRev.value++;
        }
        this.projected = shown.conversations !== this.authConversations.peek();
        this.conversations.value = shown.conversations;
      }
      if (shown.folders !== this.folders.peek()) this.folders.value = shown.folders;
      if (structural) this.structureRev.value += 1;
    });
    this.scheduleTtl();
  }

  /** Re-check pending edits when their TTL passes (an unanswered edit must not stick). */
  private scheduleTtl(): void {
    if (this.ttlTimer || !this.pending.size) return;
    this.ttlTimer = setTimeout(() => {
      this.ttlTimer = null;
      if (this.pending.prune()) this.publish();
      else this.scheduleTtl();
    }, 1000);
  }

  private setAuth(convs: ReadonlyMap<string, ConversationSummary> | null, folders: ReadonlyMap<string, FolderSummary> | null, e?: Event): void {
    batch(() => {
      if (convs) this.authConversations.value = convs;
      if (folders) this.authFolders.value = folders;
    });
    if (this.pending.size) {
      if (e) this.pending.observeEvent(e);
      this.pending.observeState(this.authConversations.peek(), this.authFolders.peek());
    }
  }

  /** `partial`: the first-paint cache (some rows only; folder totals in cachedFolderActivity). */
  replaceAll(conversations: ConversationSummary[], folders: FolderSummary[] | undefined, fromCache = false, partial = false): void {
    // Keep identities of unchanged rows so a re-sent multi-megabyte list re-renders nothing.
    const prevC = this.authConversations.peek();
    const prevF = this.authFolders.peek();
    let same = true;
    // A reconnect can return the same membership with just a few live changes.
    let changed: string[] | undefined = prevC.size === conversations.length ? [] : undefined;
    const nextC = new Map<string, ConversationSummary>();
    for (const c of conversations) {
      const old = prevC.get(c.id);
      const keep = old && shallowEqual(old, c) ? old : c;
      if (keep !== old) {
        same = false;
        if (!old) changed = undefined;
        else changed?.push(c.id);
      }
      nextC.set(c.id, keep);
      this.optimisticConvs.delete(c.id);
    }
    // A list that predates a creation must not drop its optimistic row.
    for (const id of this.optimisticConvs) {
      const row = prevC.get(id);
      if (row && !nextC.has(id)) nextC.set(id, row);
    }
    if (nextC.size !== prevC.size) same = false;
    let nextF: Map<string, FolderSummary> | null = null;
    if (folders) {
      let sameF = prevF.size === folders.length;
      nextF = new Map();
      for (const f of folders) {
        const old = prevF.get(f.id);
        const keep = old && shallowEqual(old, f) ? old : f;
        if (keep !== old) sameF = false;
        nextF.set(f.id, keep);
      }
      if (sameF) nextF = null;
    }
    batch(() => {
      this.firstPageCounts.value = null;
      if (!partial) this.cachedFolderActivity.value = null;
      this.setAuth(same ? null : nextC, nextF);
      if (!fromCache) this.loaded.value = true;
      this.fromCache.value = fromCache;
      this.publish(!same || !!nextF, nextC.size === prevC.size ? changed : undefined);
    });
  }

  upsert(summary: ConversationSummary, e?: Event): void {
    this.upsertMany([summary], e);
  }

  /** One immutable snapshot for the final summary of each changed chat. */
  upsertMany(summaries: Iterable<ConversationSummary>, e?: Event): void {
    const before = this.authConversations.peek();
    let next: Map<string, ConversationSummary> | undefined;
    const changed: string[] = [];
    let structural = false;
    for (const summary of summaries) {
      this.optimisticConvs.delete(summary.id);
      const prev = (next ?? before).get(summary.id);
      if (prev && shallowEqual(prev, summary)) continue;
      next ??= new Map(before);
      next.set(summary.id, summary);
      changed.push(summary.id);
      structural ||= !prev || isStructuralChange(prev, summary);
    }
    if (!next) {
      if (e && this.pending.size) { this.pending.observeEvent(e); this.publish(false); }
      return;
    }
    this.setAuth(next, null, e);
    this.publish(structural, changed);
  }

  /** A chat being created: shown at once, kept until the daemon lists it or the creation fails. */
  addOptimistic(summary: ConversationSummary): void {
    this.upsert(summary);
    this.optimisticConvs.add(summary.id);
  }

  isOptimistic(convId: string): boolean {
    return this.optimisticConvs.has(convId);
  }

  patch(convId: string, patch: Partial<ConversationSummary>): void {
    const prev = this.authConversations.peek().get(convId);
    if (!prev) return;
    const keepOptimistic = this.optimisticConvs.has(convId);
    this.upsert({ ...prev, ...patch });
    if (keepOptimistic) this.optimisticConvs.add(convId);
  }

  remove(convId: string): void {
    this.optimisticConvs.delete(convId);
    if (!this.authConversations.peek().has(convId)) return;
    const next = new Map(this.authConversations.peek());
    next.delete(convId);
    this.setAuth(next, null);
    this.publish();
  }

  /** Re-project after edits were added or dropped (sidebar-actions). */
  refreshPending(): void {
    if (this.pending.size) this.pending.observeState(this.authConversations.peek(), this.authFolders.peek());
    this.publish();
  }

  toggleFolder(id: string, open?: boolean): void {
    const next = new Set(this.expanded.value);
    const want = open ?? !next.has(id);
    if (want === next.has(id)) return;
    if (want) next.add(id);
    else next.delete(id);
    this.expanded.value = next;
  }

  /** Expand every folder above an item so its row is in the tree. */
  revealItem(item: SidebarItemRef): void {
    const ids = item.type === "conversation" ? this.ancestors(item.id) : this.folderAncestors(item.id);
    if (!ids.length || ids.every((id) => this.expanded.peek().has(id))) return;
    const next = new Set(this.expanded.peek());
    for (const id of ids) next.add(id);
    this.expanded.value = next;
  }

  /** Apply a daemon event; returns true when it was a sidebar event. */
  apply(e: Event): boolean {
    switch (e.type) {
      case "conversations_list":
      case "conversation_moved":
        this.replaceAll(e.conversations, e.folders);
        return true;
      case "conversation_updated":
      case "conversation_restored":
      case "conversation_unwound":
        this.upsert(e.summary, e);
        return true;
      case "conversation_deleted":
        this.optimisticConvs.delete(e.convId);
        if (this.authConversations.peek().has(e.convId)) {
          const next = new Map(this.authConversations.peek());
          next.delete(e.convId);
          this.setAuth(next, null, e);
        } else if (this.pending.size) this.pending.observeEvent(e);
        this.publish();
        return true;
      case "conversation_marked":
        this.patchAuth(convKey(e.convId), { marked: e.marked }, e);
        return true;
      case "conversation_pinned":
        this.patchAuth(convKey(e.convId), { pinned: e.pinned }, e);
        return true;
      case "sidebar_items_reordered": {
        let convs: Map<string, ConversationSummary> | null = null;
        let folders: Map<string, FolderSummary> | null = null;
        for (const u of e.updates) {
          if (u.item.type === "conversation") {
            const c = (convs ?? this.authConversations.peek()).get(u.item.id);
            if (!c || c.sortOrder === u.sortOrder) continue;
            convs ??= new Map(this.authConversations.peek());
            convs.set(c.id, { ...c, sortOrder: u.sortOrder });
          } else {
            const f = (folders ?? this.authFolders.peek()).get(u.item.id);
            if (!f || f.sortOrder === u.sortOrder) continue;
            folders ??= new Map(this.authFolders.peek());
            folders.set(f.id, { ...f, sortOrder: u.sortOrder });
          }
        }
        this.setAuth(convs, folders, e);
        this.publish();
        return true;
      }
      case "sidebar_state_patched": {
        let convs: Map<string, ConversationSummary> | null = null;
        let folders: Map<string, FolderSummary> | null = null;
        if (e.conversations?.length || e.removedConversationIds?.length) {
          convs = new Map(this.authConversations.peek());
          for (const id of e.removedConversationIds ?? []) { convs.delete(id); this.optimisticConvs.delete(id); }
          for (const c of e.conversations ?? []) { convs.set(c.id, c); this.optimisticConvs.delete(c.id); }
        }
        if (e.folders?.length || e.removedFolderIds?.length) {
          folders = new Map(this.authFolders.peek());
          for (const id of e.removedFolderIds ?? []) folders.delete(id);
          for (const f of e.folders ?? []) folders.set(f.id, f);
        }
        this.setAuth(convs, folders, e);
        this.publish(true, [...(e.removedConversationIds ?? []), ...(e.conversations ?? []).map((c) => c.id)]);
        return true;
      }
      case "queue_updated": {
        // Canonical entries + our optimistic shadows that are neither canonical nor settled.
        const canonical = new Set(e.messages.map((m) => m.id));
        for (const id of e.settledQueueIds ?? []) this.optimisticQueue.delete(id);
        for (const id of canonical) this.optimisticQueue.delete(id);
        const shadows = this.queue.value.filter((q) => this.optimisticQueue.has(q.id) && !canonical.has(q.id));
        this.queue.value = shadows.length ? [...e.messages, ...shadows] : e.messages;
        return true;
      }
      default:
        return false;
    }
  }

  private patchAuth(key: ItemKey, fields: Partial<ConversationSummary>, e: Event): void {
    const id = key.slice(2);
    const prev = this.authConversations.peek().get(id);
    if (!prev) return;
    const next = new Map(this.authConversations.peek());
    next.set(id, { ...prev, ...fields });
    this.setAuth(next, null, e);
    this.publish(true, [id]);
  }

  // ── queries ───────────────────────────────────────────────────────

  /** Ancestor folder ids (nearest first) of a conversation. */
  ancestors(convId: string): string[] {
    return this.folderAncestors(this.conversations.value.get(convId)?.folderId ?? null, true);
  }

  /** Folder ids above `folderId` (nearest first); with `inclusive`, `folderId` itself first. */
  folderAncestors(folderId: string | null, inclusive = false): string[] {
    const out: string[] = [];
    const folders = this.folders.peek();
    let fid = inclusive ? folderId : folderId ? folders.get(folderId)?.parentId ?? null : null;
    const seen = new Set<string>();
    while (fid && !seen.has(fid) && folders.has(fid)) {
      seen.add(fid);
      out.push(fid);
      fid = folders.get(fid)?.parentId ?? null;
    }
    return out;
  }

  /** "Parent / Child" path of a folder (for pickers and confirmations). */
  folderPath(folderId: string | null): string {
    if (!folderId) return "Top level";
    return this.folderAncestors(folderId, true).reverse().map((id) => this.folders.peek().get(id)?.name || "Folder").join(" / ");
  }

  itemExists(key: ItemKey): boolean {
    return key.startsWith("c:") ? this.conversations.peek().has(key.slice(2)) : this.folders.peek().has(key.slice(2));
  }

  /** Rows saved even when the conversation is not the open chat. */
  inFirstPaint(c: ConversationSummary): boolean {
    return !c.folderId || c.pinned || this.expanded.value.has(c.folderId);
  }

  /**
   * The first-paint cache: what the sidebar shows at once (top level, pinned,
   * expanded folders, `keep`), every folder, and each folder's totals. The
   * whole list is kept apart (daemon/sidebar-cache.ts) and loaded after paint.
   */
  cacheSnapshot(keep: readonly (string | null)[] = []): { conversations: ConversationSummary[]; folders: FolderSummary[]; folderActivity: [string, FolderActivity][] } {
    const folders = this.authFolders.peek();
    let saved = this.authConversations.peek();
    if (this.optimisticConvs.size) {
      const confirmed = new Map(saved);
      for (const id of this.optimisticConvs) confirmed.delete(id);
      saved = confirmed;
    }
    const conversations: ConversationSummary[] = [];
    for (const c of saved.values()) {
      if (this.inFirstPaint(c) || keep.includes(c.id)) conversations.push(c);
    }
    // The displayed aggregates include pending moves, deletions and new
    // chats. Only rebuild when the maps differ from what we're persisting.
    const totals = saved === this.conversations.peek() && folders === this.folders.peek()
      ? this.folderActivity.peek()
      : new ActivityIndex().read(saved, folders, mutedFolderIds(folders), new Map(), null).folders;
    const folderActivity: [string, FolderActivity][] = [];
    for (const [id, a] of totals) if (a.count) folderActivity.push([id, { ...a, streaming: 0, warning: false, agents: 0, commands: 0, chrono: 0 }]);
    return { conversations, folders: [...folders.values()], folderActivity };
  }
}

export { convKey, folderKey, compareSidebarOrder };

/** Fields whose change is worth a prompt cache save (not live streaming state). */
function isStructuralChange(a: ConversationSummary, b: ConversationSummary): boolean {
  return a.title !== b.title || a.pinned !== b.pinned || a.marked !== b.marked || a.muted !== b.muted
    || a.sortOrder !== b.sortOrder || (a.folderId ?? null) !== (b.folderId ?? null) || a.messageCount !== b.messageCount;
}

function shallowEqual(a: object, b: object): boolean {
  if (a === b) return true;
  const ka = Object.keys(a);
  if (ka.length !== Object.keys(b).length) return false;
  for (const k of ka) {
    const va = (a as Record<string, unknown>)[k];
    const vb = (b as Record<string, unknown>)[k];
    if (va === vb) continue;
    if (typeof va === "object" && va && typeof vb === "object" && vb && JSON.stringify(va) === JSON.stringify(vb)) continue;
    return false;
  }
  return true;
}
