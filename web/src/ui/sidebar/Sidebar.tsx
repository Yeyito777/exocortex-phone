/**
 * Sidebar page: search, nested folders, activity, pull-to-refresh, long-press
 * action menu with drag-to-move, multi-select, and empty/loading/error states.
 * Rows live in rows.tsx, menus in menus.tsx / MenuHost.tsx, sheets in sheets.tsx,
 * mutations in state/sidebar-actions.ts.
 */
import { useEffect, useRef, useState } from "preact/hooks";
import type { SidebarRow } from "../../state/sidebar";
import { itemRef, type ItemKey } from "../../state/sidebar-model";
import { useApp } from "../context";
import { TopBar } from "../common/TopBar";
import { VirtualList } from "../common/VirtualList";
import { IconClose, IconPin, IconPlus, IconRefresh, IconSearch, IconTrash } from "../icons";
import { closeMenu, drag, menu } from "./interaction";
import { MenuHost } from "./MenuHost";
import { openSidebarMenu, rectOf } from "./menus";
import { Row, rowHeight } from "./rows";
import { confirmDeleteMany, openMovePicker, openNewFolder } from "./open-sheets";
import { IconEllipsis, IconFolderMove, IconFolderPlus, IconPinOff } from "./sidebar-icons";
import { minuteClock, startMinuteClock } from "./time";
import "./sidebar.css";

export function Sidebar() {
  const app = useApp();
  const rows = app.sidebar.rows.value;
  const [query, setQuery] = useState(app.sidebar.search.peek());
  const searchRef = useRef<HTMLInputElement>(null);
  const searchTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const selecting = app.sidebarActions.selection.value !== null;
  const activeQuery = app.sidebar.search.value.trim();

  // One 60 s clock for every relative timestamp; resync on foreground.
  useEffect(() => {
    const stop = startMinuteClock();
    const off = app.bridge.on("app.state", (e) => { if (e.state === "active") minuteClock.value = Date.now(); });
    return () => { stop(); off(); };
  }, []);

  // Search cleared elsewhere (a folder hit opened in place): clear the field too.
  useEffect(() => app.sidebar.search.subscribe((v) => { if (!v && searchRef.current?.value) setQuery(""); }), []);

  const onQuery = (v: string) => {
    setQuery(v);
    if (searchTimer.current) clearTimeout(searchTimer.current);
    searchTimer.current = setTimeout(() => { app.sidebar.search.value = v; }, v ? 160 : 0);
  };

  // Scroll a revealed item into view (restore, clone, move, new folder).
  const reveal = app.sidebarActions.reveal.value;
  useEffect(() => {
    if (!reveal) return;
    const el = listRef.current;
    const raf = requestAnimationFrame(() => {
      if (!el) return;
      const list = app.sidebar.rows.peek();
      let top = 0;
      let found = false;
      for (const r of list) {
        if (r.key === reveal.key) { found = true; break; }
        top += rowHeight(r);
      }
      if (!found) return;
      const view = el.clientHeight;
      if (top < el.scrollTop + 8 || top + 58 > el.scrollTop + view - 60) {
        el.scrollTo({ top: Math.max(0, top - view / 3), behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
      }
    });
    return () => cancelAnimationFrame(raf);
  }, [reveal?.seq]);

  // Leaving the sidebar closes transient UI (menus, an unfinished drag).
  useEffect(() => app.ui.page.subscribe((p) => { if (p !== "sidebar") { closeMenu(); if (drag.peek()) drag.value = null; } }), []);

  const pull = usePullToRefresh(async () => {
    app.haptic("light");
    await app.sidebarActions.refresh().catch(() => {});
  });

  const loaded = app.sidebar.loaded.value || app.sidebar.fromCache.value;
  const empty = app.sidebar.conversations.value.size === 0 && app.sidebar.folders.value.size === 0;
  const searchEmpty = !!activeQuery && app.sidebar.searchCount.value === 0;

  return (
    <div class={`sidebar-page${selecting ? " selecting" : ""}`}>
      <TopBar
        page={1}
        left={selecting ? <button class="sb-bar-text" onClick={() => app.sidebarActions.endSelection()}>Done</button> : undefined}
        center={
          <label class="search-field">
            <IconSearch />
            <input
              ref={searchRef}
              value={query}
              placeholder="SEARCH CHATS"
              aria-label="Search conversations"
              type="search"
              enterkeyhint="search"
              autoCorrect="off"
              autoCapitalize="off"
              spellcheck={false}
              onInput={(e) => onQuery((e.target as HTMLInputElement).value)}
              onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); }}
            />
            {query && <button class="search-clear" aria-label="Clear search" onClick={() => { onQuery(""); searchRef.current?.blur(); }}><IconClose /></button>}
          </label>
        }
        right={selecting ? undefined : (
          <>
            <button class="icon-btn" aria-label="Sidebar actions" onClick={(e) => openSidebarMenu(app, rectOf(e.currentTarget as Element))}><IconEllipsis /></button>
            <button class="icon-btn" aria-label="New folder" onClick={() => openNewFolder(app)}><IconFolderPlus /></button>
            <button class="icon-btn" aria-label="New chat" onClick={() => { app.haptic("light"); app.openConversation(null, { folderId: null }); }}><IconPlus /></button>
          </>
        )}
      />
      <div class="sidebar-list-wrap">
        <div class="pull-indicator" style={{ height: `${pull.distance}px`, opacity: Math.min(1, pull.distance / 60) }}>
          {pull.refreshing ? <span class="spinner" /> : <IconRefresh style={{ transform: `rotate(${pull.distance * 3}deg)` }} />}
        </div>
        {!loaded && empty ? (
          <LoadingState />
        ) : empty && app.sidebar.loaded.value ? (
          <div class="sidebar-empty">
            <span class="sidebar-empty-title">No conversations</span>
            <button class="text-btn" onClick={() => app.openConversation(null)}>New chat</button>
          </div>
        ) : (
          <>
            <VirtualList
              class="sidebar-list"
              items={rows}
              height={rowHeight}
              keyOf={(r: SidebarRow) => r.key}
              render={(r: SidebarRow) => <Row row={r} query={activeQuery} listRef={listRef} />}
              footer={<SidebarFooter />}
              onTouchStart={pull.onTouchStart}
              onTouchMove={pull.onTouchMove}
              onTouchEnd={pull.onTouchEnd}
              scrollRef={(el: HTMLDivElement | null) => { listRef.current = el; pull.scrollRef.current = el; }}
            />
            {searchEmpty && (
              <div class="sidebar-empty sidebar-no-results" role="status">
                <IconSearch class="sidebar-empty-icon" />
                <span class="sidebar-empty-title">No Results</span>
                <span>Check the spelling or try a new search.</span>
              </div>
            )}
          </>
        )}
      </div>
      {selecting ? <SelectionBar /> : <ConnectionPill />}
      <MenuHost />
    </div>
  );
}

