/**
 * Sidebar mutations and organisation state (owned by App as `app.sidebarActions`).
 *
 * Every mutation is optimistic where the daemon's placement rules are known
 * (pin, mark, mute, rename, move, delete) and *verified*: most sidebar commands
 * have no ack and are silent on failure, so each one is followed on the same
 * channel by a `ping {reqId, updateStatusOnly}` barrier. The daemon applies
 * sidebar commands synchronously and in order, so by the pong every broadcast
 * of the command has arrived; an edit still not shown then was not applied
 * (PAR-074): the sidebar is refreshed and the user told. Commands that ack
 * (rename, generate_title, create/rename folder) resolve on their ack.
 *
 * Daemon reply map (daemon/src/handler.ts): mark → conversation_marked;
 * pin/pin_folder/mute_folder/pin_sidebar_items/move_sidebar_items/create/rename/
 * delete folder → sidebar_state_patched; mute → conversation_updated;
 * delete → conversation_deleted; clone/undo/redo → conversation_restored{reqId};
 * a refused move → conversations_list{reqId}; async undo/redo → ack on
 * supporting daemons, otherwise restore events or a patch (no barrier).
 */
import { batch, effect, signal } from "@preact/signals";
import type { CommandInput, ConversationSummary, Event, FolderSummary, SidebarItemRef } from "../daemon/types";
import { DaemonError, RequestTimeoutError } from "../daemon/client";
import type { App } from "./app";
import {
  convKey,
  descendantFolderIds,
  displayTitle,
  folderKey,
  itemKey,
  itemRef,
  pinnedSortOrder,
  projectMove,
  toggleMark,
  type ItemKey,
  type MoveOptions,
} from "./sidebar-model";
import type { ExpectedFields, PendingEdit } from "./sidebar-pending";

export const NOT_APPLIED = "The daemon did not apply this sidebar change. The sidebar has been refreshed.";
export const NO_ACK = "No acknowledgement received. Check the conversation before retrying; the command may have been accepted.";
const FOLDER_TIMEOUT_MS = 12_000;
const SNACKBAR_MS = 6000;

export interface Snackbar {
  id: number;
  text: string;
  action?: { label: string; run(): void };
}

export interface RevealRequest {
  key: ItemKey;
  seq: number;
  /** Briefly highlight the row once it is on screen. */
  flash?: boolean;
}

interface MutateOptions {
  /** Optimistic edit; the request succeeds only once the daemon shows it. */
  edit?: { label: string; expected: Map<ItemKey, ExpectedFields>; answeredBy?: (e: Event) => boolean };
  /** The daemon acks this command (no barrier needed). */
  ack?: boolean;
  /** Resolve on a broadcast answer (uncorrelated). */
  resolveOn?: (e: Event) => boolean;
  /** Correlated answers besides ack/pong. */
  accept?: (e: Event) => boolean;
  /** Postcondition for commands without an edit (checked after the barrier). */
  verify?: () => boolean;
  /** move_sidebar_items: a correlated conversations_list means the move was refused. */
  refusedByList?: boolean;
  /** No barrier (async daemon handlers such as undo/redo). */
  noBarrier?: boolean;
  timeoutMs?: number;
  /** Toast prefix on failure, e.g. "Could not pin". */
  failure: string;
  /** Message when refused by list (move). */
  refusedMessage?: string;
  /** Throw the failure (daemon error as is) instead of toasting it: slash commands report in the composer. */
  throws?: boolean;
}

/** How a caller wants a failed mutation reported. */
export interface ReportOptions {
  /** Throw instead of showing a toast (the daemon's own error when it sent one). */
  throws?: boolean;
}

export class SidebarActions {
  /** Multi-select mode: selected item keys, or null when not selecting. */
  readonly selection = signal<ReadonlySet<ItemKey> | null>(null);
  readonly snackbar = signal<Snackbar | null>(null);
  readonly reveal = signal<RevealRequest | null>(null);
  /** Unread state of a conversation just before it was opened (PAR-088). */
  readonly unreadAtOpen = new Map<string, boolean>();
  private snackSeq = 0;
  private snackTimer: ReturnType<typeof setTimeout> | null = null;
  private revealSeq = 0;
  private readonly disposers: (() => void)[] = [];

