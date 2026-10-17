/**
 * Sidebar: normalised conversations + folders, the folder tree, activity
 * (streaming / waiting / unread, aggregated up folders exactly like the TUI
 * sidebar) and the flat row list the virtualised sidebar renders.
 */
import { batch, computed, signal, type ReadonlySignal } from "@preact/signals";
import type { ConversationSummary, Event, FolderSummary, QueuedMessageInfo } from "../daemon/types";

export type ActivityKind = "streaming" | "warning" | "unread";

export interface ConvActivity {
  kind: ActivityKind | null;
  /** ◆ subagents (+ Agent/Workflow background tasks). */
  agents: number;
  /** $ other background commands. */
  commands: number;
  /** ◷ scheduled Chrono work (not sleeps/waits). */
  chrono: number;
  queued: number;
}

export interface FolderActivity {
  count: number;
  streaming: number;
  warning: boolean;
  unread: number;
}

export type SidebarItem =
  | { type: "folder"; id: string; folder: FolderSummary }
  | { type: "conversation"; id: string; conv: ConversationSummary };

export type SidebarRow =
  | { kind: "header"; key: string; label: string; count?: number }
  | { kind: "divider"; key: string }
  | { kind: "folder"; key: string; folder: FolderSummary; depth: number; open: boolean }
  | { kind: "conv"; key: string; conv: ConversationSummary; depth: number };

const AGENT_TOOLS = new Set(["Agent", "Workflow"]);

/** Activity of one conversation (tui/src/sidebar/activityindicator.ts semantics). */
export function conversationActivity(conv: ConversationSummary, queued: readonly QueuedMessageInfo[], localStreaming: boolean): ConvActivity {
  const tasks = conv.tasks ?? [];
  const sleeping = tasks.some((t) => t.kind === "chrono" && (t.chronoMode === "sleep" || t.chronoMode === "wait"));
  const inlineSleep = sleeping && conv.streaming;
  const longSleep = inlineSleep || (!conv.streaming && sleeping);
  const streamingNow = (conv.streaming || localStreaming) && !inlineSleep && !conv.providerWaiting;
  const globalIdle = queued.some((q) => q.source === "global-idle");
  const modelWork = conv.streaming || localStreaming || longSleep;
  let kind: ActivityKind | null = null;
  if (streamingNow) kind = "streaming";
  else if (longSleep || globalIdle || conv.providerWaiting) kind = "warning";
  else if (!conv.notificationsMuted && conv.unread && !modelWork) kind = "unread";
  const agentTasks = tasks.filter((t) => t.kind === "background" && t.toolName && AGENT_TOOLS.has(t.toolName)).length;
  const bg = conv.backgroundTaskCount ?? 0;
  const agentBg = Math.min(agentTasks, bg);
  return {
    kind,
    agents: (conv.subagentCount ?? 0) + agentBg,
    commands: Math.max(0, bg - agentBg),
    chrono: tasks.filter((t) => t.kind === "chrono" && t.chronoMode !== "sleep" && t.chronoMode !== "wait").length,
    queued: queued.length,
  };
}

