/** Sidebar page: search, nested folders, activity, pull-to-refresh, long-press actions. */
import { memo } from "preact/compat";
import { useEffect, useRef, useState } from "preact/hooks";
import type { ConversationSummary, Event, FolderSummary } from "../../daemon/types";
import type { ConvActivity, FolderActivity, SidebarRow } from "../../state/sidebar";
import { useApp } from "../context";
import { TopBar } from "../common/TopBar";
import { VirtualList } from "../common/VirtualList";
import { badgeCount, formatRelative } from "../format";
import { IconChevronRight, IconClose, IconFolder, IconFolderOpen, IconGear, IconMuted, IconPin, IconPlus, IconSearch, IconStar, IconTrash, IconCopy, IconRefresh } from "../icons";
import { confirmAction, openActionSheet } from "../overlay/overlay";
import type { App } from "../../state/app";
import "./sidebar.css";

const ROW_H = 58;
const HEADER_H = 32;
const DIVIDER_H = 9;
const INDENT = 14;

function rowHeight(r: SidebarRow): number {
  return r.kind === "header" ? HEADER_H : r.kind === "divider" ? DIVIDER_H : ROW_H;
}

export function Sidebar() {
  const app = useApp();
  const rows = app.sidebar.rows.value;
  const [query, setQuery] = useState(app.sidebar.search.peek());
  const searchRef = useRef<HTMLInputElement>(null);
  const searchTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [now, setNow] = useState(Date.now());

  // Relative times refresh once a minute.
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(t);
  }, []);

  const onQuery = (v: string) => {
    setQuery(v);
    if (searchTimer.current) clearTimeout(searchTimer.current);
    searchTimer.current = setTimeout(() => { app.sidebar.search.value = v; }, 160);
  };

  const pull = usePullToRefresh(async () => {
    app.haptic("light");
    await app.client.request({ type: "list_conversations" }, { accept: (e) => e.type === "conversations_list", timeoutMs: 20_000 }).catch(() => {});
  });

  const status = app.client.status.value;
  const loaded = app.sidebar.loaded.value || app.sidebar.fromCache.value;
  const ssh = app.ssh.value;

  return (
    <div class="sidebar-page">
      <TopBar
        page={1}
        left={<button class="icon-btn" aria-label="Settings" onClick={() => app.setPage("settings")}><IconGear /></button>}
        center={
          <label class="search-field">
            <IconSearch />
            <input
              ref={searchRef}
              value={query}
              placeholder="SEARCH CHATS"
              enterkeyhint="search"
              autoCorrect="off"
              autoCapitalize="off"
              spellcheck={false}
              onInput={(e) => onQuery((e.target as HTMLInputElement).value)}
            />
            {query && <button class="search-clear" aria-label="Clear search" onClick={() => { onQuery(""); searchRef.current?.blur(); }}><IconClose /></button>}
          </label>
        }
        right={<button class="icon-btn" aria-label="New chat" onClick={() => { app.haptic("light"); app.openConversation(null, { folderId: null }); }}><IconPlus /></button>}
      />
      <div class="sidebar-list-wrap">
        <div class="pull-indicator" style={{ height: `${pull.distance}px`, opacity: Math.min(1, pull.distance / 60) }}>
          {pull.refreshing ? <span class="spinner" /> : <IconRefresh style={{ transform: `rotate(${pull.distance * 3}deg)` }} />}
        </div>
        {!loaded ? (
          <div class="sidebar-empty">
            <span class="spinner" />
            <span>{status === "ready" || status === "handshaking" ? "Loading chats…" : ssh?.state === "connected" || !ssh ? "Connecting to the daemon…" : "Connecting to SSH…"}</span>
          </div>
        ) : rows.length === 0 ? (
          <div class="sidebar-empty">
            <span>{query ? "No matching chats" : "No conversations"}</span>
            {!query && <button class="text-btn" onClick={() => app.openConversation(null)}>New chat</button>}
          </div>
        ) : (
          <VirtualList
            class="sidebar-list"
            items={rows}
            height={rowHeight}
            keyOf={(r) => r.key}
            render={(r) => <Row row={r} now={now} />}
            footer={<div class="sidebar-footer" />}
            onTouchStart={pull.onTouchStart}
            onTouchMove={pull.onTouchMove}
            onTouchEnd={pull.onTouchEnd}
            scrollRef={pull.scrollRef}
          />
        )}
      </div>
      <ConnectionPill />
    </div>
  );
}