  constructor(private readonly app: App) {}

  /** Watchers that need the running app (called from App.start). */
  start(): void {
    let prevAuth: ReadonlyMap<string, ConversationSummary> | null = null;
    let prevOpen: string | null = null;
    this.disposers.push(
      // The open conversation disappears (deleted elsewhere, patch removal, or absent
      // from the first authoritative list after a cold start): show the empty chat page.
      effect(() => {
        const auth = this.app.sidebar.authConversations.value;
        const loaded = this.app.sidebar.loaded.value;
        const open = this.app.ui.openConvId.value;
        const wasThere = prevAuth?.has(open ?? "") ?? false;
        const firstLoad = loaded && prevAuth === null;
        if (loaded) prevAuth = auth;
        if (!open || !loaded || open.startsWith("pending:") || auth.has(open) || this.app.sidebar.isOptimistic(open)) return;
        if (!wasThere && !firstLoad) return;
        queueMicrotask(() => this.forgetOpen(open));
      }),
      // Record unread-at-open for the reading position (the daemon clears unread on open).
      effect(() => {
        const open = this.app.ui.openConvId.value;
        if (open === prevOpen) return;
        prevOpen = open;
        if (!open) return;
        const conv = this.app.sidebar.conversations.peek().get(open);
        this.unreadAtOpen.set(open, !!conv?.unread);
        if (this.unreadAtOpen.size > 50) this.unreadAtOpen.delete(this.unreadAtOpen.keys().next().value!);
      }),
    );
  }

  dispose(): void {
    for (const d of this.disposers.splice(0)) d();
    if (this.snackTimer) clearTimeout(this.snackTimer);
  }

  private forgetOpen(convId: string): void {
    if (this.app.ui.openConvId.peek() !== convId || this.app.sidebar.authConversations.peek().has(convId)) return;
    batch(() => {
      this.app.ui.openConvId.value = null;
      this.app.sidebar.removeQueuedFor(convId);
    });
    this.app.transcripts.forget(convId);
    this.app.ui.save();
  }

  // ── conversations ─────────────────────────────────────────────────

  async pinConversation(convId: string, pinned: boolean): Promise<boolean> {
    const sb = this.app.sidebar;
    const conv = sb.conversations.peek().get(convId);
    if (!conv || conv.pinned === pinned) return false;
    const key = convKey(convId);
    const sortOrder = pinnedSortOrder(this.maps(), { type: "conversation", id: convId }, pinned);
    const expected = new Map([[key, { pinned, sortOrder }]]);
    return this.mutate({ type: "pin_conversation", convId, pinned }, {
      edit: { label: displayTitle(conv), expected, answeredBy: patchPlaces(expected) },
      failure: pinned ? "Could not pin" : "Could not unpin",
    });
  }

  async markConversation(convId: string, marked: boolean): Promise<boolean> {
    const conv = this.app.sidebar.conversations.peek().get(convId);
    if (!conv || conv.marked === marked) return false;
    return this.mutate({ type: "mark_conversation", convId, marked }, {
      edit: { label: displayTitle(conv), expected: new Map([[convKey(convId), { marked }]]) },
      failure: marked ? "Could not mark" : "Could not unmark",
    });
  }

  async muteConversation(convId: string, muted: boolean): Promise<boolean> {
    const conv = this.app.sidebar.conversations.peek().get(convId);
    if (!conv || (conv.muted === true) === muted) return false;
    return this.mutate({ type: "mute_conversation", convId, muted }, {
      edit: { label: displayTitle(conv), expected: new Map([[convKey(convId), { muted }]]) },
      failure: muted ? "Could not mute" : "Could not unmute",
    });
  }