function LoadingState() {
  const app = useApp();
  const status = app.client.status.value;
  const ssh = app.ssh.value;
  const error = app.client.lastError.value;
  const sshDown = !!ssh && (ssh.state === "failed" || ssh.state === "waiting");
  if (error && (sshDown || status === "offline")) {
    return (
      <div class="sidebar-empty" role="alert">
        <span class="sidebar-empty-error">{ssh?.state === "failed" && ssh.error ? ssh.error : error}</span>
        <button class="text-btn" onClick={() => { app.haptic("light"); app.bridge.send("ssh.connect"); app.client.reconnect("retry"); }}>Retry</button>
      </div>
    );
  }
  const connected = !ssh || ssh.state === "connected";
  return (
    <div class="sidebar-empty" role="status">
      <span class="spinner" />
      <span>{connected && (status === "ready" || status === "handshaking") ? "Loading chats…" : connected ? "Connecting to the daemon…" : "Connecting to SSH…"}</span>
    </div>
  );
}

/** Daemon update status (pong.updateStatus, PAR-086) under the list. */
function SidebarFooter() {
  const app = useApp();
  const s = app.daemon.updateStatus.value;
  const label = s === "update_available" ? "↑ Daemon update available" : s === "restart_needed" ? "↻ Daemon restart needed" : null;
  return (
    <div class="sidebar-footer">
      {label && <div class="sb-update-status">{label}</div>}
    </div>
  );
}

function SelectionBar() {
  const app = useApp();
  const sel = app.sidebarActions.selection.value;
  if (!sel) return null;
  const keys = [...sel].filter((k) => app.sidebar.itemExists(k)) as ItemKey[];
  const n = keys.length;
  const allPinned = n > 0 && keys.every((k) => {
    const r = itemRef(k);
    return r.type === "conversation" ? app.sidebar.conversations.value.get(r.id)?.pinned : app.sidebar.folders.value.get(r.id)?.pinned;
  });
  return (
    <div class="sb-selectbar" role="toolbar" aria-label={`${n} selected`}>
      <div class="sb-select-count eyebrow">{n ? `${n} selected` : "Tap chats or folders to select"}</div>
      <div class="sb-select-actions">
        <button class="sb-select-btn" disabled={!n} onClick={() => openMovePicker(app, keys)}><IconFolderMove /><span>Move</span></button>
        <button class="sb-select-btn" disabled={!n} onClick={() => void app.sidebarActions.pinItems(keys)}>{allPinned ? <IconPinOff /> : <IconPin />}<span>{allPinned ? "Unpin" : "Pin"}</span></button>
        <button class="sb-select-btn" disabled={!n} onClick={() => openNewFolder(app, null, keys)}><IconFolderPlus /><span>Group</span></button>
        <button class="sb-select-btn destructive" disabled={!n} onClick={() => confirmDeleteMany(app, keys)}><IconTrash /><span>Delete</span></button>
      </div>
    </div>
  );
}

function ConnectionPill() {
  const app = useApp();
  const status = app.client.status.value;
  const ssh = app.ssh.value;
  if (status === "ready") return null;
  // The empty list shows its own state; the pill is for a populated (cached) list.
  if (!app.sidebar.loaded.value && !app.sidebar.fromCache.value) return null;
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
      if (!t || !s?.active || !el || refreshing || drag.peek() || menu.peek()) return;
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
