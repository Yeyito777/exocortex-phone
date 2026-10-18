# Parity status: sidebar & organisation (wave 2, `feat/sidebar`)

Scope: docs/PARITY.md §4 (all), plus the §1 and §3 items that touch the sidebar.

Evidence key:
- **unit**: `test/sidebar.test.ts` (model, store, pending edits) or
  `test/sidebar-actions.test.ts` (App + FakeDaemon flows).
- **e2e**: `e2e/sidebar.ts`, run against the real daemon. `--live` runs mutations
  only inside this checkout's `phone-app-test` folder.
- **shot**: `.artifacts/sidebar/*.png`, reviewed in all three themes.

## §4 Sidebar & organisation

| ID | Status | Evidence / notes |
|---|---|---|
| PAR-051 | done | `compareItems`: pinned first, then `sortOrder`, with folders and chats in one list per parent. **unit** tree. |
| PAR-052 | done | A "PINNED" header with a pin icon, and a hairline only when both groups exist. The same divider appears at every nesting level, as in the TUI. **unit**, **shot** 01. |
| PAR-053 | done | Folders expand in place and nest 14 px per level. The chevron rotates over 0.24 s; the global Reduce Motion rule disables it. The expanded set is persisted in `ui.expanded`. |
| PAR-054 | done | Icon, name, recursive "N CHATS", aggregate indicator, red unread badge (99+, hidden when muted, accessible label) and a 44 pt "+" for a new chat in the folder. TUI rule: an *open* folder hides its aggregate indicator and badges because its children show them. |
| PAR-055 | done | ★ in the warning colour, the mark emoji, a one-line title ("Untitled chat" when blank), and "time · N messages (· N queued)". The bell-off icon appears only for an explicit mute. The open row gets a selection background, a 3 px accent rail and a bold title. Added a small pin glyph on pinned rows inside folders and in search. |
| PAR-056 | done | One wall-clock-aligned 60 s clock (`ui/time.ts`, shared app-wide), resynced on foreground. Times read "now" or "5 min. ago" style (`formatAgo`, used for every relative time). |
| PAR-057 | done | `sidebar-model.conversationActivity` ports the TUI exactly: inline long sleeps over 5 min, `chrono:wait:` ids, provider wait, global-idle queue, optimistic send, and unread hidden during model work. **unit**. |
| PAR-058 | done | `addToFolderActivity` / `folderIndicator`: an accent count, then warning (long sleep or global idle, not provider wait), then unread unless muted. **unit**. |
| PAR-059 | done | ◆ / ◷ / $ badges, a bare symbol for a count of 1 and 99+ above that, aggregated for folders as in the TUI. **unit**. |
| PAR-060 | done | A chat is muted when it is muted itself, when a folder above it is, or when the daemon reports `notificationsMuted`. **unit**. |
| PAR-061 | done (main-thread) | Field has no autocapitalisation or autocorrect, `type=search`, a clear button and a 160 ms debounce. Case-insensitive match on titles (marks stripped per the TUI rule) and folder names. Results are flat and pinned first, under "SEARCH RESULTS // N", with the match highlighted and a "No Results" state. Tapping a folder hit clears the search and reveals the folder. Reorder is off while searching; folder drop still works. Search runs on the main thread, about 2 ms over 3.4k chats. |
| PAR-062 | done | Pull-to-refresh sends `list_conversations` with a `sidebar-refresh-*` reqId. |
| PAR-063 | done | Centred states: spinner with "Connecting to SSH…" / "Connecting to the daemon…" / "Loading chats…"; "No conversations" with a New chat button; or the error with Retry (`ssh.connect` plus reconnect). **shot** 31. |
| PAR-064 | done | Header: search, "…" (Select chats, Next unread, Undo/Redo deletion, Settings), New folder, New chat. |
| PAR-065 | done | Prompt with "Folder name", word capitalisation, no autocorrect, the PAR text, and Cancel / Create. Create is disabled when blank or in flight. Uses `create_folder` (ack, 12 s timeout) and resolves with the new id from the patch. On failure the sheet stays open with the name and an inline error; the 250 ms re-open was only a workaround for system alerts. Rides on the keyboard. **unit**, **e2e live**. |
| PAR-066 | done | Lift starts at 0.15 s (scale 1.025, 0.45 s ease); recognition at 0.6 s with `haptics.impact medium 0.9`. Moving more than 14 px, or any scroll or page swipe, cancels. Timing is measured in the page: **e2e** "lift 154–156 ms, menu 629–649 ms". |
| PAR-067 | done | Themed menu: 64 % app-background dim with an even-odd cut-out around the real row, lifted with a 34 % shadow. 244 pt wide, 9 pt below or above the row, clamped 14 pt from the edges, scale 0.94 plus fade (keyframes), 50 pt items, 15 % wash when pressed, dim over the full screen. Pin, Mark and Mute form a compact top row; the P1 items are listed below, so the menu is 363 pt tall. **shot** 04, 08-*-menu. |
| PAR-068 | done | Mute/Unmute, Rename…, Move to folder…, Clone, Copy id, plus Select. Folders get Pin, Mute, New chat, Rename, New subfolder, Move, Instructions & info and Delete. |
| PAR-069 | done | Lifting the finger keeps the menu open; tapping the dim dismisses it (0.16 s). Pin, Mark and Mute apply and dismiss; Delete dismisses, then asks for confirmation. |
| PAR-070 | done (no row tween) | Moving 16 pt or more turns the hold into a drag. The preview (icon plus title, max 230, accent border) floats 24 pt above the finger. Folder targets get a 10 % fill, 2 pt stroke and 1.015 scale, never for the current folder or the item itself or anything below it. Reorder shows an accent line before or after a row of the same pinned group, never while searching. A selection haptic fires on every target change. Dropping into a folder auto-expands it. Missing: rows jump to their new place rather than tweening over 0.20 s. **e2e live** drag onto folder and reorder, **shot** 15, 16. |
| PAR-071 | done | 76 pt edge zones, up to 1240 pt/s eased by proximity^1.45, driven by rAF. Only the list scrolls, and the target is re-evaluated each frame. |
| PAR-072 | done | Exact strings. Sends `delete_conversation`. |
| PAR-073 | done | `projectMove` mirrors `moveSidebarItems`: into a folder unpins and goes on top; a reorder takes the midpoint; folders never move into themselves. Pending edits mask authoritative updates until echoed, answered or 10 s pass. A refused move rolls back on the correlated `conversations_list` with the PAR message. **unit** (stale list does not flicker back; refused move restored). |
| PAR-074 | done (barrier) | Each command is followed by `ping {reqId, updateStatusOnly}` with the same reqId. The daemon applies sidebar commands synchronously and in order, so an edit still not shown when the pong arrives was not applied: roll back, refresh, then "The daemon did not apply this sidebar change. The sidebar has been refreshed." This avoids a multi-MB `list_conversations` per pin. **unit**. |
| PAR-075 | done | `bottomPinnedOrder` / `topUnpinnedOrder`. Multi-select: if all are pinned, unpin all; otherwise pin all, in one `pin_sidebar_items`, in visual order. **unit**. |
| PAR-076 | done | `sidebarActions.bumpToTop` runs on send, unpinned chats only. **unit**. |
| PAR-077 | done (in-list) | Select mode, entered from "…" → Select chats or row → Select, with checkmarks on rows and a toolbar: Move (top level or folder picker), Pin/Unpin, Group (new folder with the items), and Delete (one `delete_conversations`, "Move N conversations to undoable trash?"). Undo and redo are in "…"; folder inspectors open from a folder long press. Unlike the old sheet sorted by `updatedAt`, this works in the tree and with search. **e2e live**. |
| PAR-078 | done | Inspector: name, path and count; Rename; Pin; Mute (notes inherited mutes); Create subfolder. Instructions show read-only, with Edit / Add instructions opening an editor (`load_` / `set_folder_instructions`) and the PAR footer. Delete offers unwrap (keep children) or recursive. Editing works for any folder; the e2e only edits its own subfolder, then clears it. **e2e live**, **shot** 21–23. |
| PAR-079 | done | "Moved to trash · Undo" snackbar for 6 s on every page. Undo sends `undo_delete`, reveals and flashes the restored row, then offers "Restored from trash · Redo". **unit**, **e2e live**, **shot** 19, 20. |
| PAR-080 | done | When the open chat leaves the authoritative sidebar (deleted, patch removal, or missing from a later list and not optimistic), it is deselected, its queue shadows dropped and its transcript cache forgotten. **unit**. |
| PAR-081 | done (sidebar side) | Lists and moves are authoritative, with identity kept. Applies reorder deltas, state patches, marked/pinned/updated/restored upserts; restores are revealed. Syncing model, effort and goal into the open chat belongs to the chat page. |
| PAR-082 | done | `addOptimistic` rows survive lists that predate them, are kept out of the cache, and are dropped on failure. **unit**. |
| PAR-083 | done | Rename sheet with the 9 mark chips; choosing the same mark toggles it off (`rename_conversation`). **unit** `toggleMark`, **e2e live** 🔥. |
| PAR-084 | done | "…" → Next unread, wrapping in sidebar order across folders. **unit**. |
| PAR-085 | no | P2, chat page (folder draft "Instructions (inherited)" box); outside the sidebar. |
| PAR-086 | done | Sidebar footer shows "↑ Daemon update available" / "↻ Daemon restart needed" in accent, from `pong.updateStatus`. |
| PAR-087 | done | First line, mark stripped for display, "Untitled chat". **unit**. |
| PAR-088 | done (recorded) | `sidebarActions.unreadAtOpen` records unread just before open; PAR-105 consumes it in the chat. |
| PAR-089 | done | Per-row activity is memoised; rows re-render only when the drop target changes; drag position never goes through signals. **e2e**: 3,420 chats, identical list 8 ms with identity kept, live update plus rebuild 6 ms. |
| PAR-090 | done | Tapping ◆ opens the child conversation, or a picker when there are several (44 pt target). |