  async renameConversation(convId: string, title: string, report: ReportOptions = {}): Promise<boolean> {
    const conv = this.app.sidebar.conversations.peek().get(convId);
    const next = title.trim();
    if (!conv || !next || next === conv.title) return false;
    return this.mutate({ type: "rename_conversation", convId, title: next }, {
      ack: true,
      edit: { label: displayTitle(conv), expected: new Map([[convKey(convId), { title: next }]]), answeredBy: (e) => e.type === "conversation_updated" && e.summary.id === convId },
      failure: "Could not rename",
      ...report,
    });
  }

  /** Set (or toggle off) an emoji mark prefix (PAR-083); a rename under the hood. */
  setEmojiMark(convId: string, emoji: string | null): Promise<boolean> {
    const conv = this.app.sidebar.conversations.peek().get(convId);
    if (!conv) return Promise.resolve(false);
    const title = toggleMark(conv.title || "Untitled chat", emoji);
    return this.renameConversation(convId, title || "Untitled chat");
  }

  async generateTitle(convId: string, report: ReportOptions = {}): Promise<boolean> {
    return this.mutate({ type: "generate_title", convId }, { ack: true, failure: "Could not generate a title", ...report });
  }

  async cloneConversation(convId: string): Promise<string | null> {
    let clone: string | null = null;
    const ok = await this.mutate({ type: "clone_conversation", convId }, {
      accept: (e) => {
        if (e.type !== "conversation_restored") return false;
        clone = e.summary.id;
        return true;
      },
      noBarrier: true,
      failure: "Could not clone",
    });
    if (ok && clone) {
      this.revealItem(convKey(clone), true);
      this.app.ui.toast("Cloned");
    }
    return ok ? clone : null;
  }

  // ── pin / move / delete (conversations and folders) ───────────────

  async pinFolder(folderId: string, pinned: boolean): Promise<boolean> {
    const f = this.app.sidebar.folders.peek().get(folderId);
    if (!f || f.pinned === pinned) return false;
    const key = folderKey(folderId);
    const sortOrder = pinnedSortOrder(this.maps(), { type: "folder", id: folderId }, pinned);
    const expected = new Map([[key, { pinned, sortOrder }]]);
    return this.mutate({ type: "pin_folder", folderId, pinned }, {
      edit: { label: f.name, expected, answeredBy: patchPlaces(expected) },
      failure: pinned ? "Could not pin" : "Could not unpin",
    });
  }

  async muteFolder(folderId: string, muted: boolean): Promise<boolean> {
    const f = this.app.sidebar.folders.peek().get(folderId);
    if (!f || (f.muted === true) === muted) return false;
    const key = folderKey(folderId);
    return this.mutate({ type: "mute_folder", folderId, muted }, {
      edit: { label: f.name, expected: new Map([[key, { muted }]]) },
      failure: muted ? "Could not mute" : "Could not unmute",
    });
  }

  /** Multi-select pin: all pinned → unpin all, otherwise pin all (PAR-075). */
  async pinItems(keys: readonly ItemKey[]): Promise<boolean> {
    const maps = this.maps();
    const items = keys.map(itemRef).filter((i) => this.pinnedOf(i) !== undefined);
    if (!items.length) return false;
    const pinned = !items.every((i) => this.pinnedOf(i) === true);
    // Pinning appends to the pinned section; unpinning prepends to the unpinned one.
    // Apply in visual order (reversed for unpin) so the block keeps its order.
    const order = pinned ? items : [...items].reverse();
    const expected = new Map<ItemKey, ExpectedFields>();
    const pins: { item: SidebarItemRef; pinned: boolean }[] = [];
    let working = maps;
    for (const item of order) {
      if (this.pinnedOf(item) === pinned) continue;
      const sortOrder = pinnedSortOrder(working, item, pinned);
      expected.set(itemKey(item), { pinned, sortOrder });
      working = withPlacement(working, itemKey(item), { pinned, sortOrder });
      pins.push({ item, pinned });
    }
    if (!pins.length) return false;
    return this.mutate({ type: "pin_sidebar_items", pins }, {
      edit: { label: this.labelFor(items), expected, answeredBy: patchPlaces(expected) },
      failure: pinned ? "Could not pin" : "Could not unpin",
    });
  }

