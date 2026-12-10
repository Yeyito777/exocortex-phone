/**
 * Pure sidebar rules shared by the store, the actions and the views: titles and
 * emoji marks, the TUI's activity semantics, and the daemon's placement rules
 * (pin placement, move projection) mirrored for optimistic updates.
 *
 * Sources: tui/src/sidebar/{activityindicator,render,optimisticmove,order}.ts,
 * tui/src/{marks,taskvisibility,sidebarsearch}.ts, shared/src/messages.ts.
 */
import type { ConversationSummary, FolderSummary, QueuedMessageInfo, SidebarItemRef } from "../daemon/types";
import { bottomPinnedOrder, topUnpinnedOrder } from "../daemon/protocol/messages";
import { inlineLongSleepStartedAt, isTurnChronoSleep } from "../daemon/protocol/chrono";

// ── item keys ───────────────────────────────────────────────────────

export type ItemKey = `c:${string}` | `f:${string}`;
export const convKey = (id: string): ItemKey => `c:${id}`;
export const folderKey = (id: string): ItemKey => `f:${id}`;
export const itemKey = (item: SidebarItemRef): ItemKey => (item.type === "conversation" ? convKey(item.id) : folderKey(item.id));
export function itemRef(key: ItemKey): SidebarItemRef {
  return key.startsWith("c:") ? { type: "conversation", id: key.slice(2) } : { type: "folder", id: key.slice(2) };
}

// ── titles & marks ──────────────────────────────────────────────────

export interface Mark { emoji: string; label: string }

/** tui/src/marks.ts (digit keys 1–9 in the TUI). */
export const MARKS: readonly Mark[] = [
  { emoji: "🕐", label: "scheduled" },
  { emoji: "🔥", label: "urgent" },
  { emoji: "🧪", label: "experiment" },
  { emoji: "📝", label: "reference" },
  { emoji: "🐛", label: "bug" },
  { emoji: "💡", label: "idea" },
  { emoji: "🔒", label: "protected" },
  { emoji: "✅", label: "done" },
  { emoji: "📡", label: "watching" },
];

export function markPrefix(title: string): string | null {
  for (const m of MARKS) if (title.startsWith(`${m.emoji} `)) return m.emoji;
  return null;
}

export function stripMark(title: string): string {
  const p = markPrefix(title);
  return p ? title.slice(p.length + 1) : title;
}

/** Set an emoji mark, or clear it when the same one is chosen again (null clears). */
export function toggleMark(title: string, emoji: string | null): string {
  const bare = stripMark(title);
  if (!emoji || markPrefix(title) === emoji) return bare;
  return `${emoji} ${bare}`;
}

/** First line of the title (convDisplayName). */
export function firstLine(title: string): string {
  const nl = title.indexOf("\n");
  return nl === -1 ? title : title.slice(0, nl);
}

/** What a row shows: first line, mark stripped (the mark renders as its own glyph). */
export function displayTitle(conv: Pick<ConversationSummary, "title">): string {
  // The daemon's placeholder while it names a new conversation shows as nothing (TUI 8d51b963, F27).
  if (isPendingTitle(conv.title)) return "";
  return stripMark(firstLine(conv.title)).trim() || "Untitled chat";
}

/** The daemon's placeholder title (`pending`) while a new conversation's real one is made. */
export function isPendingTitle(title: string | null | undefined): boolean {
  return title?.trim() === "pending";
}

/** Search haystack (getSearchFilterConversationTitle): marks are stripped only from non-ASCII-led titles. */
export function searchTitle(conv: Pick<ConversationSummary, "title">): string {
  const t = firstLine(conv.title);
  return t.length === 0 || t.charCodeAt(0) < 0x80 ? t : stripMark(t);
}

// ── order ───────────────────────────────────────────────────────────

export function compareSidebarOrder<T extends { pinned: boolean; sortOrder: number }>(a: T, b: T): number {
  return (a.pinned === b.pinned ? 0 : a.pinned ? -1 : 1) || a.sortOrder - b.sortOrder;
}

// ── activity (tui/src/sidebar/activityindicator.ts, render.ts) ──────

export type ActivityKind = "streaming" | "warning" | "unread";

export interface ConvActivity {
  kind: ActivityKind | null;
  /** ◆ subagents (+ Claude Code Agent/Workflow background tasks). */
  agents: number;
  /** $ other background commands. */
  commands: number;
  /** ◷ Chrono tasks other than sleeps and waits. */
  chrono: number;
  queued: number;
  /** Effective notification mute (own, ancestor folder, or daemon policy). */
  muted: boolean;
  /** Messages for him since he read it (Chat view's red count); 0 when muted. */
  messages: number;
}

export interface FolderActivity {
  /** Recursive conversation count. */
  count: number;
  /** Streaming (or optimistic) descendants, excluding inline long sleeps. */
  streaming: number;
  /** A descendant is long-sleeping or waiting on the global idle gate. */
  warning: boolean;
  /** Unread descendants without model work (the folder's own mute applies on display). */
  unread: number;
  agents: number;
  commands: number;
  chrono: number;
  /** Messages for him in its unmuted descendants since he read them (Chat view's red count). */
  unreadMessages: number;
}

