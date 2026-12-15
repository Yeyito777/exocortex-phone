/**
 * Sidebar rows (OA:SidebarItemRow.swift, TUI:sidebar/render.ts): conversation
 * and folder rows with activity, badges, mute, selection, drag/drop states.
 */
import { useComputed } from "@preact/signals";
import { memo } from "preact/compat";
import type { FolderSummary } from "../../daemon/types";
import { convKey, displayTitle, folderIndicator, folderKey, markPrefix, type ActivityKind, type ItemKey } from "../../state/sidebar-model";
import type { SidebarRow } from "../../state/sidebar";
import { currentView } from "../../state/view";
import { useApp } from "../context";
import { badgeCount } from "../format";
import { IconBellOff, IconChat, IconCheckCircle, IconChevronRight, IconCircle, IconFolderFill, IconFolderOpen, IconPin, IconPlus, IconStar } from "../icons";
import { openActionSheet } from "../overlay/overlay";
import { beginDrag, cancelDrag, drag, endDrag, menu, moveDrag, closeMenu } from "./interaction";
import { openConversationMenu, openFolderMenu, rectOf } from "./menus";
import { DRAG_START_PX, usePress } from "./press";
import { formatAgo, minuteClock } from "../time";

const INDENT = 14;

/**
 * Row heights for the virtual list at a text scale. A row holds a 15pt title
 * and an 11pt meta line (line height 1.5): 58pt at the default size, growing
 * with the text above it so nothing clips. One function per scale, so the
 * list recomputes its offsets only when the scale changes.
 */
export function rowHeights(scale: number): (r: SidebarRow) => number {
  let fn = heightFns.get(scale);
  if (!fn) {
    const row = Math.max(58, Math.ceil((15 + 11) * 1.5 * scale + 2 + 17));
    const header = Math.max(32, Math.ceil(10 * 1.5 * scale + 17));
    fn = (r) => (r.kind === "header" ? header : r.kind === "divider" ? 11 : row);
    heightFns.set(scale, fn);
  }
  return fn;
}
const heightFns = new Map<number, (r: SidebarRow) => number>();