  /**
   * Move items into `parentId` (top of its unpinned section), or reorder before an
   * anchor with `preservePinned`. Applies at once; rolls back if refused (PAR-073).
   */
  async moveItems(keys: readonly ItemKey[], parentId: string | null, before?: SidebarItemRef, options: MoveOptions = {}): Promise<boolean> {
    const items = keys.map(itemRef);
    const placements = projectMove(this.maps(), items, parentId, before, options);
    if (!placements) return false;
    // Nothing to do when every item already sits exactly there.
    const changed = [...placements].some(([key, p]) => {
      const cur = this.placementOf(key);
      return !cur || cur.parentId !== p.parentId || cur.sortOrder !== p.sortOrder || cur.pinned !== p.pinned;
    });
    if (!changed) return false;
    const expected = new Map<ItemKey, ExpectedFields>();
    for (const [key, p] of placements) expected.set(key, { sortOrder: p.sortOrder, parentId: p.parentId, pinned: p.pinned });
    const label = this.labelFor(items);
    if (parentId) this.app.sidebar.toggleFolder(parentId, true);
    const ok = await this.mutate({
      type: "move_sidebar_items",
      items: [...placements.keys()].map(itemRef),
      parentId: placements.values().next().value!.parentId,
      ...(before ? { before } : {}),
      ...(options.preservePinned ? { preservePinned: true } : {}),
      ...(options.placement ? { placement: options.placement } : {}),
    }, {
      edit: { label, expected, answeredBy: patchPlaces(expected) },
      refusedByList: true,
      failure: `Could not move ${label}`,
      refusedMessage: `Could not move ${label}; the sidebar was restored.`,
    });
    return ok;
  }

  /** Move conversations to the trash (PAR-072/077), with an Undo snackbar (PAR-079). */
  async deleteConversations(convIds: readonly string[]): Promise<boolean> {
    const sb = this.app.sidebar;
    const ids = convIds.filter((id) => sb.conversations.peek().has(id));
    if (!ids.length) return false;
    const label = ids.length === 1 ? `“${displayTitle(sb.conversations.peek().get(ids[0]!)!)}”` : `${ids.length} conversations`;
    const expected = new Map<ItemKey, ExpectedFields>(ids.map((id) => [convKey(id), { removed: true }]));
    const remaining = new Set(ids);
    const ok = await this.mutate(ids.length === 1 ? { type: "delete_conversation", convId: ids[0]! } : { type: "delete_conversations", convIds: [...ids] }, {
      edit: {
        label,
        expected,
        answeredBy: (e) => {
          if (e.type === "conversation_deleted") remaining.delete(e.convId);
          return remaining.size === 0;
        },
      },
      failure: "Could not delete",
    });
    if (ok) {
      this.leaveSelection(ids.map(convKey));
      this.showUndo(ids.length === 1 ? "Moved to trash" : `Moved ${ids.length} chats to trash`);
    }
    return ok;
  }

  /** delete_folder: "unwrap" keeps the children (moved up a level), "recursive" trashes everything. */
  async deleteFolder(folderId: string, mode: "unwrap" | "recursive"): Promise<boolean> {
    const sb = this.app.sidebar;
    const f = sb.folders.peek().get(folderId);
    if (!f) return false;
    const expected = new Map<ItemKey, ExpectedFields>();
    const folderIds = mode === "recursive" ? descendantFolderIds(this.maps(), folderId) : new Set([folderId]);
    for (const id of folderIds) expected.set(folderKey(id), { removed: true });
    if (mode === "recursive") for (const c of sb.conversations.peek().values()) if (c.folderId && folderIds.has(c.folderId)) expected.set(convKey(c.id), { removed: true });
    const ok = await this.mutate({ type: "delete_folder", folderId, mode }, {
      edit: { label: f.name, expected, answeredBy: (e) => e.type === "sidebar_state_patched" && !!e.removedFolderIds?.includes(folderId) },
      failure: "Could not delete the folder",
    });
    if (ok) {
      this.leaveSelection([...expected.keys()]);
      if (mode === "recursive") this.showUndo(`Moved “${f.name}” to trash`);
      else this.app.ui.toast(`Removed folder “${f.name}”`);
    }
    return ok;
  }