/** Messages for him in a conversation since he read it: unread alone is one. */
export function unreadMessageCount(conv: Pick<ConversationSummary, "unread" | "unreadCount">): number {
  return conv.unread ? Math.max(1, conv.unreadCount ?? 1) : 0;
}

const AGENT_TOOLS = new Set(["Agent", "Workflow"]);

function workCounts(conv: ConversationSummary): { agents: number; commands: number; chrono: number } {
  const tasks = conv.tasks ?? [];
  const agentTasks = tasks.filter((t) => t.kind === "background" && t.toolName !== undefined && AGENT_TOOLS.has(t.toolName)).length;
  const bg = conv.backgroundTaskCount ?? 0;
  let chrono = 0;
  // A sleep shows as the streaming/long-sleep indicator; a wait repeats a task already shown.
  for (const t of tasks) if (t.kind === "chrono" && t.chronoMode !== "sleep" && t.chronoMode !== "wait") chrono++;
  return { agents: (conv.subagentCount ?? 0) + Math.min(agentTasks, bg), commands: Math.max(0, bg - agentTasks), chrono };
}

function sleepState(conv: ConversationSummary): { inline: boolean; long: boolean; modelWork: boolean } {
  const inline = inlineLongSleepStartedAt(conv) !== null;
  const durable = !conv.streaming && (conv.tasks ?? []).some(isTurnChronoSleep);
  return { inline, long: inline || durable, modelWork: conv.streaming || durable };
}

/**
 * One conversation's indicator. accent = streaming or a local optimistic send;
 * warning = provider wait, long sleep or global-idle queue; success = unread
 * with no model work and not muted.
 */
export function conversationActivity(
  conv: ConversationSummary,
  queued: readonly QueuedMessageInfo[],
  localStreaming: boolean,
  folderMuted = false,
): ConvActivity {
  const sleep = sleepState(conv);
  const muted = conv.muted === true || folderMuted || conv.notificationsMuted === true;
  const modelWork = sleep.modelWork || localStreaming;
  const streaming = (conv.streaming || localStreaming) && !sleep.inline && !conv.providerWaiting;
  const warning = sleep.long || queued.some((q) => q.source === "global-idle") || !!conv.providerWaiting;
  const unread = !muted && conv.unread && !modelWork;
  return {
    kind: streaming ? "streaming" : warning ? "warning" : unread ? "unread" : null,
    ...workCounts(conv),
    queued: queued.length,
    muted,
    messages: muted ? 0 : unreadMessageCount(conv),
  };
}

export function emptyFolderActivity(): FolderActivity {
  return { count: 0, streaming: 0, warning: false, unread: 0, agents: 0, commands: 0, chrono: 0, unreadMessages: 0 };
}

/**
 * Add one conversation to the aggregate of every folder above it (buildFolderAggregates).
 * muted = the conversation's own or an ancestor folder's mute: it adds no count.
 */
export function addToFolderActivity(agg: FolderActivity, conv: ConversationSummary, queued: readonly QueuedMessageInfo[], localStreaming: boolean, muted = false): void {
  const sleep = sleepState(conv);
  const work = workCounts(conv);
  agg.count += 1;
  if ((conv.streaming || localStreaming) && !sleep.inline) agg.streaming += 1;
  if (sleep.long || queued.some((q) => q.source === "global-idle")) agg.warning = true;
  if (conv.unread && !(sleep.modelWork || localStreaming)) agg.unread += 1;
  if (!muted && conv.muted !== true && conv.notificationsMuted !== true) agg.unreadMessages += unreadMessageCount(conv);
  agg.agents += work.agents;
  agg.commands += work.commands;
  agg.chrono += work.chrono;
}

/** The folder's single indicator: accent with a count, else warning, else unread when not muted. */
export function folderIndicator(a: FolderActivity | undefined, muted: boolean): { kind: ActivityKind; count?: number } | null {
  if (!a) return null;
  if (a.streaming > 0) return { kind: "streaming", count: a.streaming };
  if (a.warning) return { kind: "warning" };
  if (a.unread > 0 && !muted) return { kind: "unread" };
  return null;
}

// ── placement (daemon conversations.moveSidebarItems mirrored) ───────

export interface Placement {
  sortOrder: number;
  parentId: string | null;
  pinned: boolean;
}

interface Entry { key: ItemKey; pinned: boolean; sortOrder: number }

export interface SidebarMaps {
  conversations: ReadonlyMap<string, ConversationSummary>;
  folders: ReadonlyMap<string, FolderSummary>;
}

export function parentOf(maps: SidebarMaps, item: SidebarItemRef): string | null | undefined {
  if (item.type === "conversation") {
    const c = maps.conversations.get(item.id);
    return c ? normParent(maps, c.folderId) : undefined;
  }
  const f = maps.folders.get(item.id);
  return f ? normParent(maps, f.parentId) : undefined;
}

export function pinnedOf(maps: SidebarMaps, item: SidebarItemRef): boolean | undefined {
  return item.type === "conversation" ? maps.conversations.get(item.id)?.pinned : maps.folders.get(item.id)?.pinned;
}