## §1 / §3 items touching the sidebar

| ID | Status | Notes |
|---|---|---|
| PAR-011 | done | Deep links refresh `list_conversations` for an unknown id, then open it or show "This conversation is not available on the connected daemon." **unit**. |
| PAR-012 | done | No haptic on arriving at the sidebar. |
| PAR-013 | done | Settings opens from "…" → Settings and by swiping. |
| PAR-039 | done (sidebar part) | The cached sidebar renders before connecting. Cached live flags are cleared (existing). |
| PAR-042 | done (sidebar part) | Saves the sidebar 500 ms after structural changes, 3 s after live-only ones, never per streaming update, and flushes on background. |
| PAR-043 | done | The cache stores the authoritative, pre-optimistic sidebar (`cacheSnapshot`). **unit**. |
| PAR-045 | done | A restored selection is dropped if the first authoritative list lacks it. **unit**. |
| PAR-050 | done | Saves only after an authoritative load; removed chats' histories are forgotten. |
| Remote rows | done | `app.sidebarActions.openRow(id, { remote })` refuses /proxy-remote rows. The ops Accounts sheet already disables them. |

## Notes for the coordinator

- `set_folder_instructions` makes the daemon broadcast a full `conversation_moved` snapshot to every client, whatever its capabilities. Replies queued behind that multi-MB line took 5–12 s over SSH, so the folder-instruction requests now have a 30 s deadline. This is daemon-side and worth a compact patch upstream.
- `undo_delete` / `redo_delete` act on the daemon's global trash stack, so they may undo another client's latest deletion. The snackbar offers Undo right after the user's own delete.
- No native additions are needed.