  async undoDelete(): Promise<boolean> {
    return this.undoRedo("undo_delete");
  }

  async redoDelete(): Promise<boolean> {
    return this.undoRedo("redo_delete");
  }

  private async undoRedo(type: "undo_delete" | "redo_delete"): Promise<boolean> {
    let first: string | undefined;
    const waitForAck = this.app.client.sidebarUndoAck;
    const ok = await this.mutate({ type }, {
      noBarrier: true,
      accept: (e) => {
        if (e.type === "conversation_restored") first ??= e.summary.id;
        return !waitForAck && (e.type === "conversation_restored" || e.type === "folder_instructions_updated");
      },
      // Only older daemons rely on an untagged patch. A peer can produce
      // that patch even when our own undo is about to be refused.
      resolveOn: (e) => !waitForAck && (e.type === "sidebar_state_patched" || e.type === "conversation_moved"),
      failure: type === "undo_delete" ? "Could not undo" : "Could not redo",
    });
    if (!ok) return false;
    this.app.haptic("light");
    if (type === "undo_delete") {
      if (first) this.revealItem(convKey(first), true);
      this.showSnackbar("Undone", { label: "Redo", run: () => void this.redoDelete() });
    } else {
      this.showSnackbar("Redone", { label: "Undo", run: () => void this.undoDelete() });
    }
    return true;
  }

  // ── folders ───────────────────────────────────────────────────────

  /** create_folder (12 s, acked); resolves with the new folder's id once it is listed. */
  async createFolder(name: string, parentId: string | null = null, items: readonly ItemKey[] = []): Promise<string> {
    const clean = name.trim();
    if (!clean) throw new Error("Folder name cannot be empty");
    const before = new Set(this.app.sidebar.authFolders.peek().keys());
    const isNew = (f: FolderSummary) => !before.has(f.id) && f.name === clean && (f.parentId ?? null) === parentId;
    await this.request({ type: "create_folder", name: clean, parentId, items: items.map(itemRef) }, {
      accept: (e) => e.type === "ack",
      timeoutMs: FOLDER_TIMEOUT_MS,
    });
    // The patch with the folder follows the ack on the same channel.
    const id = await this.waitFor(() => [...this.app.sidebar.authFolders.peek().values()].find(isNew)?.id ?? null, 4000);
    if (!id) throw new Error(NOT_APPLIED);
    if (parentId) this.app.sidebar.toggleFolder(parentId, true);
    if (items.length) this.app.sidebar.toggleFolder(id, true);
    this.leaveSelection(items);
    this.revealItem(folderKey(id), true);
    return id;
  }

  async renameFolder(folderId: string, name: string): Promise<boolean> {
    const f = this.app.sidebar.folders.peek().get(folderId);
    const clean = name.trim();
    if (!f || !clean || clean === f.name) return false;
    return this.mutate({ type: "rename_folder", folderId, name: clean }, {
      ack: true,
      timeoutMs: FOLDER_TIMEOUT_MS,
      edit: { label: f.name, expected: new Map([[folderKey(folderId), { title: clean }]]) },
      failure: "Could not rename the folder",
    });
  }

  /** Generous deadline: the reply can queue behind a multi-MB sidebar snapshot on a slow link. */
  async loadFolderInstructions(folderId: string): Promise<string> {
    const e = await this.request({ type: "load_folder_instructions", folderId }, { accept: (x) => x.type === "folder_instructions_loaded", timeoutMs: 30_000 });
    return e.type === "folder_instructions_loaded" ? e.text : "";
  }

  /** Empty text clears this folder's own document (inherited ones remain). */
  async setFolderInstructions(folderId: string, text: string): Promise<string> {
    const e = await this.request({ type: "set_folder_instructions", folderId, text }, { accept: (x) => x.type === "folder_instructions_updated", timeoutMs: 30_000 });
    return e.type === "folder_instructions_updated" ? e.text : text.trim();
  }