export function Row({ row, query, listRef }: { row: SidebarRow; query: string; listRef: { current: HTMLElement | null } }) {
  switch (row.kind) {
    case "header":
      return (
        <div class="sb-header eyebrow">
          {row.label === "Pinned" && <IconPin />}
          <span>{row.label}</span>
          {row.count !== undefined && row.count > 0 && <span class="sb-header-count">// {row.count.toLocaleString("en-US")}</span>}
        </div>
      );
    case "divider":
      return <div class="sb-divider" style={{ paddingLeft: `${12 + row.depth * INDENT}px` }} />;
    case "folder":
      return <FolderRow folder={row.folder} depth={row.depth} open={row.open} searching={!!query} listRef={listRef} />;
    case "conv":
      return <ConvRow id={row.id} depth={row.depth} query={query} listRef={listRef} />;
  }
}

export function ActivityDot({ kind, count, label }: { kind: ActivityKind | null; count?: number | undefined; label?: string }) {
  if (!kind) return null;
  const text = label ?? (kind === "streaming" ? "Working" : kind === "warning" ? "Waiting" : "Unread");
  return (
    <span class={`activity activity-${kind}`} role="img" aria-label={count && count > 1 ? `${text}: ${count}` : text}>
      <span class="dot" />
      {count !== undefined && count > 1 && <span class="activity-count">{badgeCount(count)}</span>}
    </span>
  );
}

/** ◆ subagents · ◷ Chrono · $ background commands (a count of 1 shows the bare symbol). */
function TaskBadges({ agents, chrono, commands, onAgents }: { agents: number; chrono: number; commands: number; onAgents?: (() => void) | undefined }) {
  return (
    <>
      {agents > 0 && (onAgents
        ? <button class="sb-task agents tappable" aria-label={`${agents} subagent${agents === 1 ? "" : "s"}. Open`} onClick={(e) => { e.stopPropagation(); onAgents(); }} onTouchStart={(e) => e.stopPropagation()}>◆{agents > 1 ? badgeCount(agents) : ""}</button>
        : <span class="sb-task agents" aria-label={`${agents} subagents`}>◆{agents > 1 ? badgeCount(agents) : ""}</span>)}
      {chrono > 0 && <span class="sb-task chrono" aria-label={`${chrono} scheduled`}>◷{chrono > 1 ? badgeCount(chrono) : ""}</span>}
      {commands > 0 && <span class="sb-task commands" aria-label={`${commands} background commands`}>${commands > 1 ? badgeCount(commands) : ""}</span>}
    </>
  );
}

function Highlight({ text, query }: { text: string; query: string }) {
  if (!query) return <>{text}</>;
  const i = text.toLowerCase().indexOf(query.toLowerCase());
  if (i < 0) return <>{text}</>;
  return <>{text.slice(0, i)}<mark class="sb-hit">{text.slice(i, i + query.length)}</mark>{text.slice(i + query.length)}</>;
}

/** Shared press wiring: long press → menu (or select mode toggle), hold-move → drag. */
function useRowPress(key: ItemKey, title: string, onTap: () => void, openActions: (el: HTMLElement) => boolean, listRef: { current: HTMLElement | null }) {
  const app = useApp();
  const selecting = app.sidebarActions.selection.value !== null;
  return usePress({
    noLongPress: selecting,
    onTap: () => {
      if (app.sidebarActions.selection.peek()) app.sidebarActions.toggleSelected(key);
      else onTap();
    },
    onLongPress: (el) => {
      if (app.ui.sheetOpen.peek() || menu.peek()) return false;
      app.haptic("medium", 0.9);
      return openActions(el.closest(".vrow") ?? el);
    },
    onHoldMove: (x, y, dist) => {
      if (drag.peek()) moveDrag(x, y);
      else if (dist >= DRAG_START_PX && menu.peek()?.sourceKey === key) beginDrag(app, key, title, listRef.current, x, y);
    },
    // Lifting without dragging leaves the menu open for a tap.
    onHoldEnd: () => { if (drag.peek()) endDrag(); },
    onHoldCancel: () => { if (drag.peek()) cancelDrag(); else closeMenu(); },
  });
}

/** The sidebar follows the Chat view setting (the TUI's chatViewActive without a focused conversation). */
function chatViewOn(app: ReturnType<typeof useApp>): boolean {
  return currentView(app.viewFlags(), true) === "chat";
}

const ConvRow = memo(function ConvRow({ id, depth, query, listRef }: { id: string; depth: number; query: string; listRef: { current: HTMLElement | null } }) {
  const app = useApp();
  const conv = useComputed(() => app.sidebar.conversations.value.get(id)).value;
  const act = useComputed(() => app.sidebar.activity.value.get(id)).value;
  const key = convKey(id);
  const open = app.ui.openConvId.value === id;
  const now = minuteClock.value;
  const sel = app.sidebarActions.selection.value;
  const d = drag.value;
  const lifted = menu.value?.sourceKey === key || d?.key === key;
  const edge = d?.target?.kind === "reorder" && d.target.key === key ? d.target.edge : null;
  const flash = app.sidebarActions.reveal.value;
  const title = conv ? displayTitle(conv) : "";

  const press = useRowPress(key, title, () => {
    app.haptic("light");
    app.openConversation(id);
  }, (el) => openConversationMenu(app, id, rectOf(el)), listRef);
  if (!conv) return null;
  const mark = markPrefix(conv.title);
  const subagents = (conv.tasks ?? []).filter((t) => t.kind === "subagent");
  const openAgents = subagents.length ? () => {
    if (subagents.length === 1) { app.openConversation(subagents[0]!.id); return; }
    openActionSheet({ title: "Subagents", actions: subagents.map((t) => ({ label: t.title || t.id, icon: <IconChat />, run: () => app.openConversation(t.id) })) });
  } : undefined;
  // In Chat a red count replaces the unread dot. Working stays visible alongside it.
  const chat = chatViewOn(app);
  const messages = chat ? act?.messages ?? 0 : 0;
  const meta = `${formatAgo(conv.updatedAt, now)} · ${conv.messageCount.toLocaleString("en-US")} ${conv.messageCount === 1 ? "message" : "messages"}${act?.queued ? ` · ${act.queued} queued` : ""}`;
  return (
    <div
      class={`sb-row sb-conv${open ? " selected" : ""}${lifted ? " lifted" : ""}${sel?.has(key) ? " checked" : ""}${flash?.flash && flash.key === key ? " flash" : ""}`}
      style={{ paddingLeft: `${12 + depth * INDENT}px` }}
      data-sb-key={key}
      role="button"
      aria-label={`${conv.pinned ? "Pinned, " : ""}${conv.marked ? "Marked, " : ""}${title}, ${meta}${messages ? `, ${messages} unread message${messages === 1 ? "" : "s"}` : act?.kind === "unread" ? ", unread" : ""}${act?.kind === "streaming" ? ", working" : ""}`}
      {...(sel ? { "aria-pressed": sel.has(key) } : {})}
      {...press}
      key={flash?.flash && flash.key === key ? `flash-${flash.seq}` : "row"}
    >
      {sel && <span class="sb-check">{sel.has(key) ? <IconCheckCircle /> : <IconCircle />}</span>}
      <span class="sb-main">
        <span class="sb-title-line">
          {conv.pinned && (depth > 0 || !!query) && <span class="sb-pin" aria-hidden="true"><IconPin /></span>}
          {conv.marked && <span class="sb-star" aria-hidden="true"><IconStar /></span>}
          {mark && <span class="sb-mark" aria-hidden="true">{mark}</span>}
          <span class={`sb-title${conv.title.trim() ? "" : " placeholder"}`}><Highlight text={title} query={query} /></span>
          {conv.muted && <span class="sb-muted" aria-label="Muted"><IconBellOff /></span>}
        </span>
        <span class="meta">{meta}</span>
      </span>
      <span class="sb-trail">
        {(!chat || act?.kind === "streaming") && <ActivityDot kind={act?.kind ?? null} />}
        {act && <TaskBadges agents={act.agents} chrono={act.chrono} commands={act.commands} onAgents={sel ? undefined : openAgents} />}
        {chat && messages > 0 && <span class="sb-badge" aria-hidden="true">{badgeCount(messages)}</span>}
      </span>
      {edge && <span class={`sb-drop-line ${edge}`} aria-hidden="true" />}
    </div>
  );
});

const FolderRow = memo(function FolderRow({ folder, depth, open, searching, listRef }: { folder: FolderSummary; depth: number; open: boolean; searching: boolean; listRef: { current: HTMLElement | null } }) {
  const app = useApp();
  const key = folderKey(folder.id);
  const act = useComputed(() => app.sidebar.folderActivity.value.get(folder.id)).value;
  const muted = app.sidebar.mutedFolders.value.has(folder.id);
  const sel = app.sidebarActions.selection.value;
  const d = drag.value;
  const lifted = menu.value?.sourceKey === key || d?.key === key;
  const dropTarget = d?.target?.kind === "folder" && d.target.id === folder.id;
  const flash = app.sidebarActions.reveal.value;
  // An open folder's children list their own badges right below (TUI): no aggregate then.
  const showAggregate = !open || searching;
  // Chat shows streaming and unread message totals independently.
  const chat = chatViewOn(app);
  const ind = showAggregate && (!chat || act?.streaming) ? folderIndicator(act, muted) : null;
  const unread = showAggregate && !muted ? (chat ? act?.unreadMessages ?? 0 : act?.unread ?? 0) : 0;
  const press = useRowPress(key, folder.name, () => {
    app.haptic("selection");
    if (searching) {
      // A folder found by search opens where it lives.
      app.sidebar.search.value = "";
      app.sidebar.toggleFolder(folder.id, true);
      app.sidebarActions.revealItem(key, true);
      return;
    }
    app.sidebar.toggleFolder(folder.id);
  }, (el) => openFolderMenu(app, folder.id, rectOf(el)), listRef);
  const count = act?.count ?? 0;
  return (
    <div
      class={`sb-row sb-folder${open ? " open" : ""}${lifted ? " lifted" : ""}${dropTarget ? " drop-target" : ""}${sel?.has(key) ? " checked" : ""}${flash?.flash && flash.key === key ? " flash" : ""}`}
      style={{ paddingLeft: `${8 + depth * INDENT}px` }}
      data-sb-key={key}
      role="button"
      aria-label={`Folder ${folder.name}, ${count} ${count === 1 ? "chat" : "chats"}${unread ? `, ${unread} unread ${chat ? "message" : "conversation"}${unread === 1 ? "" : "s"}` : ""}`}
      aria-expanded={searching ? undefined : open}
      {...(sel ? { "aria-pressed": sel.has(key) } : {})}
      {...press}
      key={flash?.flash && flash.key === key ? `flash-${flash.seq}` : "row"}
    >
      {sel && <span class="sb-check">{sel.has(key) ? <IconCheckCircle /> : <IconCircle />}</span>}
      <span class="sb-chevron"><IconChevronRight /></span>
      <span class="sb-folder-icon">{open ? <IconFolderOpen /> : <IconFolderFill />}</span>
      <span class="sb-main">
        <span class="sb-title-line">
          {folder.pinned && (depth > 0 || searching) && <span class="sb-pin" aria-hidden="true"><IconPin /></span>}
          <span class="sb-title">{folder.name || "Folder"}</span>
          {folder.muted && <span class="sb-muted" aria-label="Muted"><IconBellOff /></span>}
        </span>
        <span class="meta sb-folder-meta">{searching ? app.sidebar.folderPath(folder.parentId).toUpperCase() + " · " : ""}{count.toLocaleString("en-US")} {count === 1 ? "CHAT" : "CHATS"}</span>
      </span>
      <span class="sb-trail">
        {ind && <ActivityDot kind={ind.kind} count={ind.count} />}
        {showAggregate && act && <TaskBadges agents={act.agents} chrono={act.chrono} commands={act.commands} />}
        {unread > 0 && <span class="sb-badge" aria-hidden="true">{badgeCount(unread)}</span>}
      </span>
      {!sel && (
        <button
          class="icon-btn sb-folder-new"
          aria-label={`New chat in ${folder.name}`}
          onTouchStart={(e) => e.stopPropagation()}
          onClick={(e) => { e.stopPropagation(); app.haptic("light"); app.openConversation(null, { folderId: folder.id }); }}
        >
          <IconPlus />
        </button>
      )}
    </div>
  );
});