function compareItems(a: SidebarItem, b: SidebarItem): number {
  const pa = a.type === "folder" ? a.folder.pinned : a.conv.pinned;
  const pb = b.type === "folder" ? b.folder.pinned : b.conv.pinned;
  if (pa !== pb) return pa ? -1 : 1;
  const oa = a.type === "folder" ? a.folder.sortOrder : a.conv.sortOrder;
  const ob = b.type === "folder" ? b.folder.sortOrder : b.conv.sortOrder;
  if (oa !== ob) return oa - ob;
  if (a.type !== b.type) return a.type === "conversation" ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export class SidebarStore {
  readonly conversations = signal<ReadonlyMap<string, ConversationSummary>>(new Map());
  readonly folders = signal<ReadonlyMap<string, FolderSummary>>(new Map());
  /** An authoritative list arrived from the daemon this session. */
  readonly loaded = signal(false);
  readonly fromCache = signal(false);
  readonly search = signal("");
  readonly expanded = signal<ReadonlySet<string>>(new Set());
  /** Global daemon queue (queue_updated), shared with the chat view. */
  readonly queue = signal<readonly QueuedMessageInfo[]>([]);
  private readonly optimisticQueue = new Set<string>();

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

  /** Conversation with a local live turn the daemon summary may not reflect yet. */
  readonly localStreaming = signal<string | null>(null);

  readonly queueByConv: ReadonlySignal<ReadonlyMap<string, QueuedMessageInfo[]>>;
  readonly children: ReadonlySignal<ReadonlyMap<string | null, SidebarItem[]>>;
  readonly activity: ReadonlySignal<ReadonlyMap<string, ConvActivity>>;
  readonly folderActivity: ReadonlySignal<ReadonlyMap<string, FolderActivity>>;
  readonly mutedFolders: ReadonlySignal<ReadonlySet<string>>;
  readonly rows: ReadonlySignal<SidebarRow[]>;
  /** Number of streaming conversations / unread (for badges, status). */
  readonly totals: ReadonlySignal<{ streaming: number; unread: number }>;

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
      const push = (parent: string | null, item: SidebarItem) => {
        const key = parent && folders.has(parent) ? parent : null;
        const list = byParent.get(key);
        if (list) list.push(item);
        else byParent.set(key, [item]);
      };
      for (const f of folders.values()) push(f.parentId, { type: "folder", id: f.id, folder: f });
      for (const c of this.conversations.value.values()) push(c.folderId ?? null, { type: "conversation", id: c.id, conv: c });
      for (const list of byParent.values()) list.sort(compareItems);
      return byParent;
    });

    this.mutedFolders = computed(() => {
      const folders = this.folders.value;
      const out = new Set<string>();
      const isMuted = (id: string | null, depth = 0): boolean => {
        if (!id || depth > 64) return false;
        const f = folders.get(id);
        if (!f) return false;
        return !!f.muted || isMuted(f.parentId, depth + 1);
      };
      for (const id of folders.keys()) if (isMuted(id)) out.add(id);
      return out;
    });

    this.activity = computed(() => {
      const out = new Map<string, ConvActivity>();
      const q = this.queueByConv.value;
      const local = this.localStreaming.value;
      for (const c of this.conversations.value.values()) out.set(c.id, conversationActivity(c, q.get(c.id) ?? [], c.id === local));
      return out;
    });

    this.folderActivity = computed(() => {
      const folders = this.folders.value;
      const act = this.activity.value;
      const out = new Map<string, FolderActivity>();
      for (const id of folders.keys()) out.set(id, { count: 0, streaming: 0, warning: false, unread: 0 });
      for (const c of this.conversations.value.values()) {
        const a = act.get(c.id);
        let fid = c.folderId ?? null;
        let guard = 0;
        while (fid && guard++ < 64) {
          const agg = out.get(fid);
          const f = folders.get(fid);
          if (!agg || !f) break;
          agg.count += 1;
          if (a?.kind === "streaming" || (a && c.providerWaiting && c.streaming)) agg.streaming += 1;
          if (a?.kind === "warning" && !c.providerWaiting) agg.warning = true;
          if (a?.kind === "unread") agg.unread += 1;
          fid = f.parentId;
        }
      }
      return out;
    });

    this.totals = computed(() => {
      let streaming = 0, unread = 0;
      for (const a of this.activity.value.values()) {
        if (a.kind === "streaming") streaming += 1;
        else if (a.kind === "unread") unread += 1;
      }
      return { streaming, unread };
    });

    this.rows = computed(() => (this.search.value.trim() ? this.searchRows(this.search.value.trim()) : this.treeRows()));
  }

  private treeRows(): SidebarRow[] {
    const rows: SidebarRow[] = [];
    const children = this.children.value;
    const expanded = this.expanded.value;
    const walk = (parent: string | null, depth: number) => {
      const items = children.get(parent) ?? [];
      const pinned = items.filter((i) => (i.type === "folder" ? i.folder.pinned : i.conv.pinned));
      const rest = items.length - pinned.length;
      if (depth === 0 && pinned.length) rows.push({ kind: "header", key: "h:pinned", label: "Pinned" });
      let dividerDone = !pinned.length;
      for (const item of items) {
        const isPinned = item.type === "folder" ? item.folder.pinned : item.conv.pinned;
        if (!isPinned && !dividerDone) {
          dividerDone = true;
          if (rest) rows.push({ kind: "divider", key: `d:${parent ?? "root"}` });
        }
        if (item.type === "folder") {
          const open = expanded.has(item.id);
          rows.push({ kind: "folder", key: `f:${item.id}`, folder: item.folder, depth, open });
          if (open) walk(item.id, depth + 1);
        } else {
          rows.push({ kind: "conv", key: `c:${item.id}`, conv: item.conv, depth });
        }
      }
    };
    walk(null, 0);
    return rows;
  }

  private searchRows(query: string): SidebarRow[] {
    const q = query.toLowerCase();
    const matches: ConversationSummary[] = [];
    for (const c of this.conversations.value.values()) {
      if ((c.title || "").toLowerCase().includes(q)) matches.push(c);
    }
    matches.sort((a, b) => b.updatedAt - a.updatedAt);
    const rows: SidebarRow[] = [{ kind: "header", key: "h:search", label: "Search results", count: matches.length }];
    for (const c of matches.slice(0, 300)) rows.push({ kind: "conv", key: `c:${c.id}`, conv: c, depth: 0 });
    return rows;
  }

  // ── mutations ─────────────────────────────────────────────────────

  replaceAll(conversations: ConversationSummary[], folders: FolderSummary[] | undefined, fromCache = false): void {
    // Keep identities of unchanged rows so a re-sent multi-megabyte list re-renders nothing.
    const prevC = this.conversations.value;
    const prevF = this.folders.value;
    let same = prevC.size === conversations.length;
    const nextC = new Map<string, ConversationSummary>();
    for (const c of conversations) {
      const old = prevC.get(c.id);
      const keep = old && shallowEqual(old, c) ? old : c;
      if (keep !== old) same = false;
      nextC.set(c.id, keep);
    }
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
      if (!same) this.conversations.value = nextC;
      if (nextF) this.folders.value = nextF;
      if (!fromCache) this.loaded.value = true;
      this.fromCache.value = fromCache;
    });
  }

  upsert(summary: ConversationSummary): void {
    const prev = this.conversations.value.get(summary.id);
    if (prev && shallowEqual(prev, summary)) return;
    const next = new Map(this.conversations.value);
    next.set(summary.id, summary);
    this.conversations.value = next;
  }

  patch(convId: string, patch: Partial<ConversationSummary>): void {
    const prev = this.conversations.value.get(convId);
    if (!prev) return;
    this.upsert({ ...prev, ...patch });
  }

  remove(convId: string): void {
    if (!this.conversations.value.has(convId)) return;
    const next = new Map(this.conversations.value);
    next.delete(convId);
    this.conversations.value = next;
  }

  toggleFolder(id: string, open?: boolean): void {
    const next = new Set(this.expanded.value);
    const want = open ?? !next.has(id);
    if (want) next.add(id);
    else next.delete(id);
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
        this.upsert(e.summary);
        return true;
      case "conversation_unwound":
        this.upsert(e.summary);
        return true;
      case "conversation_deleted":
        this.remove(e.convId);
        return true;
      case "conversation_marked":
        this.patch(e.convId, { marked: e.marked });
        return true;
      case "conversation_pinned":
        this.patch(e.convId, { pinned: e.pinned });
        return true;
      case "sidebar_items_reordered": {
        batch(() => {
          let convs: Map<string, ConversationSummary> | null = null;
          let folders: Map<string, FolderSummary> | null = null;
          for (const u of e.updates) {
            if (u.item.type === "conversation") {
              const c = (convs ?? this.conversations.value).get(u.item.id);
              if (!c) continue;
              convs ??= new Map(this.conversations.value);
              convs.set(c.id, { ...c, sortOrder: u.sortOrder });
            } else {
              const f = (folders ?? this.folders.value).get(u.item.id);
              if (!f) continue;
              folders ??= new Map(this.folders.value);
              folders.set(f.id, { ...f, sortOrder: u.sortOrder });
            }
          }
          if (convs) this.conversations.value = convs;
          if (folders) this.folders.value = folders;
        });
        return true;
      }
      case "sidebar_state_patched": {
        batch(() => {
          if (e.conversations?.length || e.removedConversationIds?.length) {
            const next = new Map(this.conversations.value);
            for (const id of e.removedConversationIds ?? []) next.delete(id);
            for (const c of e.conversations ?? []) next.set(c.id, c);
            this.conversations.value = next;
          }
          if (e.folders?.length || e.removedFolderIds?.length) {
            const next = new Map(this.folders.value);
            for (const id of e.removedFolderIds ?? []) next.delete(id);
            for (const f of e.folders ?? []) next.set(f.id, f);
            this.folders.value = next;
          }
        });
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

  /** Ancestor folder ids (nearest first) of a conversation. */
  ancestors(convId: string): string[] {
    const out: string[] = [];
    let fid = this.conversations.value.get(convId)?.folderId ?? null;
    let guard = 0;
    while (fid && guard++ < 64) {
      out.push(fid);
      fid = this.folders.value.get(fid)?.parentId ?? null;
    }
    return out;
  }
}

function shallowEqual(a: object, b: object): boolean {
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