function normParent(maps: SidebarMaps, id: string | null | undefined): string | null {
  return id && maps.folders.has(id) ? id : null;
}

/** Siblings of one parent, pinned first then by sortOrder. */
export function placementEntries(maps: SidebarMaps, parentId: string | null): Entry[] {
  const out: Entry[] = [];
  for (const c of maps.conversations.values()) if (normParent(maps, c.folderId) === parentId) out.push({ key: convKey(c.id), pinned: c.pinned, sortOrder: c.sortOrder });
  for (const f of maps.folders.values()) if (normParent(maps, f.parentId) === parentId) out.push({ key: folderKey(f.id), pinned: f.pinned, sortOrder: f.sortOrder });
  return out.sort(compareSidebarOrder);
}

/** Folder ids of `folderId` and everything below it. */
export function descendantFolderIds(maps: SidebarMaps, folderId: string): Set<string> {
  const out = new Set<string>([folderId]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const f of maps.folders.values()) {
      if (f.parentId && out.has(f.parentId) && !out.has(f.id)) { out.add(f.id); grew = true; }
    }
  }
  return out;
}

/** Whether `candidate` is `folderId` or lies below it. */
export function isWithinFolder(maps: SidebarMaps, folderId: string, candidate: string | null): boolean {
  let cur = candidate;
  const seen = new Set<string>();
  while (cur && !seen.has(cur)) {
    if (cur === folderId) return true;
    seen.add(cur);
    cur = maps.folders.get(cur)?.parentId ?? null;
  }
  return false;
}

export interface MoveOptions { preservePinned?: boolean; placement?: "bottom" }

/**
 * Where `move_sidebar_items {items, parentId, before?, ...options}` will put
 * each item (tui/src/sidebar/optimisticmove.ts projectSidebarItemsMove).
 * Returns null when nothing can move.
 */
export function projectMove(
  maps: SidebarMaps,
  items: readonly SidebarItemRef[],
  parentId: string | null,
  before: SidebarItemRef | undefined,
  options: MoveOptions = {},
): Map<ItemKey, Placement> | null {
  const safeParent = normParent(maps, parentId);
  const seen = new Set<ItemKey>();
  const movable: SidebarItemRef[] = [];
  for (const item of items) {
    const key = itemKey(item);
    if (seen.has(key)) continue;
    seen.add(key);
    if (item.type === "conversation") {
      if (!maps.conversations.has(item.id)) continue;
    } else {
      if (!maps.folders.has(item.id)) continue;
      if (item.id === safeParent || isWithinFolder(maps, item.id, safeParent)) continue;
    }
    movable.push(item);
  }
  if (!movable.length) return null;

  const moving = new Set(movable.map(itemKey));
  const all = placementEntries(maps, safeParent);
  const dest = all.filter((e) => !moving.has(e.key));
  const preserved = options.preservePinned ? pinnedOf(maps, movable[0]!) : undefined;
  const homogeneous = preserved !== undefined && movable.every((i) => pinnedOf(maps, i) === preserved);
  const anchors = homogeneous ? dest.filter((e) => e.pinned === preserved) : dest;
  const beforeEntry = before && parentOf(maps, before) === safeParent ? anchors.find((e) => e.key === itemKey(before)) : undefined;
  const beforeIndex = beforeEntry ? anchors.indexOf(beforeEntry) : -1;
  const prev = beforeIndex > 0 ? anchors[beforeIndex - 1] : undefined;

  let start: number;
  let step: number;
  if (beforeEntry) {
    step = prev ? (beforeEntry.sortOrder - prev.sortOrder) / (movable.length + 1) : 1;
    start = prev ? prev.sortOrder + step : beforeEntry.sortOrder - movable.length;
  } else if (options.placement === "bottom") {
    const pool = homogeneous ? anchors : dest;
    const max = pool.reduce((m, e) => Math.max(m, e.sortOrder), -Infinity);
    start = max === -Infinity ? 0 : max + 1;
    step = 1;
  } else {
    start = topUnpinnedOrder(all.map((e) => ({ id: e.key, pinned: e.pinned, sortOrder: e.sortOrder }))) - movable.length;
    step = 1;
  }

  const out = new Map<ItemKey, Placement>();
  let order = start - step;
  for (const item of movable) {
    order += step;
    const pinned = options.preservePinned ? pinnedOf(maps, item) ?? false : false;
    out.set(itemKey(item), { sortOrder: order, parentId: safeParent, pinned });
  }
  return out;
}

/** sortOrder after a pin toggle: bottom of the pinned section, or top of the unpinned one. */
export function pinnedSortOrder(maps: SidebarMaps, item: SidebarItemRef, pinned: boolean): number {
  const parent = parentOf(maps, item) ?? null;
  const key = itemKey(item);
  const entries = placementEntries(maps, parent).map((e) => ({ id: e.key, pinned: e.pinned, sortOrder: e.sortOrder }));
  return pinned ? bottomPinnedOrder(entries, key) : topUnpinnedOrder(entries, key);
}
