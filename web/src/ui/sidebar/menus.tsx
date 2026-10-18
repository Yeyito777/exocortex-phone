/**
 * Menu contents: conversation long press (PAR-067/068), folder long press
 * (PAR-078 quick actions) and the sidebar header "…" menu (PAR-064).
 * Pin / Mark / Mute apply at once and dismiss; Delete dismisses, then confirms.
 */
import type { App } from "../../state/app";
import { convKey, folderKey, type ItemKey } from "../../state/sidebar-model";
import { IconPin, IconPlus, IconTrash } from "../icons";
import { openMenu, type MenuItem, type Rect } from "./interaction";
import {
  confirmDeleteConversation,
  confirmDeleteFolder,
  openFolderInspector,
  openMovePicker,
  openNewFolder,
  openRenameConversation,
  openRenameFolder,
} from "./open-sheets";
import {
  IconBell,
  IconBellOff,
  IconChecklist,
  IconClone,
  IconDoc,
  IconFolderMove,
  IconFolderPlus,
  IconGearSmall,
  IconHash,
  IconJump,
  IconPencil,
  IconPinOff,
  IconRedo,
  IconStarLine,
  IconStarOff,
  IconUndo,
} from "./sidebar-icons";

export function openConversationMenu(app: App, convId: string, anchor: Rect): boolean {
  const conv = app.sidebar.conversations.peek().get(convId);
  if (!conv) return false;
  const a = app.sidebarActions;
  const quick: MenuItem[] = [
    { label: conv.pinned ? "Unpin" : "Pin", tone: "accent", icon: conv.pinned ? <IconPinOff /> : <IconPin />, run: () => void a.pinConversation(convId, !conv.pinned) },
    { label: conv.marked ? "Unmark" : "Mark", tone: "warning", icon: conv.marked ? <IconStarOff /> : <IconStarLine />, run: () => void a.markConversation(convId, !conv.marked) },
    { label: conv.muted ? "Unmute" : "Mute", tone: "secondary-accent", icon: conv.muted ? <IconBell /> : <IconBellOff />, run: () => void a.muteConversation(convId, !conv.muted) },
  ];
  const items: MenuItem[] = [
    { label: "Rename…", tone: "accent", icon: <IconPencil />, wantsKeyboard: true, run: () => openRenameConversation(app, convId) },
    { label: "Move to folder…", tone: "accent", icon: <IconFolderMove />, run: () => openMovePicker(app, [convKey(convId)]) },
    { label: "Clone", tone: "accent", icon: <IconClone />, run: () => void a.cloneConversation(convId) },
    { label: "Select", tone: "accent", icon: <IconChecklist />, run: () => a.startSelection(convKey(convId)) },
    { label: "Copy id", tone: "muted", icon: <IconHash />, run: () => app.copy(convId) },
    { label: "Delete", tone: "error", destructive: true, icon: <IconTrash />, run: () => confirmDeleteConversation(app, convId) },
  ];
  openMenu({ anchor, cutout: true, quick, items, sourceKey: convKey(convId), label: "Conversation actions" });
  return true;
}

export function openFolderMenu(app: App, folderId: string, anchor: Rect): boolean {
  const f = app.sidebar.folders.peek().get(folderId);
  if (!f) return false;
  const a = app.sidebarActions;
  const quick: MenuItem[] = [
    { label: f.pinned ? "Unpin" : "Pin", tone: "accent", icon: f.pinned ? <IconPinOff /> : <IconPin />, run: () => void a.pinFolder(folderId, !f.pinned) },
    { label: f.muted ? "Unmute" : "Mute", tone: "secondary-accent", icon: f.muted ? <IconBell /> : <IconBellOff />, run: () => void a.muteFolder(folderId, !f.muted) },
    { label: "New chat", tone: "accent", icon: <IconPlus />, run: () => app.openConversation(null, { folderId }) },
  ];
  const items: MenuItem[] = [
    { label: "Rename…", tone: "accent", icon: <IconPencil />, wantsKeyboard: true, run: () => openRenameFolder(app, folderId) },
    { label: "New subfolder…", tone: "accent", icon: <IconFolderPlus />, wantsKeyboard: true, run: () => openNewFolder(app, folderId) },
    { label: "Move to folder…", tone: "accent", icon: <IconFolderMove />, run: () => openMovePicker(app, [folderKey(folderId)]) },
    { label: "Instructions & info", tone: "accent", icon: <IconDoc />, run: () => openFolderInspector(app, folderId) },
    { label: "Delete…", tone: "error", destructive: true, icon: <IconTrash />, run: () => confirmDeleteFolder(app, folderId) },
  ];
  openMenu({ anchor, cutout: true, quick, items, sourceKey: folderKey(folderId), label: "Folder actions" });
  return true;
}

/** Header "…": Select, Next unread, Undo/Redo deletion, Settings. */
export function openSidebarMenu(app: App, anchor: Rect): void {
  const a = app.sidebarActions;
  const next = a.nextAttention();
  openMenu({
    anchor,
    cutout: false,
    align: "end",
    label: "Sidebar actions",
    items: [
      { label: "Select chats", tone: "accent", icon: <IconChecklist />, run: () => a.startSelection() },
      {
        label: "Next unread", tone: "success", icon: <IconJump />, disabled: !next,
        run: () => { if (next) { a.revealItem(convKey(next)); app.openConversation(next); } },
      },
      { label: "Undo last deletion", tone: "accent", icon: <IconUndo />, run: () => void a.undoDelete() },
      { label: "Redo deletion", tone: "accent", icon: <IconRedo />, run: () => void a.redoDelete() },
      { label: "Settings", tone: "muted", icon: <IconGearSmall />, run: () => app.setPage("settings") },
    ],
  });
}

export function rectOf(el: Element): Rect {
  const r = el.getBoundingClientRect();
  return { left: r.left, top: r.top, width: r.width, height: r.height };
}

export type { ItemKey };