  // ── sidebar-wide ──────────────────────────────────────────────────

  /** Authoritative refresh (pull-to-refresh, failed verification). Pending edits yield to it. */
  async refresh(reqId = this.app.client.newReqId("sidebar-refresh")): Promise<void> {
    await this.app.client.request({ type: "list_conversations", reqId }, { accept: (e) => e.type === "conversations_list", timeoutMs: 20_000 });
  }

  /** exocortex://conversation/<id>: refresh if unknown, then open, else explain (PAR-011). */
  async openDeepLink(convId: string): Promise<void> {
    if (!this.app.sidebar.conversations.peek().has(convId) && this.app.sidebar.loaded.peek()) {
      const navigation = ++this.app.ui.navigationRevision;
      await this.refresh().catch(() => {});
      if (this.app.ui.navigationRevision !== navigation) return;
      if (!this.app.sidebar.conversations.peek().has(convId)) {
        this.app.ui.toast("This conversation is not available on the connected daemon.", "warning");
        return;
      }
    }
    this.app.openConversation(convId);
  }

  /** Open a conversation row from elsewhere (accounts, tasks); /proxy remote rows can't be opened here. */
  openRow(convId: string, opts: { remote?: boolean } = {}): boolean {
    if (opts.remote) {
      this.app.ui.toast("This conversation lives on the /proxy remote; it can’t be opened here.", "warning");
      return false;
    }
    void this.openDeepLink(convId);
    return true;
  }

  /** Next conversation that is unread or streaming, in sidebar order, wrapping (PAR-084). */
  nextAttention(): string | null {
    const sb = this.app.sidebar;
    const act = sb.activity.peek();
    const order: string[] = [];
    const children = sb.children.peek();
    const walk = (parent: string | null) => {
      for (const i of children.get(parent) ?? []) {
        if (i.type === "folder") walk(i.id);
        else order.push(i.id);
      }
    };
    walk(null);
    if (!order.length) return null;
    const cur = this.app.ui.openConvId.peek();
    const start = cur ? order.indexOf(cur) : -1;
    for (let n = 1; n <= order.length; n++) {
      const id = order[(start + n + order.length) % order.length]!;
      const row = act.get(id);
      if (id !== cur && row && (row.messages > 0 || row.kind === "streaming")) return id;
    }
    return null;
  }

  // ── selection, snackbar, reveal ───────────────────────────────────

  startSelection(initial?: ItemKey): void {
    this.selection.value = new Set(initial ? [initial] : []);
    this.app.haptic("light");
  }

  endSelection(): void {
    this.selection.value = null;
  }

  toggleSelected(key: ItemKey): void {
    const cur = this.selection.peek();
    if (!cur) return;
    const next = new Set(cur);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    this.selection.value = next;
    this.app.haptic("selection");
  }

  /** Reconcile each removal before a restore later in the same native batch.
   * An optimistic edit or a partial bootstrap cannot confirm absence. */
  reconcileSelection(e: Event): void {
    const selected = this.selection.peek();
    if (!selected?.size) return;
    if (e.type === "conversation_deleted") return this.leaveSelection([convKey(e.convId)]);
    if (e.type === "sidebar_state_patched") {
      return this.leaveSelection([
        ...(e.removedConversationIds ?? []).map(convKey),
        ...(e.removedFolderIds ?? []).map(folderKey),
      ]);
    }
    if (e.type !== "conversation_moved" && (e.type !== "conversations_list" || e.sidebarPartial)) return;
    const sb = this.app.sidebar;
    const conversations = sb.authConversations.peek();
    const folders = sb.authFolders.peek();
    this.leaveSelection([...selected].filter((key) =>
      !(key.startsWith("c:") ? conversations : folders).has(key.slice(2))));
  }

  /** Items that vanished leave the selection; an emptied selection stays open. */
  private leaveSelection(keys: readonly ItemKey[]): void {
    const cur = this.selection.peek();
    if (!cur || !keys.some((k) => cur.has(k))) return;
    const next = new Set(cur);
    for (const k of keys) next.delete(k);
    this.selection.value = next;
  }