function ConnectionPill() {
  const app = useApp();
  const status = app.client.status.value;
  const ssh = app.ssh.value;
  if (status === "ready") return null;
  const text = ssh && ssh.state !== "connected"
    ? ssh.state === "waiting" ? `Offline · retrying${ssh.error ? ` · ${ssh.error}` : ""}` : ssh.state === "failed" ? `SSH failed${ssh.error ? ` · ${ssh.error}` : ""}` : "Connecting to whale…"
    : status === "handshaking" ? "Syncing…" : app.client.lastError.value ? `Reconnecting · ${app.client.lastError.value}` : "Connecting…";
  return (
    <div class="connection-pill" role="status">
      <span class="spinner" />
      <span class="connection-pill-text">{text}</span>
    </div>
  );
}

function Row({ row, now }: { row: SidebarRow; now: number }) {
  switch (row.kind) {
    case "header":
      return (
        <div class="sb-header eyebrow">
          {row.label === "Pinned" && <IconPin />}
          <span>{row.label}</span>
          {row.count !== undefined && <span class="sb-header-count">// {row.count}</span>}
        </div>
      );
    case "divider":
      return <div class="sb-divider" />;
    case "folder":
      return <FolderRowView folder={row.folder} depth={row.depth} open={row.open} />;
    case "conv":
      return <ConvRowView conv={row.conv} depth={row.depth} now={now} />;
  }
}

function ActivityDot({ kind, count }: { kind: "streaming" | "warning" | "unread" | null; count?: number }) {
  if (!kind) return null;
  return (
    <span class={`activity activity-${kind}`}>
      <span class="dot" />
      {count !== undefined && count > 1 && <span class="activity-count">{count}</span>}
    </span>
  );
}

const FolderRowView = memo(function FolderRowView({ folder, depth, open }: { folder: FolderSummary; depth: number; open: boolean }) {
  const app = useApp();
  const act: FolderActivity | undefined = app.sidebar.folderActivity.value.get(folder.id);
  const muted = app.sidebar.mutedFolders.value.has(folder.id);
  const kind = act?.streaming ? "streaming" : act?.warning ? "warning" : act?.unread && !muted ? "unread" : null;
  const press = usePress({
    onTap: () => { app.haptic("selection"); app.sidebar.toggleFolder(folder.id); },
    onLongPress: () => folderActions(app, folder),
  });
  return (
    <div class={`sb-row sb-folder${open ? " open" : ""}`} style={{ paddingLeft: `${8 + depth * INDENT}px` }} {...press}>
      <span class="sb-chevron"><IconChevronRight /></span>
      <span class="sb-folder-icon">{open ? <IconFolderOpen /> : <IconFolder />}</span>
      <span class="sb-main">
        <span class="sb-title">{folder.name}</span>
        <span class="meta">{act?.count ?? 0} {act?.count === 1 ? "chat" : "chats"}{muted ? " · muted" : ""}</span>
      </span>
      <ActivityDot kind={kind} {...(act?.streaming ? { count: act.streaming } : {})} />
      {!!act?.unread && !muted && <span class="sb-badge">{badgeCount(act.unread)}</span>}
      <button class="icon-btn sb-folder-new" aria-label={`New chat in ${folder.name}`} onClick={(e) => { e.stopPropagation(); app.haptic("light"); app.openConversation(null, { folderId: folder.id }); }}>
        <IconPlus />
      </button>
    </div>
  );
});

const ConvRowView = memo(function ConvRowView({ conv, depth, now }: { conv: ConversationSummary; depth: number; now: number }) {
  const app = useApp();
  const act: ConvActivity | undefined = app.sidebar.activity.value.get(conv.id);
  const selected = app.ui.openConvId.value === conv.id;
  const press = usePress({
    onTap: () => { app.haptic("light"); app.openConversation(conv.id); },
    onLongPress: () => conversationActions(app, conv),
  });
  const title = conv.title.trim() || (conv.streaming ? "New chat…" : "(empty)");
  return (
    <div class={`sb-row sb-conv${selected ? " selected" : ""}`} style={{ paddingLeft: `${12 + depth * INDENT}px` }} {...press} data-conv={conv.id}>
      <span class="sb-main">
        <span class="sb-title-line">
          {conv.marked && <span class="sb-star"><IconStar /></span>}
          <span class={`sb-title${conv.title.trim() ? "" : " placeholder"}`}>{title}</span>
          {conv.muted && <span class="sb-muted"><IconMuted /></span>}
        </span>
        <span class="meta">
          {formatRelative(conv.updatedAt, now)} · {conv.messageCount} {conv.messageCount === 1 ? "message" : "messages"}
          {act?.queued ? ` · ${act.queued} queued` : ""}
        </span>
      </span>
      {act && act.agents > 0 && <span class="sb-task agents">◆{act.agents > 1 ? badgeCount(act.agents) : ""}</span>}
      {act && act.commands > 0 && <span class="sb-task commands">${act.commands > 1 ? badgeCount(act.commands) : ""}</span>}
      {act && act.chrono > 0 && <span class="sb-task chrono">◷{act.chrono > 1 ? badgeCount(act.chrono) : ""}</span>}
      <ActivityDot kind={act?.kind ?? null} />
    </div>
  );
});

function conversationActions(app: App, conv: ConversationSummary): void {
  app.haptic("medium", 0.9);
  openActionSheet({
    title: conv.title || "Conversation",
    actions: [
      { label: conv.pinned ? "Unpin" : "Pin", icon: <IconPin />, run: () => mutate(app, { type: "pin_conversation", convId: conv.id, pinned: !conv.pinned }) },
      { label: conv.marked ? "Unmark" : "Mark", icon: <IconStar />, run: () => mutate(app, { type: "mark_conversation", convId: conv.id, marked: !conv.marked }) },
      { label: "Copy link", icon: <IconCopy />, run: () => app.copy(`exocortex://conversation/${conv.id}`) },
      {
        label: "Delete", icon: <IconTrash />, destructive: true,
        run: () => confirmAction({ title: "Delete chat?", message: "It moves to the daemon's undoable trash.", confirm: "Delete", run: () => mutate(app, { type: "delete_conversation", convId: conv.id }) }),
      },
    ],
  });
}

function folderActions(app: App, folder: FolderSummary): void {
  app.haptic("medium", 0.9);
  openActionSheet({
    title: folder.name,
    actions: [
      { label: "New chat here", icon: <IconPlus />, run: () => app.openConversation(null, { folderId: folder.id }) },
      { label: folder.pinned ? "Unpin folder" : "Pin folder", icon: <IconPin />, run: () => mutate(app, { type: "pin_folder", folderId: folder.id, pinned: !folder.pinned }) },
    ],
  });
}

/**
 * Sidebar mutations. Several are acknowledged only by their broadcast (no
 * reqId): mark → conversation_marked, delete → conversation_deleted, pin_folder
 * → sidebar_state_patched. Those resolve on the matching broadcast.
 */
async function mutate(app: App, cmd: Parameters<App["client"]["request"]>[0]): Promise<void> {
  const target = (cmd as { convId?: string; folderId?: string });
  const resolveOn = (e: Event): boolean => {
    if (cmd.type === "mark_conversation") return e.type === "conversation_marked" && e.convId === target.convId;
    if (cmd.type === "delete_conversation") return e.type === "conversation_deleted" && e.convId === target.convId;
    if (cmd.type === "pin_folder") return e.type === "sidebar_state_patched" && !!e.folders?.some((f) => f.id === target.folderId);
    if (cmd.type === "pin_conversation") return (e.type === "conversation_updated" && e.summary.id === target.convId) || (e.type === "sidebar_state_patched" && !!e.conversations?.some((c) => c.id === target.convId));
    return false;
  };
  try {
    await app.client.request(cmd, { accept: (e) => e.type === "ack", resolveOn });
  } catch (err) {
    app.ui.toast(err instanceof Error ? err.message : String(err), "error");
  }
}

// ── gestures ────────────────────────────────────────────────────────

/** Tap vs long press (0.5 s, cancelled by >10 px movement or scrolling). */
function usePress(handlers: { onTap(): void; onLongPress(): void }) {
  const state = useRef<{ x: number; y: number; timer: ReturnType<typeof setTimeout> | null; long: boolean; moved: boolean } | null>(null);
  const clear = () => {
    const s = state.current;
    if (s?.timer) clearTimeout(s.timer);
  };
  return {
    onTouchStart: (e: TouchEvent) => {
      const t = e.touches[0];
      if (!t) return;
      clear();
      const s = { x: t.clientX, y: t.clientY, timer: null as ReturnType<typeof setTimeout> | null, long: false, moved: false };
      s.timer = setTimeout(() => { s.long = true; handlers.onLongPress(); }, 500);
      state.current = s;
      (e.currentTarget as HTMLElement).classList.add("pressed");
    },
    onTouchMove: (e: TouchEvent) => {
      const t = e.touches[0];
      const s = state.current;
      if (!t || !s) return;
      if (Math.abs(t.clientX - s.x) > 10 || Math.abs(t.clientY - s.y) > 10) {
        s.moved = true;
        clear();
        (e.currentTarget as HTMLElement).classList.remove("pressed");
      }
    },
    onTouchEnd: (e: TouchEvent) => {
      (e.currentTarget as HTMLElement).classList.remove("pressed");
      clear();
    },
    onTouchCancel: (e: TouchEvent) => {
      (e.currentTarget as HTMLElement).classList.remove("pressed");
      clear();
      if (state.current) state.current.moved = true;
    },
    onClick: (e: MouseEvent) => {
      const s = state.current;
      state.current = null;
      if (s?.long || s?.moved) { e.preventDefault(); return; }
      handlers.onTap();
    },
    onContextMenu: (e: MouseEvent) => {
      e.preventDefault();
      if (!state.current?.long) handlers.onLongPress();
    },
  };
}

function usePullToRefresh(refresh: () => Promise<void>) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const start = useRef<{ y: number; active: boolean } | null>(null);
  const [distance, setDistance] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const THRESHOLD = 64;
  return {
    distance: refreshing ? 44 : distance,
    refreshing,
    scrollRef,
    onTouchStart: (e: TouchEvent) => {
      const t = e.touches[0];
      const el = scrollRef.current;
      start.current = t && el && el.scrollTop <= 0 ? { y: t.clientY, active: true } : null;
    },
    onTouchMove: (e: TouchEvent) => {
      const t = e.touches[0];
      const s = start.current;
      const el = scrollRef.current;
      if (!t || !s?.active || !el || refreshing) return;
      if (el.scrollTop > 0) { s.active = false; setDistance(0); return; }
      const d = Math.max(0, t.clientY - s.y);
      setDistance(Math.min(110, d * 0.55));
    },
    onTouchEnd: () => {
      const d = distance;
      start.current = null;
      setDistance(0);
      if (d >= THRESHOLD * 0.55 * 1.6 && !refreshing) {
        setRefreshing(true);
        void refresh().finally(() => setRefreshing(false));
      }
    },
  };
}
