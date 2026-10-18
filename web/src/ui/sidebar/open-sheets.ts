/** The sidebar's sheets (./sheets.tsx: prompts, rename + marks, move picker, folder inspector) are a lazy chunk. */
import type { App } from "../../state/app";
import type { ItemKey } from "../../state/sidebar-model";
import { lazy, openLazy } from "../lazy";

const sheets = lazy(() => import("./sheets"));

export const openNewFolder = (app: App, parentId: string | null = null, items: readonly ItemKey[] = []) => openLazy(sheets, (m) => m.openNewFolder(app, parentId, items));
export const openRenameFolder = (app: App, folderId: string) => openLazy(sheets, (m) => m.openRenameFolder(app, folderId));
export const confirmDeleteFolder = (app: App, folderId: string) => openLazy(sheets, (m) => m.confirmDeleteFolder(app, folderId));
export const openFolderInspector = (app: App, folderId: string) => openLazy(sheets, (m) => m.openFolderInspector(app, folderId));
export const openRenameConversation = (app: App, convId: string) => openLazy(sheets, (m) => m.openRenameConversation(app, convId));
export const confirmDeleteConversation = (app: App, convId: string) => openLazy(sheets, (m) => m.confirmDeleteConversation(app, convId));
export const confirmDeleteMany = (app: App, keys: readonly ItemKey[]) => openLazy(sheets, (m) => m.confirmDeleteMany(app, keys));
export const openMovePicker = (app: App, keys: readonly ItemKey[], onMoved?: () => void) => openLazy(sheets, (m) => m.openMovePicker(app, keys, onMoved));