  showSnackbar(text: string, action?: Snackbar["action"], ms = SNACKBAR_MS): void {
    if (this.snackTimer) clearTimeout(this.snackTimer);
    const id = ++this.snackSeq;
    this.snackbar.value = { id, text, ...(action ? { action } : {}) };
    this.snackTimer = setTimeout(() => { if (this.snackbar.peek()?.id === id) this.snackbar.value = null; }, ms);
  }

  dismissSnackbar(): void {
    if (this.snackTimer) clearTimeout(this.snackTimer);
    this.snackbar.value = null;
  }

  private showUndo(text: string): void {
    this.showSnackbar(text, { label: "Undo", run: () => void this.undoDelete() });
  }

  /** Expand the item's folders and ask the list to scroll it into view. */
  revealItem(key: ItemKey, flash = false): void {
    this.app.sidebar.revealItem(itemRef(key));
    this.reveal.value = { key, seq: ++this.revealSeq, flash };
  }

  // ── plumbing ──────────────────────────────────────────────────────

  private maps() {
    return { conversations: this.app.sidebar.conversations.peek(), folders: this.app.sidebar.folders.peek() };
  }

  /** "“Title”", "“Folder”" or "N items" (sidebarMoveLabel). */
  private labelFor(items: readonly SidebarItemRef[]): string {
    if (items.length !== 1) return `${items.length} items`;
    const item = items[0]!;
    if (item.type === "folder") return `“${this.app.sidebar.folders.peek().get(item.id)?.name ?? "folder"}”`;
    const c = this.app.sidebar.conversations.peek().get(item.id);
    return c ? `“${displayTitle(c)}”` : "conversation";
  }

  private pinnedOf(item: SidebarItemRef): boolean | undefined {
    return item.type === "conversation" ? this.app.sidebar.conversations.peek().get(item.id)?.pinned : this.app.sidebar.folders.peek().get(item.id)?.pinned;
  }

  private placementOf(key: ItemKey): { parentId: string | null; sortOrder: number; pinned: boolean } | null {
    const id = key.slice(2);
    if (key.startsWith("c:")) {
      const c = this.app.sidebar.conversations.peek().get(id);
      return c ? { parentId: c.folderId ?? null, sortOrder: c.sortOrder, pinned: c.pinned } : null;
    }
    const f = this.app.sidebar.folders.peek().get(id);
    return f ? { parentId: f.parentId ?? null, sortOrder: f.sortOrder, pinned: f.pinned } : null;
  }

  private async request(cmd: CommandInput, opts: { accept: (e: Event) => boolean; timeoutMs?: number }): Promise<Event> {
    this.requireReady();
    return this.app.client.request(cmd as Parameters<App["client"]["request"]>[0], opts);
  }

  private requireReady(): void {
    if (this.app.client.status.peek() !== "ready") throw new Error("Not connected to the daemon.");
  }

  private waitFor<T>(probe: () => T | null, ms: number): Promise<T | null> {
    const now = probe();
    if (now !== null) return Promise.resolve(now);
    return new Promise((resolve) => {
      let done = false;
      const finish = (v: T | null) => { if (done) return; done = true; clearTimeout(timer); stop(); resolve(v); };
      const timer = setTimeout(() => finish(null), ms);
      const stop = effect(() => {
        void this.app.sidebar.authFolders.value;
        void this.app.sidebar.authConversations.value;
        const v = probe();
        if (v !== null) queueMicrotask(() => finish(v));
      });
    });
  }

  /** One verified sidebar mutation (see the header). Reports failures as toasts, or throws them with `throws`. */
  private async mutate(cmd: CommandInput, o: MutateOptions): Promise<boolean> {
    const sb = this.app.sidebar;
    const client = this.app.client;
    const failed = (message: string, cause?: unknown): false => {
      if (o.throws) throw cause instanceof DaemonError ? cause : new Error(message);
      this.fail(message);
      return false;
    };
    if (client.status.peek() !== "ready") return failed(`${o.failure}: not connected to the daemon.`);
    const reqId = client.newReqId("sb");
    let edit: PendingEdit | null = null;
    if (o.edit) {
      edit = sb.pending.add({ id: reqId, label: o.edit.label, expected: o.edit.expected, ...(o.edit.answeredBy ? { answeredBy: o.edit.answeredBy } : {}) });
      sb.refreshPending();
    }
    const settled = edit;
    const barrier = !o.ack && !o.noBarrier;
    let answer: Event;
    try {
      const req = client.request({ ...(cmd as object), reqId } as Parameters<App["client"]["request"]>[0], {
        timeoutMs: o.timeoutMs ?? 20_000,
        accept: (e) => e.type === "ack" || (barrier && e.type === "pong") || (!!o.refusedByList && e.type === "conversations_list") || !!o.accept?.(e),
        resolveOn: (e) => (settled ? settled.acknowledged && !o.ack : false) || !!o.resolveOn?.(e),
      });
      // Same channel, same order: answered after every broadcast of the command.
      if (barrier) client.send({ type: "ping", reqId, updateStatusOnly: true });
      answer = await req;
    } catch (err) {
      if (edit) { sb.pending.drop(edit.id); sb.refreshPending(); }
      if (err instanceof RequestTimeoutError) {
        void this.refresh().catch(() => {});
        return failed(`${o.failure}. ${NO_ACK}`);
      }
      return failed(`${o.failure}: ${err instanceof Error ? err.message : String(err)}`, err);
    }
    if (o.refusedByList && answer.type === "conversations_list" && answer.reqId === reqId) {
      if (edit) { sb.pending.drop(edit.id); sb.refreshPending(); }
      return failed(o.refusedMessage ?? `${o.failure}; the sidebar was restored.`);
    }
    // An ack'd command's broadcast follows the ack: give the echo a moment, then let it settle on its own.
    if (edit && !edit.acknowledged && !o.ack) {
      sb.pending.observeState(sb.authConversations.peek(), sb.authFolders.peek());
      if (!edit.acknowledged) {
        sb.pending.drop(edit.id);
        sb.refreshPending();
        void this.refresh().catch(() => {});
        return failed(NOT_APPLIED);
      }
    }
    if (!edit && o.verify && !o.verify()) {
      void this.refresh().catch(() => {});
      return failed(NOT_APPLIED);
    }
    return true;
  }

  private fail(message: string): void {
    this.app.notifyHaptic("error");
    this.app.ui.toast(message, "error", 5000);
  }
}

/** A peer can patch the same items. Check the intended pin and destination,
 * allowing the daemon to choose a different final sort order. */
function patchPlaces(expected: ReadonlyMap<ItemKey, ExpectedFields>): (e: Event) => boolean {
  return (e) => {
    if (e.type !== "sidebar_state_patched") return false;
    const placed = new Set<ItemKey>();
    const check = (key: ItemKey, pinned: boolean, parentId: string | null) => {
      const want = expected.get(key);
      if (want && want.pinned === pinned && (want.parentId === undefined || want.parentId === parentId)) placed.add(key);
    };
    for (const c of e.conversations ?? []) check(convKey(c.id), c.pinned, c.folderId ?? null);
    for (const f of e.folders ?? []) check(folderKey(f.id), f.pinned, f.parentId ?? null);
    return placed.size === expected.size;
  };
}

function withPlacement(maps: { conversations: ReadonlyMap<string, ConversationSummary>; folders: ReadonlyMap<string, FolderSummary> }, key: ItemKey, p: { pinned: boolean; sortOrder: number }) {
  const id = key.slice(2);
  if (key.startsWith("c:")) {
    const c = maps.conversations.get(id);
    if (!c) return maps;
    return { conversations: new Map(maps.conversations).set(id, { ...c, ...p }), folders: maps.folders };
  }
  const f = maps.folders.get(id);
  if (!f) return maps;
  return { conversations: maps.conversations, folders: new Map(maps.folders).set(id, { ...f, ...p }) };
}

