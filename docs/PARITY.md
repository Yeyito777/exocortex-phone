# Exocortex Phone: feature parity checklist

This is the checklist the rebuild is accepted against. A feature counts as done only when
the behaviour in its row (including the UX detail) works on the phone.

Two sources define parity:

1. **The previous native app** (`~/Desktop/exocortex-phone-client`). That includes its
   uncommitted working tree, which has the newest behaviour. Its `*-todo.md` files record
   UX bugs the user reported and how each was fixed. Those fixes are niceties that must not
   regress.
2. **Exocortex** itself: the daemon protocol (`shared/src/protocol.ts`) and the TUI
   (`tui/src`), wherever a feature makes sense on a phone.

Architecture context: `ARCHITECTURE.md`, `BRIDGE.md` and `UPDATES.md`. The native shell
owns SSH, storage, media, audio, haptics, notifications and updates. The web bundle owns
all UI, protocol handling and state.

## Legend

- **ID**: `PAR-###`. IDs are stable: never renumber or reuse one. A new item takes the next
  free number starting at `PAR-400` and goes in the section it belongs to. Cite IDs in
  commit messages and tests (`PAR-169`).
- **Pri**:
  - **P0** is required for the first release that replaces the old app.
  - **P1** should follow soon after.
  - **P2** is nice to have.
- **Source** abbreviations:
  - `OA:` is `~/Desktop/exocortex-phone-client/ExocortexPhoneClient/`.
  - `CM` is `OA:Core/ExocortexConnectionModel.swift`, the old protocol brain.
  - `PCD` is `OA:UI/Chat/Components/PromptCommandDispatcher.swift`.
  - `T/CMR`, `T/PR`, `T/VP`, `T/Cache`, `T/Render` and `T/Dev` are the old app's
    `Tests/ConnectionModelRegressionTests`, `ParityRegressionTests`,
    `TranscriptViewportRegressionTests`, `CacheRegressionTests`, `RenderingRegressionTests`
    and `TranscriptDeviceTests/TranscriptDeviceTests`.
  - `todo:X` is the old repo's `X-todo.md`.
  - `TUI:` is `~/Desktop/Exocortex/tui/src/`.
  - `P:` lists protocol command and event `type`s.
  - `[NEW]` marks behaviour that exists only in the old app's uncommitted working tree,
    which is its newest state.
- **Constants** (ms, pt, sizes) are the old app's or TUI's tuned values. Keep them unless a
  row says otherwise. Convert pt to CSS px 1:1.

---

## 1. App shell & navigation

| ID | Feature / behaviour | Source | Pri | Notes |
|---|---|---|---|---|
| PAR-001 | **Pages.** Three full-width, horizontally paged screens: **Settings \| Sidebar \| Chat**. The app launches on the Sidebar. Swipe paging snaps with velocity. Programmatic page changes animate `easeInOut 0.3s`, or instantly with Reduce Motion. | `OA:UI/AppShell/ContentView.swift:88-185` | P0 | Pages are not overlays. Selecting a chat in the sidebar pages to Chat. |
| PAR-002 | **The Chat page stays mounted** through completed and cancelled swipes. The transcript, composer and editor are never rebuilt by paging. Updates that arrive while the page is offscreen or mid-swipe are coalesced and applied once on return. | `todo:chat-switch`, `ContentView.swift:116-132`, `T/Dev:500,731` | P0 | Fixes the user-reported lag and jump when switching chats (build 3 to 5). |
| PAR-003 | **Gestures coexist.** Horizontal page swipes must coexist with vertical transcript and sidebar scrolling, sidebar long-press and drag, text selection, and inner horizontal scrollers. Code blocks, tables and display math keep their horizontal scroll when they can scroll. | `OA:UI/Sidebar/Components/SidebarConversationPressSurface.swift:10-12` | P0 | |
| PAR-004 | **Leaving the Chat page** dismisses the keyboard as soon as the swipe starts (`keyboard.dismiss`, at system keyboard speed, without snapping the transition). It also closes transient menus and the command picker, and safely suspends an active recording, which is preserved. | `ContentView.swift:50-54,158-164`, `todo:exocortex-phone-client` (keyboard items) | P0 | |
| PAR-005 | Portrait only. | `OA:App/ExocortexPhoneClientApp.swift:5-10` | P0 | Shell setting. |
| PAR-006 | **Appearance.** Dark appearance with a light status bar. The web view background is the theme's app background, so there is no white flash on boot, reload or bundle swap (`shell.setAppearance`). | `OA:App/...App.swift:48-49`, BRIDGE | P0 | |
| PAR-007 | **Shared top-bar rail** on every page. Minimum height max(44, scaled 44), full width, 12pt horizontal margins, a hairline bottom rule, background extending under the status bar, monospaced caption-semibold type, and 44×44 symbol targets. | `OA:UI/DesignSystem/OperatorChrome.swift:5-40`, `todo:header-composer` | P0 | The rails must be identical across pages; the old app fixed per-page drift. |
| PAR-008 | **Chat header.** Back chevron ("Conversations"), then the readable mixed-case title (or "New conversation" for a draft) with a quiet subtitle, then an ellipsis menu. Tapping the title opens the Console inspector (PAR-276). | `OA:UI/Chat/Components/ChatConsoleControls.swift:16-76`, `todo:chat-chrome-redesign` | P0 | The header says where you are. It must not hold a debug or config line. |
| PAR-009 | **Header subtitle.** Priority: "Connecting…" (disconnected or daemon not ready), then "Couldn't load · Retry in menu", then "Syncing…", then "Working · \<model\>" while streaming, otherwise the model label ("Daemon default" for a blank draft). Status-dot colours: **warning** = not ready, **error** = load failed, **accent** = streaming or hydrating, none = idle. | `ChatConsoleControls.swift:94-112` | P0 | The subtitle has a fixed height; status changes never move the transcript (PAR-177). |
| PAR-010 | **Header ellipsis menu:** Reconnect (when not ready) or "Retry opening conversation" (when the load failed), "Configuration and activity", "Search loaded conversation", "Export loaded transcript", "Copy conversation link", and "Discard unsent draft" (with confirmation). | `ChatConsoleControls.swift:44-87` | P1 | Search, export and copy link are hidden for drafts. |
| PAR-011 | **Deep links.** `exocortex://conversation/<id>` (`url.open` / `launch.url`) refreshes the sidebar if the id is unknown, then selects the conversation and pages to Chat. If it is still unknown: "This conversation is not available on the connected daemon." | `ContentView.swift:66-77` | P1 | |
| PAR-012 | **No haptic on arriving at the Sidebar page.** It was deliberately removed. | `todo:exocortex-phone-client` | P1 | Do not reintroduce it. |
| PAR-013 | **Settings navigation.** Settings has a back chevron to the Sidebar. Settings is reachable by swiping right and from the sidebar "…" menu. | `OA:UI/Settings/SettingsView.swift`, `SidebarHeader.swift:36-41` | P0 | |
| PAR-014 | **Empty Chat page.** With no conversation selected, the Chat page shows "Select a chat · Choose a conversation from the sidebar." | `OA:UI/Chat/ChatView.swift:24-28` | P0 | |
| PAR-015 | Conversation-scoped sheets (the inspector, find-in-chat, rewind) close when the selected conversation changes. | `ChatConsoleControls.swift:260-262` | P1 | |

## 2. Connection & lifecycle

| ID | Feature / behaviour | Source | Pri | Notes |
|---|---|---|---|---|
| PAR-016 | **One daemon channel:** `channel.open {port: 46281, framing: "lines"}`, carrying NDJSON with one object per line. Blank and bare-`\r` lines are keepalives. A non-object line, or one with no string `type`, is a protocol error: log it, close the channel and reconnect. | `OA:Core/DaemonEventDecoder.swift`, BRIDGE | P0 | The old decoder's safety limit was 64 MiB per line. |
| PAR-017 | **Capabilities first.** The first write on every channel is `client_capabilities` with `["targeted-unwind","sidebar-reorder-delta","sidebar-state-patch","history-block-pagination"]` and no reqId. | `CM:1235-1242`, `TUI:client.ts:34-39,216` | P0 | The old app did not send `history-block-pagination`. Sending it requires PAR-095's block cursors. |
| PAR-018 | **Active conversation first.** If a conversation is open, send `subscribe` and `load_conversation` **before** the bootstrap ping, so its history isn't stuck behind the multi-megabyte sidebar. | `CM:1248-1253`, `todo:exocortex-phone-client` (startup) | P0 | |
| PAR-019 | **Bootstrap is one `ping` with a reqId.** The daemon answers with `tools_available` (catalog, styles, defaults, macroEnvironment, experimental), `usage_update`, `conversations_list`, `token_stats`, `queue_updated`, `connectivity_status`, `provider_proxies` and `pong`. Never send a separate `list_conversations` at startup. | `CM:1255-1261` | P0 | The old app removed a duplicate multi-megabyte sidebar request. |
| PAR-020 | **Readiness.** "Ready" means a `pong` was received, not just an open SSH connection. Send, queue and commands are gated on ready. If no pong arrives within 20s, reopen with "SSH opened, but the daemon did not answer its readiness probe." | `CM:1263-1270,1525-1531`, `T/CMR:240` | P0 | Stop (PAR-264) is not gated on readiness. |
| PAR-021 | **User-visible connection states:** Preparing device identity, Connecting SSH, Opening secure daemon channel, Connected, Reconnecting in Ns, Stopped. They are derived from `ssh.state` plus the channel state. | `CM:17-27` | P0 | |
| PAR-022 | **Reconnect ownership.** The shell owns SSH reconnects (0.5→15s jittered backoff; immediate on foreground or network change). The web side reopens the daemon channel on `ssh.state: connected` and after `channel.closed`. **There are never two daemon channels:** close the old one before opening a new one. | `CM:454-481`, BRIDGE, `T/CMR:383-531` (stop/start opens exactly one stream) | P0 | The old app used 1s doubling to 30s. |
| PAR-023 | **On reconnect:** resubscribe and reload the open conversation, then bootstrap again. Every in-flight correlated request fails with "connection unavailable", and mutations are never replayed blindly (see PAR-036). Clear connection-scoped state such as the defaults snapshot (PAR-278). | `CM:1280-1289,2263-2297`, `TUI:main.ts:1867-1924` | P0 | |
| PAR-024 | **Foreground resume probe.** On `app.state: active` after more than 3s in the background, while connected, send `ping {reqId, updateStatusOnly: true}`. If no reply arrives within 4s, or the write fails, force a reconnect (`ssh.connect`). | `CM:369-407` | P0 | `Docs/AppAudit` says 30s/8s, but the code uses 3s/4s; use 3s/4s. |
| PAR-025 | **Stale-reply guards.** A generation and liveness guard drops replies and writes that belong to a previous connection or to a request that has already resolved, timed out or been superseded. | `CM:2884-2909` | P0 | |
| PAR-026 | **Request deadlines.** Correlated requests time out after 20s by default; abort after 12s; transcription after 90s; folder creation after 12s. A timeout shows an actionable error and never assumes success or retries a mutation: "No acknowledgement received. Check the conversation before retrying; the command may have been accepted." | `CM:117-120,2913-2952`, `OA:Core/ExocortexByteTransport.swift` | P0 | |
| PAR-027 | **`error` routing.** Match by reqId, in this order: folder create, conversation create (reqId **or** convId), send, queue, abort, transcription, optimistic move, tool outputs, a stale load (ignored), history. Anything else becomes a global command error, defaulting to "The daemon rejected the command." `ack` resolves the matching request. | `CM:1533-1602` | P0 | |
| PAR-028 | Unknown event types are ignored, so the client stays forward-compatible. | BRIDGE | P0 | |
| PAR-029 | **`daemon_shutdown {mode}`.** Keep the mode until the socket closes, then show "Daemon restarting…" instead of a lost-connection error, and reconnect promptly. | `TUI:client.ts:1288-1294` | P1 | |
| PAR-030 | **`connectivity_status` (the daemon's network).** While `online: false`, show "⚠ offline" in the header and subtitle area. | `TUI:topbar.ts:42-70` | P1 | This is not the phone's network. |
| PAR-031 | **The phone's network** (`network` event): when unsatisfied, show "No network" instead of cycling through errors. Reconnect when it returns (the shell already does). | BRIDGE | P1 | |
| PAR-032 | **Device identity.** The Ed25519 key lives in the Keychain under the same item as the old app (service `dev.yeyito.exocortex-phone.ssh`, account `device-ed25519-v1`, `AfterFirstUnlockThisDeviceOnly`), with public-key comment `exocortex-ios`. It is never regenerated if malformed; show the Keychain error instead. | `OA:Core/DeviceIdentityStore.swift` | P0 | Installing over the old app keeps the authorization on whale. |
| PAR-033 | **Pinned host key** `SHA256:vTKCtkw41IxsGtvaJQqyy4gBtDGDdwxW62ZmJvH1248`. There is no TOFU; a mismatch is a hard error. | `OA:Core/SSHForwardedTransport.swift:18-20` | P0 | Shell setting. |
| PAR-034 | **Large frames don't freeze the UI.** Bootstrap lines of 2 MiB or more, and large history pages, must not block it: parse very large lines in a worker or in yielding chunks. The old app yielded to the UI every 16 events. | `CM:1309-1314`, `T/PR:150-207` | P0 | |
| PAR-035 | **Settings → Connection diagnostics:** the last error, last pong time, attempt count, and host. | `OA:UI/Settings/Components/ConnectionStatusCard.swift` | P1 | |
| PAR-036 | **Offline replay of idempotent commands only.** `queue_message` and `unqueue_message` are idempotent by queueId; `unwind_conversation` is retried with the same operationId. Settings and defaults mutations are never queued. | `TUI:client.ts:115-117,439-474` | P2 | Improves on the old app. |
| PAR-037 | **Never advertise `clientHost`.** The phone is not a `client_bash` host. Ignore `client_exec_request` and `client_exec_cancel`, and never send `client_exec_result`. | `P:client_capabilities.clientHost` | P0 | |
| PAR-038 | **Fixture mode.** A test or dev mode uses the fake bridge and transport with isolated storage, and never connects to the real daemon or mutates real chats. | `OA:App/PromptCommandUXFixture.swift`, BRIDGE `FakeBridge` | P1 | The old app was never tested against live chats. |

## 3. Startup, caches & offline display

| ID | Feature / behaviour | Source | Pri | Notes |
|---|---|---|---|---|
| PAR-039 | **Instant cold start.** Before SSH connects, render the last snapshot from native storage: sidebar, selected conversation and its recent rows, read position, disclosure state, tool styles and theme. Show cached data first, then replace it from the daemon in the background. | `OA:Core/LocalChatCache.swift`, `OA:Docs/CachedStartup.md`, `CM:285-315` | P0 | |
| PAR-040 | **Cache bounds:** at most 6 histories of 80 rows each, at most 1 MB per history (drop the oldest whole rows; drop the history if one row alone is too big), file at most 12 MB, entries expire after 7 days. Reject snapshots dated more than 300s in the future. Scope the cache to `user@host:port\|forward\|hostKey`, and prune it to known conversation ids. | `LocalChatCache.swift:50-126`, `T/Cache` | P0 | |
| PAR-041 | **Cached transcripts are display-only.** Send, queue and stop are disabled while hydrating, and the subtitle shows "Syncing…". | `CM:242-276` | P0 | |
| PAR-042 | **When to save the cache.** Debounce saves by 500ms. Trigger on structural sidebar events, and on load, history update or stream stop of the selected chat. Never save per token. Save immediately on background. | `CM:346-367,1346-1359` | P0 | |
| PAR-043 | While optimistic sidebar moves are pending, persist the **pre-optimistic** sidebar. | `CM:346-358` | P1 | |
| PAR-044 | **Warm in-memory tier.** Keep up to 6 recently viewed conversations (each at most 500 messages and 4 MB) and reuse one on switch-back without re-downloading, but only if it is not streaming and `summary.updatedAt` is unchanged. A warm chat that was streaming is re-hydrated. | `CM:317-344,1027-1091`, `T/CMR:240` | P0 | |
| PAR-045 | **Restore the last selected conversation** on launch, but only if the user hasn't navigated since launch and the id still exists. | `CM:285-315` | P0 | |
| PAR-046 | Settings → "Clear cached chats" empties the cache. It never erases drafts or saved recordings, and says so. | `OA:UI/Settings/SettingsView.swift:45-58` | P1 | |
| PAR-047 | All persistence uses native `storage.*` (it survives bundle swaps and WebKit eviction), never localStorage or IndexedDB. | ARCHITECTURE | P0 | |
| PAR-048 | On `memory.warning`, drop the warm tier, image caches and off-screen rendered rows. | BRIDGE | P1 | |
| PAR-049 | **History delta cache.** Send `cachedEntryHashes` (SHA-256 of `JSON.stringify(entry)`, at most 2048) and rebuild from `entryOrder`. On an invalid delta, retry once without hints. | `P:CachedHistoryRequest`, `TUI:history-cache.ts`, `Exocortex/docs/ssh-history-cache.md` | P2 | Saves bandwidth on cellular. |
| PAR-050 | Persist the sidebar only after one authoritative load (`hasLoadedSidebar`). Histories for deleted conversations are pruned. | `CM:346-358,1346-1354` | P0 | |
| PAR-418 | **Conversation list by digest** (`sidebar-digest-sync`, Exocortex `tui/src/sidebar-cache.ts`). The client keeps the daemon's exact serialized rows (`daemon/sidebar-cache.ts`), follows the sidebar events, and sends a digest (256 bucket hashes + folders) before the bootstrap ping, in a second `client_capabilities` after the open chat's load; the daemon answers with only the differing buckets and the list is rebuilt before anything else sees it (a delta it cannot rebuild asks for `list_conversations`). The rows are stored gzip+base64 under `cache/sidebar-rows` (3.5 MB → 440 KB for 7066 conversations), saved at most every 30 s and on background, loaded after first paint, digest precomputed meanwhile. Measured: 4.2 MB per connect → 155 KB. | `P:ClientCapabilitiesCommand.sidebarDigest`, `shared/sidebar-digest.ts` | P0 | `test/sidebar-cache.test.ts` checks the digest against the daemon's algorithm. |
| PAR-419 | **First-paint sidebar cache is slim** (`cache/sidebar` v2): the rows shown at once (top level, pinned, expanded folders, the open chat), every folder and each folder's totals (count, unread; live work zeroed), shown until a whole list is in. The stored whole list fills the sidebar only if the daemon's has not come 3 s after it loaded. v1 caches still load. Before: 3.5 MB read and parsed before first paint. | `CM:285-315` | P0 | Replaces the 12 MB bound of PAR-040 for the sidebar. |

## 4. Sidebar & organisation

| ID | Feature / behaviour | Source | Pri | Notes |
|---|---|---|---|---|
| PAR-051 | **Order.** Folders and conversations share one placement list per parent: pinned first, then ascending `sortOrder` (`compareConversations`). | `OA:UI/Sidebar/SidebarNode.swift:70-176`, `TUI:sidebar/order.ts`, `shared/messages.ts:612-624` | P0 | |
| PAR-052 | **Pinned section.** A "PINNED" header (with a pin icon) over pinned items, then a hairline divider, shown only when both pinned and unpinned items exist. Unpinned items have no header. | `SidebarView.swift:159-179` | P0 | |
| PAR-053 | **Tree folders** expand in place, recursively, indenting 14pt per level. The chevron rotates 90° with `smooth 0.24s` (no animation with Reduce Motion). The set of expanded folder ids is persisted. | `SidebarItemRow.swift:33-65,158-195`, `SidebarView.swift:22,69-70,265-274` | P0 | |
| PAR-054 | **Folder row:** icon, name, recursive "N CHAT(S)" count, aggregate activity indicator (PAR-058), and a red unread badge (count capped at "99+", hidden when muted, label "N unread conversation(s)"). A trailing 44pt "+" creates a draft in that folder ("New chat in \<name\>"). | `SidebarItemRow.swift:151-212` | P0 | |
| PAR-055 | **Conversation row:** ★ in warning colour when marked, any mark emoji, the title on one line ("Untitled chat" when blank; "pending" while auto-titling), and a muted line "\<relative time\> · N message(s)". 🔕 appears only for an *explicit* mute. The open row gets the selection background, a 3pt accent rail and a bold title. | `SidebarItemRow.swift:230-280`, `TUI:sidebar/render.ts:347-387` | P0 | |
| PAR-056 | **Relative timestamps** ("now" under 60s, else abbreviated relative such as "5 min. ago") are refreshed by **one** 60s ticker for the whole list. There are no per-row timers and no per-second re-renders. | `SidebarView.swift:48`, `todo:exocortex-phone-client` | P0 | |
| PAR-057 | **Activity indicator colours** follow TUI rules (one filled-circle glyph; a count shown only when greater than 1, capped at 99+). **Priority: accent > yellow > green;** idle shows nothing. **accent** = streaming, or a local optimistic send. **warning/yellow** = waiting, meaning any of: `providerWaiting` (a network or usage-limit wait), a durable Chrono sleep or wait, an inline long sleep, or a message queued on the global-idle gate. **success/green** = unread, finished, no model work, and not muted. | `TUI:sidebar/activityindicator.ts:6-43`, `TUI:taskvisibility.ts`, `OA:SidebarActivityIndicators.swift` | P0 | The old app used yellow only for "queued"; TUI semantics supersede it. Unread is suppressed while there is model work. |
| PAR-058 | **Folder aggregate indicator.** Accent with the count of streaming descendants (excluding inline sleeps); else yellow if any descendant is long-sleeping or global-idle queued; else green if any is unread and the folder is not muted. `providerWaiting` is not aggregated. | `TUI:sidebar/render.ts:57-107` | P0 | |
| PAR-059 | **Count badges after the indicator.** `◆N` (accent) = subagents (Exocortex children plus Claude Code Agent/Workflow tasks). `$N` (warning) = background commands. `◷N` (success) = Chrono tasks, excluding sleep and wait. A count of 1 shows the bare symbol. They come from `subagentCount`, `backgroundTaskCount` and `tasks`. | `TUI:sidebar/render.ts:46-55,119-135` | P1 | |
| PAR-060 | **Effective mute.** A conversation is muted if it, or any ancestor folder, is muted. Muting hides green unread state and the folder badge, and suppresses notifications. Honour `notificationsMuted` from the daemon. | `TUI:sidebar/folders.ts:59-84`, `shared/messages.ts:571-577` | P0 | |
| PAR-061 | **Search.** A "SEARCH CHATS" field in the sidebar header (no autocapitalisation or autocorrect) with a clear button. Debounced 160ms and run off the main thread. Case-insensitive substring match over titles (mark emoji stripped) and folder names, across all folders. Results are a flat "SEARCH RESULTS // N" list, pinned first. An empty result uses the system "no results" style. Drag-reorder is disabled while searching, but dropping into a folder still works. | `SidebarHeader.swift:14-35`, `SidebarView.swift:71-80,180-195,347`, `TUI:sidebarsearch.ts:104-143` | P0 | |
| PAR-062 | Pull-to-refresh sends `list_conversations` (fixed reqId `ios-sidebar-refresh`-style). | `SidebarView.swift:55`, `CM:483-490` | P1 | |
| PAR-063 | **Empty, loading and error states**, centred in the list viewport: a spinner with "Connecting to SSH…" or "Loading chats…"; "No conversations" with a New chat button; or the error text with Retry (`reconnectNow`). | `SidebarView.swift:547-560`, `todo:exocortex-phone-client` | P0 | |
| PAR-064 | **Sidebar header controls:** search, a "…" menu (Organize, Settings), New folder (`folder.badge.plus`), and New chat (`plus`, which creates a root draft and pages to Chat). | `SidebarHeader.swift:36-43` | P0 | |
| PAR-065 | **New folder** prompt: "Folder name" field (word capitalisation, no autocorrect), message "The folder will be created at the top level of the sidebar.", Cancel and Create. Create is disabled when the name is blank or a create is already in flight. On failure the prompt reopens after 250ms with the name preserved and the error shown. Sends `create_folder {name, parentId: null, items: []}`, confirmed by a correlated `ack`, with a 12s timeout. | `SidebarView.swift:114-135,287-303`, `CM:496-526` | P0 | |
| PAR-066 | **Long-press a conversation.** On touch-down the row lifts after 0.15s (scale 1.025, `smooth 0.45`). The press is recognised at **0.6s** with a **medium impact haptic (intensity 0.9)**. Moving more than 14pt cancels. A vertical list scroll or a horizontal page swipe still wins. The row stays reusable after a cancel or dismiss. | `SidebarConversationPressSurface.swift:4-52,193-242`, `SidebarView.swift:109-112`, `todo:exocortex-phone-client` (timing iterations) | P0 | These timings took several user iterations to settle. |
| PAR-067 | **Action menu.** The rest of the screen dims to the app background at 64% opacity, leaving an even-odd cut-out around the real row so the lifted row stays visible (shadow black 34%, radius 16, y 7). The 244×153 menu sits 9pt below the row, or above if it doesn't fit, clamped 14pt from the edges, and appears with scale 0.94 plus fade. Items are 50pt tall: **Pin/Unpin** (accent), **Mark/Unmark** (★, warning), **Delete** (error colour). A pressed item shows a 15% accent wash. The dim covers the bottom safe area too. | `SidebarConversationActionMenu.swift:84-292` | P0 | Themed, not the system context menu. Backdrop through the full safe area. |
| PAR-068 | **Extra action-menu items** (from the TUI menu and the Console): Mute/Unmute, Rename…, Move to folder…, Clone, Copy id. | `TUI:sidebar/conversationactions.ts`, `ChatConsoleControls.swift:185-198` | P1 | Grow the menu height to fit. |
| PAR-069 | Lifting the finger without dragging leaves the menu open for a tap. Tapping the dim dismisses it (`smooth 0.16`). Pin and Mark apply immediately, then dismiss. Delete dismisses, then confirms (PAR-072). | `SidebarView.swift:94-106,400-403` | P0 | |
| PAR-070 | **Drag after the lift (16pt or more).** The menu is replaced by a floating preview (bubble icon plus title, max width 230, accent border) 24pt above the finger. **Folder drop target:** 10% accent fill, 2pt accent stroke, scale 1.015 over 0.16s; not the conversation's current folder. **Reorder target:** an accent capsule before or after a row in the same pinned group, never while searching. **Selection haptic** each time the target changes. Dropping into a folder auto-expands it. Both moves apply optimistically in one `smooth 0.20` transaction. | `SidebarView.swift:332-423`, `SidebarItemRow.swift:44-56,105-115` | P1 | |
| PAR-071 | **Edge auto-scroll while dragging:** a 76pt edge zone, up to **1240 pt/s**, eased by proximity^1.45, driven per animation frame. It scrolls only the sidebar list, never the pager, and re-evaluates the drop target every tick. | `SidebarConversationPressSurface.swift:244-376` | P1 | |
| PAR-072 | **Delete confirmation:** "Delete “\<title\>”?" / "The conversation will be moved to Exocortex’s undoable trash." with "Delete Conversation" (destructive) and Cancel. Sends `delete_conversation`. | `SidebarView.swift:136-154` | P0 | |
| PAR-073 | **Optimistic moves.** `move_sidebar_items {items, parentId, before?, placement?: "bottom", preservePinned}`. The local projection mirrors the daemon: moving into a folder unpins and goes to the top of its unpinned section; a reorder lands at the midpoint between neighbours. Pending moves mask authoritative updates until their echo arrives (`sidebar_items_reordered`, `sidebar_state_patched` or a list), with a 10s TTL. With no echo after 3s, send `list_conversations`. On an error, roll back the snapshot and show "Could not move \<label\>; the sidebar was restored." | `CM:557-654,3002-3176`, `TUI:sidebar/pendingmoves.ts`, `TUI:sidebar/optimisticmove.ts` | P0 | Avoid flicker-back from unrelated updates by re-projecting pending moves over fresh lists. |
| PAR-074 | **Verified sidebar mutations.** For menu and bulk mutations (delete, pin, mark, mute, move, folder ops), follow the command with `list_conversations` using the **same reqId**, then check the postcondition. On failure: "The daemon did not apply this sidebar change. The sidebar has been refreshed." | `OA:Core/SidebarMutationVerification.swift`, `CM:1398-1406,2938-2940` | P1 | |
| PAR-075 | **Pin placement:** pinning puts the item at the bottom of the pinned section (`bottomPinnedOrder`); unpinning puts it at the top of the unpinned section (`topUnpinnedOrder`), optimistically. Multi-select: if all are pinned, unpin all; otherwise pin all (`pin_sidebar_items`). | `TUI:sidebar.ts:126-172` | P0 | |
| PAR-076 | **The daemon owns the order.** Sending, streaming, unread changes and new messages never move a conversation on the phone; it applies the daemon's order (lists, `sidebar_items_reordered`, state patches) as given, pinned items and folders included (Exocortex 69129c15: sending no longer reorders a thread). Only a new conversation shows at the top of its folder before the daemon confirms it (PAR-082). | `TUI:sidebar/optimisticconversations.ts`, `TUI:sidebar/order.ts` | P0 | Was a client-side bump on send (removed Nov 26). |
| PAR-077 | **Organize sheet.** Multi-select conversations (sorted by updatedAt, descending). Actions: Move (top level or a folder), Pin selected, Unpin selected, Move to trash (with a confirmation such as "Move N conversations to undoable trash?"). Prefer one `delete_conversations`; if sequential, stop at the first failure and keep the rest selected. Also: "Undo last deletion" / "Redo deletion", and a list of folders that open the inspector. | `OA:UI/Sidebar/SidebarManagementView.swift:12-86` | P1 | |
| PAR-078 | **Folder inspector.** Name with Rename, Pin/Unpin, Mute/Unmute, and "Create subfolder". A folder instructions editor (`load_folder_instructions` / `set_folder_instructions`; footer "Instructions are inherited by conversations below this folder. Clearing removes only this folder’s document."). "Delete folder…" offers "Remove folder shell; keep children" (`mode: unwrap`) or "Move folder and children to trash" (`mode: recursive`). | `SidebarManagementView.swift:100-141`, `TUI:sidebar/folderactions.ts` | P1 | Equivalent to the TUI's 📄 AGENTS.md row. |
| PAR-079 | **Undo for trash.** After any delete, show a snackbar "Moved to trash · Undo" (`undo_delete`). Redo lives in Organize. | `TUI:keybinds` (Ctrl+R), `SidebarManagementView.swift:15-18` | P1 | Improves on the old app, where undo was buried in sheets. |
| PAR-080 | **The open conversation disappears** (`conversation_deleted`, a patch removal, or missing from a list and not optimistic): deselect it, clear its queue shadows, drop its warm and cached history, and show the empty Chat page. | `CM:1611-1665`, `TUI:events/conversations.ts:138-168,232-250` | P0 | |
| PAR-081 | **Sidebar events.** `conversations_list` and `conversation_moved` are authoritative (no revision bump when equal). `sidebar_items_reordered` applies sortOrder deltas. `sidebar_state_patched` applies upserts and explicit removals. `conversation_marked`, `conversation_pinned`, `conversation_updated` (upsert; sync model, effort, fast and goal into the open chat) and `conversation_restored` (upsert and focus) are applied as they arrive. | `CM:1611-1665,3097-3176`, `TUI:sidebar/updates.ts` | P0 | |
| PAR-082 | **Optimistic new-conversation row** on the first send of a draft: title "pending", `streaming: true`, `messageCount: 1`, at the top of its folder. It survives lists that predate it, is confirmed by `conversation_created`, and is removed on a correlated `error` (with "✗ Could not create conversation: …" if the user had navigated away). | `CM:2115-2261`, `TUI:sidebar/optimisticconversations.ts:30-59` | P0 | |
| PAR-083 | **Emoji marks** as title prefixes: 🕐 scheduled, 🔥 urgent, 🧪 experiment, 📝 reference, 🐛 bug, 💡 idea, 🔒 protected, ✅ done, 📡 watching. Set via `rename_conversation` from the action menu; choosing the same mark again toggles it off. | `TUI:marks.ts:22-92`, `TUI:sidebar/marks.ts` | P2 | |
| PAR-084 | "Next unread or streaming" quick-jump, wrapping around the list. | `TUI:sidebar/navigation.ts:82-124` | P2 | |
| PAR-085 | In a folder draft, show the folder's `effectiveInstructions` as an "Instructions (inherited)" box. | `TUI:state.ts:498-506` | P2 | |
| PAR-086 | Daemon update status from `pong.updateStatus`: "Update available" or "Restart needed" (accent) in the sidebar footer or in Settings. | `TUI:sidebar/render.ts:25-32,411-433`, `TUI:update-status.ts` | P2 | |
| PAR-087 | **Title rules:** show the first line of the title only. Strip the mark emoji for search and sorting display. Show "Untitled chat" when blank. | `OA:Core/ChatModels.swift:26-29`, `TUI:sidebarsearch.ts:100-102` | P0 | |
| PAR-088 | **Unread on open.** The daemon clears unread when a conversation is opened. Record whether it was unread just before opening, for PAR-105. | `TUI:conversationscroll/position.ts:49-56` | P1 | |
| PAR-089 | **Sidebar performance.** The hierarchy projection is cached and rebuilt only on data change. Drag, geometry and edge-scroll frames never regroup or re-sort every conversation. | `todo:exocortex-phone-client` (sidebar perf items) | P0 | The old app had a measured bottleneck here. |
| PAR-090 | Tapping a `◆` subagent badge, or a subagent task row (PAR-309), opens the child conversation. | `TUI:activitypanel.ts:309-319` | P2 | |

## 5. Conversation loading & history

| ID | Feature / behaviour | Source | Pri | Notes |
|---|---|---|---|---|
| PAR-091 | **Opening a conversation:** `unsubscribe` the previous one (unless a send or create there is still pending), `subscribe` the new one, then `load_conversation {reqId (unique per open), convId, requestedAt, turns or viewport}`. A load reply with a stale reqId is dropped (open A→B→A ignores the first A). | `CM:1027-1133`, `T/CMR:240` | P0 | |
| PAR-092 | **What shows while loading.** "Loading conversation…" appears only when there are no cached or warm rows. Otherwise cached rows show immediately with "Syncing…" in the subtitle. **Hydration never adds or removes a footer** under the transcript. | `todo:chat-switch` (syncing footer shift), `ChatTranscriptView.swift:244-245` | P0 | |
| PAR-093 | **Opening window size.** Send `viewport {rows, cols}`, estimated from the transcript height, line height and character width, together with `history-block-pagination`, so the first page fills about two screens within the byte budget. Folded (Show all work off), add `folded: true`: the daemon counts each turn as its prompt and reply, and a top-level conversation's own subagents' messages as no rows (Exocortex e0b33e8f). | `P:LoadConversationCommand.viewport`, `TUI:historypagination.ts:24-46` | P1 | The old app always sent `turns: 5`. |
| PAR-094 | **Initial backfill.** The open names the next older page (`initialBackfill {reqId, turns: 10}`); the daemon sends it right behind `conversation_loaded` (which names it in `initialBackfillReqId`), so opening is one round trip. It is prepended without moving the viewport. A daemon that does not push it is asked for it (`requestSource: "initial-backfill"`) when fewer than 24 messages loaded. | `P:LoadConversationCommand.initialBackfill`, Exocortex 209d9fc3, `TUI:main.ts` (`requestOlderHistory`) | P1 | |
| PAR-095 | **Older pages:** `load_conversation_history {beforeEntryIndex, beforeBlockIndex?, turns: 15, requestSource: "viewport"}`. Drop the page if its `historyEndIndex`/`historyEndBlockIndex` no longer matches the current start. Prepend it after the pinned instructions, and re-join an AI entry that was split across pages. Update the start indices and `hasOlderHistory`. | `CM:1135-1167,1777-1798`, `TUI:events/conversations.ts:446-516` | P0 | |
| PAR-096 | **Auto-load older history** when scrolling near the top (within about half a viewport), with a visible "Loading earlier…" row. **Loading older history keeps the visible message pinned: zero jump.** | `T/VP`, `todo:scroll-position`, `TUI:historypagination.ts:79-98` | P0 | The old app required tapping "Load earlier messages"; auto-loading improves on that. |
| PAR-097 | Row identity is `<conv>-entry-<absoluteIndex>`. System instructions are `<conv>-instructions`, always first, and don't consume an index. | `CM:2050-2064` | P0 | |
| PAR-098 | **`history_updated`.** Replace the window atomically, keeping an older loaded prefix unless `resetHistoryWindow` is set. Deduplicate optimistic user rows by `startedAt` or `queueEntryId`. For `pendingAI`: present means apply it as the live tail; explicitly `null` means remove the live row and stop streaming; omitted (legacy daemons) means keep the local live row. Keep loaded tool bodies. | `CM:1688-1753,1992-2010`, `TUI:events.ts:343-488` | P0 | |
| PAR-099 | **`conversation_loaded`** sets provider, model, effort, fastMode, contextTokens, goal, btw, queuedMessages, hasOlderHistory and the start indices. It removes the live row unless `pendingAI` is present. | `CM:1688-1753`, `TUI:events/conversations.ts:264-444` | P0 | |
| PAR-100 | After a reload, re-insert an unaccepted optimistic user row before the live row, unless a canonical user row with the same `startedAt` exists. | `CM:2021-2035` | P0 | |
| PAR-101 | **Tool outputs are loaded lazily.** History omits result bodies (`toolOutputsIncluded: false`). Request them with `load_tool_outputs {toolCallIds}` when a tool row is expanded; prefetch results within ±1 viewport. Requests are deduplicated, and an empty string is a valid output. A missing id shows "This result is no longer available. Tap to retry."; a timeout shows "Tool result timed out. Tap to retry." Bodies survive canonical refreshes. | `CM:1171-1201,1755-1775,2077-2101`, `TUI:events/tool-outputs.ts` | P0 | |
| PAR-102 | **Load errors:** "The conversation did not respond. Retry to resync; your draft is safe." with Retry (re-select if connected, otherwise reconnect). "Earlier history timed out. Retry loading." | `CM:1115-1167`, `OA:UI/Chat/ChatView.swift:73-76` | P0 | |
| PAR-103 | **`conversation_unwound`.** Drop rows with entry index ≥ `historyTotalEntries`, clamp the start index, set contextTokens, upsert the summary, and drop warm and cached copies. If only the instructions remain but the total is above 0, reload. | `CM:1418-1454`, `T/CMR` (unwind removes exactly the suffix) | P0 | |
| PAR-104 | **Read position per conversation**, either tail-follow or a message anchor plus offset. Saved on paging away, after a drag ends, on a jump and at teardown; restored on reopen; persisted in the cache. | `ChatTranscriptView.swift:256-260,424-429`, `T/VP` | P0 | |
| PAR-105 | **Opening an unread conversation** scrolls to the start of the latest final response if it is taller than the viewport, otherwise to the bottom. Read conversations restore their saved position. | `TUI:conversationscroll/position.ts:63-119` | P1 | |
| PAR-106 | Never unsubscribe a conversation that has a pending send or create until it is accepted. Then unsubscribe it if the user has navigated away. | `CM:1093-1113,2206-2219` | P0 | |
| PAR-107 | **Never show model-only notices:** metadata `kind` of `client_host`, `remote_host` or `conversation_goal`. Legacy `realtime_call_status` rows stay muted. | `shared/messages.ts:234-244` | P0 | |
| PAR-108 | **Images without bytes.** History keeps image base64 only for the newest 8 entries; older images carry an `imageId`. Show a placeholder and fetch a preview with `get_image` (PAR-253) instead of "bytes omitted". | `Exocortex/docs/conversation-display-pages.md`, `docs/inline-images.md` | P1 | The old app couldn't show these images at all. |
| PAR-109 | A reload of the same conversation (reconnect, or `conversation_loaded` again) keeps local live state, loaded tool bodies, disclosure state and the reader anchor. | `TUI:events/conversations.ts:264-444` | P0 | |
| PAR-110 | `conversation_loaded.queuedMessages` seeds the queue shadows (PAR-143) until the next `queue_updated` arrives. | `P:ConversationLoadedEvent` | P0 | |

## 6. Transcript rendering

| ID | Feature / behaviour | Source | Pri | Notes |
|---|---|---|---|---|
| PAR-111 | **User message.** A right-aligned bubble that hugs its longest line, up to the width minus a 24pt leading gap. 12/9pt padding, square corners, `userBg` fill, accent left rail, right-aligned text, plain (no markdown). | `OA:ChatMessageRow.swift:98-127`, `ChatBlockView.swift:54-71`, `T/Dev:1152` | P0 | |
| PAR-112 | **Automated prompts** (`metadata.automation`, `user_message.automation`) use `automatedUserBg` and a muted italic "⚙ \<label\>" under the bubble. Labels: Notification, Background completion, Chrono, Chrono hard wake, Exo delegation, Subagent completion, Goal continuation, Daemon restart. | `ChatMessageRow.swift:123-139`, `TUI:conversation.ts:63-85` | P0 | Superseded by PAR-402: notifications no longer use the user's bubble. |
| PAR-113 | **User images:** a row of 84×84 aspect-fill thumbnails under the bubble, decoded small. Tap opens the viewer (PAR-252). If bytes are absent, show an "N image attachment(s)" block. | `ChatMessageRow.swift:118-122`, `OA:TranscriptImageView.swift` | P0 | |
| PAR-114 | **File envelopes** (`<exocortex_file name_base64 size_bytes truncated>`) in user text are parsed back into file chips: icon, name, size, and "· truncated" in warning. Tapping opens "\<name\> · extracted text" in the reader. Accessibility hint: "Opens the extracted text sent to the model, not the original file." | `ChatBlockView.swift:86-133`, `OA:Core/ChatModels.swift:333-406` | P0 | |
| PAR-115 | **Assistant message:** full width, left-aligned, 9pt between blocks, natively selectable. | `ChatMessageRow.swift:141-158` | P0 | |
| PAR-116 | **Metadata footer:** `MODEL \| N.N tok/s \| DURATION` in uppercase metadata font, monospaced digits, on one line with middle truncation. Throughput is the EWMA from `generationThroughput` ("—" when unknown); duration counts from `workTimerStartedAt` (the daemon's run start, taken from `streaming_started`; Exocortex dd48021a: restarts at 0 only when the conversation goes from idle to working, and anything joining the run, typed messages mid-stream included, keeps the count; the phone never resets it locally), else `startedAt`. It ticks every 1s while live and is static after `endedAt`. A "Show token counts" setting (PAR-329) adds `\| N TOKENS`. Accessibility reads all values comma-separated. **Finish clock replaces the timer (Oct 2026, `TUI:metadata.ts renderMetadata` / `formatFinishTime`, Exocortex 1be069c0):** while the AI works (no `endedAt`, or the row is live) the third part is the live duration timer; once a message is final (has `endedAt`, not streaming) it is REPLACED, on the render where it becomes final, by when it finished (`endedAt`, absolute epoch ms) in the phone's local zone on a 12-hour clock: `Opus-5.5 | 87.9 tok/s | 2:03pm`, `… | yesterday 10:41pm`, `… | Oct 19 9:12am`, `… | Oct 19 2025 9:12am` in another year (no leading zero on the hour, lowercase am/pm, no space; 12:00pm is noon). No arrow, and the duration is not shown once final (it stays in the data). Messages without `endedAt` keep their duration. With token counts on: `… | 2:03pm | 1,234 tokens`. VoiceOver drops the duration with the visual: "Model …, N tokens per second, finished at 2:03 PM" / "finished yesterday at 10:41 PM" / "finished Oct 19 at 9:12 AM". The second tick stops when the row goes final; today/yesterday roll over at local midnight while the app is open (`useLocalDay`), and on the next render otherwise. No 24-hour toggle or show-duration option on the phone. | `OA:AssistantResponseMetadataView.swift`, `TUI:metadata.ts:57-89`, `todo:streaming-stability` (stays one line) | P0 | The line must not reflow when its width changes. On narrow screens the model name ellipsizes first, as with the duration. The line is uppercased by CSS like the rest (`2:03PM`); the string itself (title, tests) is lowercase. |
| PAR-117 | **One footer per run of assistant segments.** Consecutive segments up to a real user message share one footer (`combineMessageMetadata`). A gap of more than 2h restarts it. | `TUI:conversation.ts:126-227` | P1 | |
| PAR-118 | **Model display names** come from the same rules as `shared/src/model-display.ts`: Opus-5.5, GPT-6-Astra, GPT-6.1-Sol, Daybreak Blue, DeepSeek V4 Pro; date and `[1m]` suffixes stripped; otherwise capitalise the first letter. | `Exocortex/shared/src/model-display.ts`, `AssistantResponseMetadataView.swift:47-68` | P0 | Vendor this file with the protocol sync. |
| PAR-119 | **Duration format:** `Ns`, `Nm Ns`, `Nh Nm Ns`, `Nd …`, `Nw Nd …`. | `AssistantResponseMetadataView.swift:78-97` | P0 | |
| PAR-120 | **No wall-clock timestamps on messages.** The old app removed them deliberately and the TUI has none. | `todo:exocortex-phone-client` | P0 | Do not add them. |
| PAR-121 | **Thinking.** Adjacent thinking fragments merge into one collapsed "THINKING" disclosure (muted, tracked). Expanded, it shows markdown in the secondary colour with a top rule, and "OPEN" at the right. Empty thinking is hidden. | `OA:ThinkingBlockView.swift`, `ChatBlockSequence.swift:101-109` | P0 | |
| PAR-122 | **Disclosure state** (thinking, tools, system pills) is keyed `<rowId>:<blockId>` and survives streaming, completion, identity upgrades and reloads. At most 1000 keys, persisted in the cache. | `OA:Core/DisclosureStore.swift`, `todo:scroll-position` | P0 | |
| PAR-123 | **Tool call row.** The label (uppercase, tracked) is drawn in the tool colour (PAR-146); bash shows "$ BASH"; `mcp__server__tool` is labelled with the server (`claude_ai_` stripped, `_` → space). Below it, up to 3 lines of summary; `presentation.detail` replaces the summary. An "ERR" badge or ✗ marks an error result. The call is paired with its result by `toolCallId` (by name for legacy blocks). A disclosure is offered only when output exists. Tool-coloured rail. | `OA:ToolBlockViews.swift:59-175`, `TUI:blockrenderer.ts:249-283`, `ChatBlockSequence.swift:111-181` | P0 | |
| PAR-124 | **Bash segment styling.** If an executable matches an external tool style's `cmd`, that segment gets the tool's label and colour. Commands are split on top-level `; && \|\| \| \|&`. Skipped before matching: wrappers (`timeout`, `env`, `nohup`, `nice`, `time`, `/usr/bin/time -f …`), setup (`cd`, `export`, `NAME=v`) and comments. Heredoc and `--stdin` continuation lines keep the style. Prompted `$ ` transcripts render line by line. | `TUI:toolstyles.ts`, `TUI:toolcalllogical.ts`, `TUI:bashsegments.ts` | P1 | |
| PAR-125 | **Expanded tool output:** "Read full output" (reader titled with the tool label) and "Copy" (full output), then a verbatim preview of the first 6000 bytes ending "… preview; open full output above". Error colour when `isError`. "No output." when empty. A spinner while it loads. The row auto-expands, animated, once the output arrives. An error shows "Retry result" and forces the row open. | `ToolBlockViews.swift:44-150` | P0 | |
| PAR-126 | Non-shell tool calls longer than 12 rows show 8 rows plus "… +N more lines" until expanded. Bash calls always render in full. | `TUI:blockrenderer.ts:119-146` | P1 | |
| PAR-127 | **Images the model attached** (`tool_result.images: ImageRef[]`) render after the message's text through `get_image`. Always shown (PAR-400), folded work included: a message delivered into the turn after them (the owner's next-turn message, a notification) does not fold them away; they stay where Show all work shows them, closing the part of the reply before that message (Exocortex `planGutter`). | `TUI:conversation.ts:431-472`, `docs/inline-images.md` | P1 | |
| PAR-128 | **System messages:** colour from `msg.color` (muted, warning, error or success; default muted). Shown as a collapsed pill with an info icon and 3 lines of text; expands to full markdown, labelled "System notice". Long-press offers Copy. The `system_message` event is deduplicated by `streamSeq` or id. | `ChatMessageRow.swift:160-201`, `CM:1456-1460`, `T/CMR` | P0 | |
| PAR-129 | **Errors:** `error` events scoped to this conversation, or unscoped, show as "✗ \<message\>" in red. `queue_notice` shows "✗ msg" in red or yellow. | `TUI:events.ts:146-181,307-309` | P0 | |
| PAR-130 | Provider notices (`kind: provider_notice`, such as "Claude account switched from "main" to "max2": …", or Claude Code compacting) are shown as system notices. | `shared/messages.ts:234-244`, `Exocortex/docs/claude-accounts.md` | P0 | |
| PAR-131 | **Compaction divider:** a muted rule "─── Compaction finished ───" for `kind: context_compaction_finished`, with space above and below. | `TUI:conversation.ts:88-98` | P0 | |
| PAR-132 | **System Instructions** box, always pinned at the top of loaded history: accent border titled "System Instructions", dim text, collapsible, hidden when empty. | `TUI:conversation.ts:576-601`, `ChatMessageRow.swift:160-201` | P0 | |
| PAR-133 | A text block that starts with `[Context:` renders as plain dim text. | `TUI:blockrenderer.ts:220-247` | P2 | |
| PAR-134 | **Size caps:** 128 blocks per message ("128-block preview · Open all N blocks"), 128 markdown pieces, paragraphs over 24,000 bytes preview 8,000 characters ("Read full paragraph (N characters)"), table cells capped at 2,000 characters. Each "Open" goes to the full reader. | `ChatBlockSequence.swift:32,54-63`, `SelectableMarkdownContent.swift:39-84` | P1 | |
| PAR-135 | **Markdown:** headings (bold at 1.4×, 1.2×, 1.05×, with the header accessibility trait), blockquotes (2pt bar, 12pt indent), ordered, unordered and nested lists (12pt per level, up to 12 levels), task lists ☑/☐, horizontal rules, inline bold, italic, strikethrough, `code` (8% background) and links (accent, underlined), fenced code (including an unfinished fence while streaming, and `~~~`), and 4-space indented code. Monospaced base font scaled with Dynamic Type. | `OA:Core/MarkdownProjection.swift`, `SelectableMarkdownContent.swift`, `SelectableMarkdownText.swift`, `T/Render` | P0 | |
| PAR-136 | **Code blocks:** a header with the uppercase language (or "CODE") and three 44pt actions: **Wrap/No wrap** (default no-wrap with horizontal scroll), **Open** (reader) and **Copy** (the complete source, even past the preview). Preview of 8,000 characters with "Preview · OPEN/COPY includes the complete code." Surface at 40% opacity with a hairline border. | `SelectableMarkdownContent.swift:86-121` | P0 | |
| PAR-137 | **Syntax highlighting** with the TUI palette: keyword #c792ea, string #c3e88d, comment #5f6978, number #f78c6c, type/operator #89ddff, function #82aaff, punctuation #b4b4b4. Diff `+` uses the string colour, `-` the number colour and `@@` the type colour. Languages: ts, js, py, rust, go, sh, json, yaml, html, css, sql, c/cpp, java, kotlin, cs, swift, toml, diff, md. | `TUI:markdown/highlight.ts` | P1 | The old app had no highlighting. |
| PAR-138 | **Tables:** a grid that scrolls both ways with a pinned header row (selection background) and honours column alignment. Columns are 160, 136 or 124pt wide for 2, 3 or more columns, up to 12 columns. Inline markdown and math work in cells. Max height 360 when there are more than 10 rows. Offers "Open full response". Accessibility label "Markdown table". | `SelectableMarkdownContent.swift:123-161`, `TUI:markdown/tables.ts` | P0 | |
| PAR-139 | **Math.** Inline `$…$` and `\(…\)`; display `$$…$$` and `\[…\]`. **Currency guard:** an opening `$` can't be followed by whitespace; a closing `$` can't be preceded by whitespace or followed by a digit, so "$5 and $10" stays text. Math is skipped inside code spans and fences, and inline math can't cross a newline. Rendered with KaTeX in the text colour; display math scrolls horizontally. **Copying a selection that contains math yields the LaTeX source.** Display math has a "Copy LaTeX" action. Bad TeX falls back to the source. | `OA:Core/MathSyntax.swift`, `NativeMathRenderer.swift`, `Docs/MathAndStreaming.md`, `TUI:markdown/math.ts` | P0 | KaTeX replaces SwiftMath and its `\hspace`/`\kern` fallbacks. |
| PAR-140 | **Links:** inline `[label](target)`, `<https://…>` autolinks and bare `https?://` URLs, with trailing punctuation trimmed (balanced parentheses kept). http(s) opens with `shell.openURL`; local paths go through PAR-338. | `TUI:links.ts`, `SelectableMarkdownText.swift:134-158` | P0 | |
| PAR-141 | **Text selection** works natively in assistant, user, thinking, tool output and system text. **A selection survives streaming updates:** only the changed suffix of the text is replaced. Starting a selection pauses tail-follow (PAR-167). | `todo:exocortex-phone-client` (selection fix), `SelectableMarkdownText.swift:159-178`, `ChatTranscriptView.swift:594-603` | P0 | |
| PAR-142 | **Message long-press menu:** "Copy message" (plain block text joined by blank lines), "Edit / rewind" (only when PAR-266 allows), and Share. System rows offer Copy. | `ChatTranscriptView.swift:221-228` | P0 | |
| PAR-143 | **Queued messages** render after the live turn as muted bubbles (58% opacity, muted rail) with an italic label: "queued: steer" (a person's next-turn message on a steering provider), "queued: next turn" (Anthropic or automated), "queued: message end", "queued: global idle", "queued: after \<title\>", "queued: after folder \<label\>", or "queued: at 14:05" (with seconds when under 1h; "Oct 10 14:05" when not today). Grouped as next-turn, then message-end, then specific target, then global idle, FIFO within each group. Optimistic entries show a mini spinner. Long-press offers "Remove from queue". | `ChatMessageRow.swift:39-95`, `TUI:queue.ts:58-93` | P0 | |
| PAR-144 | **Live status lines under the pending turn:** a "Compacting…" spinner; yellow "Waiting for connection… 3m 12s" or the daemon's usage-wait label; retry notices "⟳ \<msg\> — retrying in Ns (a/m)…" or "retrying at \<time\>" for a usage-limit reset. | `TUI:conversation.ts:41-61,646-661`, `TUI:events/notices.ts:42-48` | P0 | |
| PAR-145 | **Empty conversation:** "No messages", not shown in the draft view. The state row is at least 160pt tall and centred. | `ChatTranscriptView.swift:246-249` | P0 | |
| PAR-146 | **Tool label and colour registry**, in priority order: per-call `presentation.toolStyle` and `bashStyles`, then `tools_available.tools`, then `externalToolStyles`, falling back to the theme `tool` colour. Cached in the snapshot so cold start is styled correctly. | `CM:1636`, `TUI:toolstyles.ts:418-435` | P0 | |
| PAR-147 | An `exo` subagent tool call shows "subagent: \<prompt\>". If its child conversation is known, tapping it opens that conversation. | `TUI:blockrenderer.ts:109-112` | P1 | |
| PAR-127a | **Attached videos play** (`ImageRef.video`): poster with length in the chat, tap plays with sound in the viewer with native controls and fullscreen; a GIF loops; MP4, MOV, WebM and MKV all work; Share and Save give the stored file. | `Exocortex/docs/video-attachments.md`, `docs/VIDEO.md` | P1 | The TUI streams through st; the phone streams segments from its update server. |
| PAR-400 | **Inline images are always on.** Model-attached images (PAR-127) render without any daemon flag: Exocortex retired `experimental.images` (2026-10-21) and daemons send `experimental.images: true` only for older clients. | `Exocortex/docs/inline-images.md` | P1 | |
| PAR-402 | **Notifications are not the user's messages.** A user-role message the user did not type (`metadata.automation`, or for untagged history before Oct 2026 the prefixes `[notification]`, `[chrono wake:`, `[chrono hard wake`, `[external notification`, `[… Notification]`) renders on the assistant's side: folded, one tappable 44pt line with the italic eyebrow label (PAR-112's labels) and a one-line preview (envelope, routing ids `[ch:…]` `<@…>` `[reply-to:…]` and the agent-facing "Action:" tail stripped); open (Show all work, an opened fold, or a tap), the automated bubble with a muted `⚙ <label> · from <source>` line below it (the source: a subagent's title for its completion/still-working/stopped notices and messages, the `[notification] Tool/account · kind` channel of an external notification, none for wakes and task completions), like the TUI's Ctrl+O. A tapped one keeps its line above the bubble to fold it again. Tap toggles; the state is a disclosure (PAR-122). **Exception:** a notification relaying the owner's own message (the `→ Name <id> [owner] …:` trigger line, shared `ownerRelayedText`) is the owner's normal bubble with just their words and a muted "via \<source\>" label. Find in chat (PAR-331) opens the folded notification or turn its tapped hit is in. | `TUI:turncollapse.ts`, `TUI:conversation.ts` (turn-collapse branch) | P1 | |
| PAR-403 | **Folded turns.** A finished turn shows its prompt, its final reply (the text after its last tool block) and its footer; thinking, tool calls and interim text fold behind one tappable "N TOOL CALLS, M MESSAGES" row above the reply. A reply with no tools only hides its thinking, with no row. Tapping opens that turn (disclosure key `turn:<first message key>`, so it survives completion and reloads). | `TUI:turncollapse.ts` | P1 | |
| PAR-404 | **Live turn shows its newest step.** While a turn streams, only its newest step is visible (the streaming text, else the newest tool call; between rounds, the last committed step) under a "WORKING · N TOOL CALLS" row (spinner, shimmer) that opens the whole turn. Retry, compaction and connection-wait statuses replace the working row. **A message delivered into the running turn** (a queued next-turn or steering prompt, or a notification: `queueEntryId`, stamped after the run's start, `pending.metadata.startedAt`) does not start a new turn for the working row (Exocortex c0ea731e, `planHistory`): the row looks back past it for its newest command and its count, so neither vanishes or resets. A command from before the message stays under Working until a newer step starts; text from before it is a reply already in view and is not repeated. A message-end handoff starts its own run (its prompt carries the run's start) and carries nothing over; on turn end each turn folds as usual. A notification merged mid-turn takes no row or gap of its own (no extra blank row). A chat opened from the on-device cache while its turn still runs (the sidebar says streaming) shows its working row and newest committed step until the daemon's load (the cache keeps the run's start, `cachedRun`, not its live blocks). Switching back to a running chat (or any reload mid-turn) brings the turn's committed rounds into history under the key the live tail had; the tail then takes a key of its own, so the live row never vanishes behind that completed-looking message (owner report Nov 25, `e2e/switch-live.ts`). The same held after an older page renumbered the pieces of a long run (owner report Nov 26). Since then the live tail is keyed in its own `live:` namespace, which history rows (`a:<start>`, `#n`) can never produce; what it commits takes its history key. A randomized test (tool rounds, mid-turn deliveries, reloads, older pages, history updates) checks the live part is always rendered. | `TUI:conversation.ts` (`workingRow`), `TUI:turncollapse.ts` (`planHistory`) | P1 | |
| PAR-405 | **Show all work** (Settings → Appearance, and the chat ⋯ menu "Show all work" / "Fold finished work") is the TUI's Ctrl+O: every turn's work and every notification open. Turned on over folded pages (PAR-408), the chat stays folded until the work around the view is in (about 90 blocks above the first message in view, and everything below it), like Ctrl+O waiting for `load_display_blocks` (Exocortex 31a1645c). The TUI's Ctrl+I (full tool output) is the existing "Expand tool calls" setting. | `TUI:keybinds.ts`, `TUI:focus.ts` (`toggle_turn_work`) | P1 | Persisted, like the TUI's turn-work preference. Since PAR-414 this is the Work view (Ctrl+I); Ctrl+O is Chat ↔ Messages, Ctrl+Shift+I is Detail. |
| PAR-408 | **Folded pages leave out the work they hide** (Exocortex `history-folded-elision`, 31a1645c, 5be23f84, e0b33e8f). The phone declares the capability; folded opens, pushed backfills and older pages (`folded: true`) arrive with every tool call and thinking block before an entry's last tool call emptied and marked `elided {entry, block}` (a running turn keeps each entry's last call for its working row). That work is fetched with `load_display_blocks {ranges}` (one range per entry from its first elided block to its last; `truncated` replies are continued) before anything shows it: an opened fold (turn, gutter group, run) fetches what its rows render first and opens whole, its mark pulsing meanwhile; a row that shows elided blocks (a fold restored open, a page that came folded while Show all work is on, rows above the view after Show all work) fetches them as it mounts, a tool call showing only its label until then; Find in chat fetches the loaded history's work and searches it; Copy, Share, Read in full and "Open all N blocks" fetch the message's work first. After an open, the newest screen's folded work is prefetched (newest first, one block per range, `maxBytes` 32 KB), so the newest fold and Show all work at the bottom open with no round trip. Blocks the daemon no longer has, or a daemon that refuses the command, are never asked for again; a reload keeps work already fetched. | `TUI:events/elided-blocks.ts`, `P:LoadDisplayBlocksCommand`, `web/src/state/transcript/elided.ts`, `web/src/state/elided-loader.ts` | P1 | Measured on 12 real conversations: opens 25–226 KB instead of 87–244 KB, covering more history. |
| PAR-406 | **Runs of background turns.** Two or more consecutive notification-triggered turns that end without reply text (and hold no system notice or attached image) fold into one tappable row, `3 BACKGROUND TURNS · 9 TOOL CALLS`; a notification-triggered turn with a reply right after joins the run (its work row folds into the run's; its reply and footer stay). A typed prompt, the owner's relayed message, a parent conversation's prompt, a turn with a notice, or a notification nothing answered yet ends a run. Tapping opens the run into its turns; Show all work shows everything; Find in chat opens the run, then the turn. | `TUI:turncollapse.ts` (`planRuns`) | P1 | |
| PAR-407 | **Plain-chat folding (default).** Folded history reads as a plain chat: the owner's messages (relayed ones and parent prompts included) and each final reply with its footer. Tool calls, interim text and notifications leave no row; a silent background turn vanishes. A thin, faint line at the left edge of the next reply marks folded work; work nothing answered (a prompt that got only tool calls, a stop, silent background turns) leaves no trace, as in the TUI (owner, Nov 24; Find in chat still opens it); tapping it opens that spot (every notification in full, on the left) and the line then runs down what opened, starting where the tap was, so what opened reads below it in order; a tap closes it. Turning Show all work on or off closes every fold opened one by one (the TUI's Ctrl+O); tool and thinking disclosures stay. In the row look an opened turn's row moves above its first notification and stays where it was tapped. Informational notices (`✗ Daemon restarted`, `✗ Interrupted`, `⟳ … retrying`, compaction and provider notices; shared `isInformationalNotice`) fold with the turn's work, live turn included; errors and warnings stay. The live turn's working row stays directly above its newest step, also when that step is already committed (opened mid-turn, or between rounds). The running turn's own work from before a message delivered into it (a next-turn or steering prompt) is counted on the working row and opens with it (`e2e/midturn-live.ts`). A notice that came in mid-stream does not unfold the live turn. Settings › Fold markers turns the line off (Find in chat still opens folded hits). Queued notifications (and a top-level conversation's subagents' queued messages) are hidden until Show all work, which shows them as dimmed automated bubbles, `⚙ <label> · from <source> · <timing>`; a parent conversation's queued prompts always show. The earlier row look (PAR-402…406) stays behind the hidden `foldStyle: "rows"` setting. | `TUI:turncollapse.ts` (`planGutter`), `tui.foldMarks` | P1 | |
| PAR-407 | **Notifications lead their turn's work row.** A notification that started a turn has no row of its own: its label leads the turn's work row (`SUBAGENT COMPLETION · 2 TOOL CALLS`; just the label when the turn used no tools) and it shows in full while that row is open. Notifications delivered while another turn ran (no answer of their own) join the next turn's row (`SUBAGENT COMPLETION ×2 · …`, or `3 NOTIFICATIONS · …`); only one at the very end that nothing answered keeps its PAR-402 row. A folded turn with no reply drops its footer. The owner's relayed messages show their whole body, attachment lines as `📎 IMG_1181.png` / `🎤 voice message` (a bare `[message]` reads `📎 attachment`). Another conversation's prompt (`automation.kind: exo_send`: a parent's delegations and follow-ups, a stranger's `exo send`/`exo queue`) reads as a prompt in the automated bubble colour, labelled `⚙ Exo delegation · from <sender title>` (its id when not in the sidebar); only the owner's own words (typed or relayed) get the user bubble. In a top-level conversation (its summary has no `parentConversationId`), what its own subagents send it (`exo message` up, `exo send`/`exo queue` reports: an `exo_send` whose `sourceId` is a conversation whose `parentConversationId` is this one) folds like a notification (label `Exo delegation`); a subagent's conversation keeps every prompt. | `TUI:turncollapse.ts` (`isOwnSubagent`), `shared/messages.ts` (`ownerRelayedText`) | P1 | |
| PAR-412 | **Owner chat view (default).** A conversation whose summary has `ownerChat` opens in **Chat**: his messages (typed or relayed), the replies the daemon stamped `ownerReply: true`, and what was sent to him (PAR-413). Quiet work (a turn stamped `ownerReply: false`, with the unstamped turns before it that no owner message heads) leaves no row; errors and warnings stay (shared `isInformationalNotice`). A reply's footer is one dim line `Model \| time working \| finish time`. While a turn answers him the chat shows only `Working · 12s` (accent spinner, shimmer): no streamed text, tool rows or tokens/s; a quiet live turn shows nothing. A page that is all quiet pages in older history so the chat never opens blank. A new conversation is a chat from its first frame. Find in chat on a hit inside quiet work switches to Messages and opens it. | `Exocortex/docs/owner-chat.md`, `TUI:turncollapse.ts` (`planChat`), `TUI:metadata.ts` | P0 | `ui/chat/fold.ts` `planChat`, `test/owner-chat.test.ts`, `e2e/owner-chat.ts` (demo daemon) |
| PAR-413 | **Sent messages.** A system entry with `metadata.kind: "sent_message"` (the agent's `send_user_message`) renders in every view as the agent's text (markdown, its images) with a dim `↗` line: in Chat `↗ Model \| time working \| finish time` (` \| phone` when it was pushed to his phone), elsewhere `↗ 3:41pm · phone`. Live, it waits for the result of the call that sent it and then sits right after it, where history puts it (key `s:<startedAt>`, so the canonical copy never remounts it). | `TUI:conversation.ts` (sent rows), `P:MessageMetadata.sent` | P0 | `state/transcript/reducer.ts` `onSentMessage`, `ui/chat/sent.tsx` |
| PAR-414 | **Views: Chat, Messages, Work, Detail** (the TUI's Ctrl+O, Ctrl+I, Ctrl+Shift+I). The chat ⋯ menu's "View: …" opens a sheet of the four (Chat only for owner chats). Messages (`showAllMessages`, saved; Settings › Every reply) is today's folded transcript; Work (`showTurnWork`, saved; Settings › Show all work) opens every turn and notification; Detail (per conversation, like `showToolOutput`) adds tool output. Work and Detail remember whether they came from Chat or Messages. Conversations without `ownerChat` start in Messages, as before. | `TUI:keybinds.ts`, `Exocortex/docs/README.md` (Ctrl+O/I rows) | P1 | `state/view.ts` |

## 7. Streaming

| ID | Feature / behaviour | Source | Pri | Notes |
|---|---|---|---|---|
| PAR-148 | **Scoping.** Stream and history events are applied only to the open conversation. Others still update their sidebar summary through `conversation_updated`. | `TUI:events/stream-sequence.ts:6-15`, `CM:1325` | P0 | |
| PAR-149 | **Chunk coalescing.** `text_chunk` and `thinking_chunk` are coalesced; render at most once per animation frame (the old app flushed every 50ms). **Every** other event first flushes pending text, so wire order is preserved. Selection change, stop, reconnect and background also flush. | `OA:Core/StreamTextBuffer.swift`, `CM:1325-1339`, `T/Render` | P0 | |
| PAR-150 | **`block_start {blockType}`** starts a new empty text or thinking block, **even between two adjacent blocks of the same type**. Keeping these boundaries prevents re-partitioning flicker at completion. | `todo:completion-flicker`, `CM:1852-1862` [NEW], `T/CMR:472-499` | P0 | |
| PAR-151 | **`streaming_started`.** `snapshotKind: start` resets live tracking. For `catchup` and `heartbeat`, adopt the snapshot's `blocks` only if local blocks are empty or equal, or the snapshot is a compatible extension (prefix growth). Keep fuller local tool output; tokens only ever increase. Set the active `startedAt` (used for abort), `workTimerStartedAt`, `blockOffset`, and the late-join compaction and connection-wait fields. This event also accepts a pending send, replay or compact for the conversation. | `CM:1822-1844,2588-2608`, `TUI:events/streaming.ts:65-147`, `TUI:events/streaming-snapshot.ts` | P0 | |
| PAR-152 | **`streaming_sync`** replaces the live row's trailing text and thinking blocks with the canonical blocks. | `CM:1846-1850,2610-2631` | P0 | |
| PAR-153 | **`tool_call`** appends a call. **`tool_result`** appends a result and stores its output as loaded (including any `images`). | `CM:1864-1887` | P0 | |
| PAR-154 | **`tokens_update`** (tokens, generationThroughput) updates the live footer. | `CM:1889-1892` | P0 | |
| PAR-155 | **`message_complete`** finalises the turn with the canonical blocks after `blockOffset`, minus the locally committed prefix (falling back to the whole tail on mismatch). **Presentation identity is preserved from live to completed to canonical history reload:** no remount, no flash of raw markdown or math, no 23→41→23 height bounce, and text that is reading stays put. | `CM:1894-1909,2723-2825`, `todo:completion-flicker`, `todo:streaming-stability`, `T/Dev:159,204` | P0 | The user reported a completion flicker here. |
| PAR-156 | **`streaming_stopped {reason, persistedBlocks}`** finalises with `persistedBlocks` (empty turns are not committed) and completes any pending abort. Reasons: `daemon-restart` (the turn will replay), `handoff`, `unwind` (ignore while a rewind is pending), and `suspended` (a durable sleep; the row turns yellow). | `CM:1911-1927`, `TUI:events/streaming.ts:240-285` | P0 | |
| PAR-157 | **A user turn injected mid-stream** (`user_message` from a queued steer or automation): commit the visible live content as a segment, insert the user row, and continue in a fresh live row. The injected message does not touch the run's work timer. Deduplicate by `queueId` or `startedAt`, and remove the matching queue shadow. A `user_message` whose `startedAt` is within 1ms of a pending optimistic send accepts that send. | `CM:1800-1807,2473-2546`, `TUI:events/streaming.ts:355-405` | P0 | |
| PAR-158 | **`stream_retry`** truncates the live turn to its completed tool rounds, commits them, shows the retry status (PAR-144) and adds a notice. `kind: usage_limit_reset` shows `resetAt`. | `CM:1462-1479`, `TUI:events/streaming.ts:287-297` | P0 | |
| PAR-159 | **`context_compaction_status`:** `active` shows "Compacting conversation context…". `completedAt` adds the divider and marks every earlier user row `editable: false`. | `CM:1481-1489`, `TUI:events/streaming.ts:307-353` | P0 | |
| PAR-160 | **Connection and usage waits.** `connection_wait_status` (`active`, `label`, `startedAt`), the late-join fields on `streaming_started`, and summary `providerWaiting` render as a yellow wait state, not an error. Stop still works during a wait. | `Exocortex/docs/usage-limit-waits.md`, `docs/network-outages.md` | P0 | |
| PAR-161 | **Notices during a stream.** A local notice (a command result) goes into a tail after the pending turn and is flushed on stop. An error-class daemon notice (colour `error`, or text starting with `✗`) splits the pending turn instead. | `TUI:events/notices.ts:6-60`, `TUI:state.ts:480-487` | P1 | |
| PAR-162 | **Continuity identity.** The live row's rendering id survives optimistic→authoritative timestamps, injected-turn splits, completion and canonical reload. It transfers only through **unique** completed metadata, or unique exact blocks plus the turn clock; an ambiguous match never merges. | `CM:1958-1986,2854-2882` [NEW], `T/CMR:183-238` | P0 | Basis of PAR-155 and PAR-168. |
| PAR-163 | **Clocks during sleeps.** During an inline long sleep the live clock freezes. During a durable sleep (`chrono:sleep:<toolCallId>` tasks) the committed message's clock keeps running. | `TUI:durable-sleep-metadata.ts` | P2 | |
| PAR-164 | **Content-only updates** (tokens, text growth, metadata, completion) update just the affected row. They never re-diff or re-measure other rows, and never re-run scroll placement. | `todo:streaming-stability` ("diffable snapshots own only membership") | P0 | |

## 8. Scroll, viewport & keyboard

| ID | Feature / behaviour | Source | Pri | Notes |
|---|---|---|---|---|
| PAR-165 | **Bottom-anchored transcript.** The tail is a fixed position that doesn't depend on row-height estimates. Never chase estimates, and never force layout to find the bottom. | `todo:chat-switch`, `T/VP` | P0 | The old app used an inverted table; CSS can use `flex-direction: column-reverse` or an explicit anchor. |
| PAR-166 | **Initial placement.** History is hidden until it has been positioned at the tail (or the saved anchor), then revealed with no visible scroll, fade or jump. Wait for a non-zero viewport first. | `todo:scroll-position`, `ChatTranscriptView.swift:300,430-447` | P0 | |
| PAR-167 | **Tail-follow and pausing.** While at the tail, streaming and resizing keep the bottom pinned without animation. A user drag, momentum or text selection pauses following and anchors to the visible message. **Follow resumes when the user scrolls to within 12pt of the tail.** | `OA:Core/TranscriptViewport.swift:139-190` | P0 | |
| PAR-168 | **The reading anchor is conserved** through row growth, inserts above, injected turns, completion, canonical reload, keyboard show and hide, and viewport resizes. **Visible text moves 0pt.** The anchor's identity may be rebased; its offset never changes. | `todo:streaming-stability`, `todo:chat-display`, `T/Dev:104,366,500` | P0 | The old app measured 0pt across 399 display-link samples. Match that. |
| PAR-169 | **Jump to latest** appears when more than **120pt** from the tail and nothing is loading. A 44×44 down-arrow at the bottom-trailing edge above the composer (app-background fill, hairline border, label "Jump to latest message"). Tapping cancels any momentum, snaps to the tail without animation and restores follow. It wins over a simultaneous search reveal, and a used jump is never replayed on the next chat. | `todo:jump-to-latest`, `ChatTranscriptView.swift:43-53,539-565`, `T/Dev:278` | P0 | An explicit jump must override momentum; automatic scrolling still yields to the user. |
| PAR-170 | **Optional TUI behaviour:** when the streaming response grows taller than the viewport, anchor its first row instead of following the tail. Disabled while a goal is active. | `TUI:conversationscroll/response.ts:17-73` | P2 | Behind a setting; the old app followed the tail. |
| PAR-171 | Tapping the transcript background dismisses the keyboard (alongside other gestures). | `ChatTranscriptView.swift:175-177`, `ChatView.swift:69-71` | P0 | |
| PAR-172 | Dragging the transcript down dismisses the keyboard interactively, like UIKit's `.interactive` mode. | `ChatTranscriptView.swift:105-119` | P1 | |
| PAR-173 | **Keyboard show and hide keep the position:** at the tail you stay at the tail; otherwise the anchor's text doesn't move. | `T/Dev:934`, `todo:header-composer` | P0 | |
| PAR-174 | **Switching chats** never flashes the previous chat's content or an unpositioned list. | `todo:chat-switch` | P0 | |
| PAR-175 | **Keyboard ownership.** The page stays full-screen; the composer and transcript inset follow the `keyboard` event's height, duration and curve (as a CSS variable). WebKit's scroll-focused-input-into-view is neutralised, so there is no document jump. The same editor element persists across keyboard changes. | BRIDGE (keyboard), `OA:UI/DesignSystem/KeyboardLayoutGuideHost.swift:54-71` | P0 | |
| PAR-176 | **Composer clearance:** **8pt above the keyboard** when focused, and **8pt above the home-indicator safe area** at rest. No duplicate dead space at the bottom. | `todo:header-composer`, `todo:chat-chrome-redesign`, `todo:exocortex-phone-client` | P0 | This was iterated many times; measure it. |
| PAR-177 | **Fixed-height status.** Sync and connection status live in the header subtitle and never add or remove rows under the transcript. | `todo:chat-switch` | P0 | |
| PAR-178 | White scroll indicator; the transcript always bounces. | `ChatTranscriptView.swift:664-667` | P2 | |

## 9. Composer & input

| ID | Feature / behaviour | Source | Pri | Notes |
|---|---|---|---|---|
| PAR-179 | **Composer island:** a rounded **26pt** continuous-corner island, surface fill, hairline border at 45%, 4pt inner padding, at least 52pt tall, 12pt side margins. **Its geometry is the same focused or unfocused:** content, not focus, sets its height. | `ChatComposer.swift:230-243`, `todo:chat-chrome-redesign` | P0 | Don't recreate the old focus-expanding capsule; it was rejected as cramped and jumpy. |
| PAR-180 | **Controls**, bottom-aligned with 44pt targets: "+" (attachment menu), the editor, then **Send** when there is content (otherwise **Mic**), then **Stop** while streaming. | `ChatComposer.swift:207-221` | P0 | Stop stays visible while streaming. |
| PAR-181 | **Editor:** placeholder "Message" at 35% opacity, 17pt monospaced with Dynamic Type, accent caret. It grows to **6 lines**, then scrolls internally. **Return inserts a newline**; there is no send-on-return. **The caret always stays visible** while typing (for example, numbered lists past 6 lines), but never fights a manual scroll or selection handles. IME and marked text are safe, native undo works, and autocorrect and autocapitalisation are off when the text starts with "/". | `OA:ComposerTextEditor.swift`, `todo:composer-caret`, `T/Dev:794` | P0 | A `<textarea>` with careful scroll-into-view. Test 16 numbered lines. |
| PAR-182 | **Light impact haptic (intensity 0.8)** when the editor goes from unfocused to focused. | `ChatComposer.swift:175-180` | P1 | |
| PAR-183 | **Send button**: a 34×34 capsule in a 44×44 target. Normal: ↑ on accent. **Streaming: a queue icon on a warning fill**, which opens "Deliver message": **Next turn** ("Before the next tool round"; labelled "Steer now" on non-Anthropic providers) and **Message end** ("After this response finishes"). For a command: a wider "Run" capsule. Disabled: dimmed. Submitting: spinner. Accessibility labels: "Send message", "Choose when to queue message", "Run command". | `ChatComposer.swift:304-347`, `AdaptiveChatComposerViews.swift:26-37`, `TUI:queue.ts:54-56` | P0 | Recheck that the turn is still streaming and the text non-empty when the menu choice is confirmed. |
| PAR-184 | **Send is enabled when:** there is content, no submission or import is in flight, no recording or transcription is running, and the daemon is ready. A command also needs zero attachments. While streaming, queueing must be allowed; otherwise sending must be. | `ChatComposer.swift:85-92`, `CM:242-268` | P0 | |
| PAR-185 | **Optimistic submit.** The input clears at once and an optimistic user row (id `<conv>-local-<ms>`) plus an empty live row appear; then `send_message {convId, text, startedAt, images?}` goes out. It is accepted by `user_message` or `streaming_started`. **On failure, the text and attachments go back into the originating draft** (with "\n" first if the draft has changed since), and the error is shown. | `CM:684-765,2206-2241`, `ChatComposer.swift:367-396`, `OA:Core/ChatDraftStore.swift:112-117` | P0 | |
| PAR-186 | **Error label** above the island (warning-triangle icon, error colour), animated in. Priority: local error, then draft error, then recorder error, then command error. Never covered by the picker. | `ChatComposer.swift:94-106`, `todo:promptline-command` | P0 | |
| PAR-187 | **Stop button:** `stop.fill` in the error colour, circular island style, spinner while stopping. Disabled unless a turn is streaming and not already stopping. See PAR-264. | `ChatComposer.swift:277-302` | P0 | |
| PAR-188 | **Protected per-conversation drafts:** text, attachments and config, keyed by convId or `draft:<folderId\|root>`. Saved through `storage.*` with a 500ms debounce, flushed on background and pagehide. **A load failure never overwrites the file** ("Saved drafts could not be read… Retry when this iPhone is unlocked."); Settings offers Retry. Text typed before the load finished is merged after the saved text. Size limit 32 MB. | `OA:Core/ChatDraftStore.swift:120-215`, `T/CMR` (drafts) | P0 | |
| PAR-189 | **Async completions target their origin draft.** Imports, transcription results and failed-send restores write to the draft they started from, even if the user has since navigated elsewhere. | `README` item 17, `T/CMR:397-422` | P0 | |
| PAR-190 | **Discard unsent draft** (header menu): "Discard this chat’s unsent text and attachments?" → "Discard draft". Disabled while submitting, while importing, or when the draft is empty. | `ChatConsoleControls.swift:70-83` | P1 | |
| PAR-191 | **Message budget:** text plus attachments may not exceed **12 MB** ("Message exceeds the 12 MB attachment budget. Remove an item before sending."). | `ChatComposer.swift:369-372` | P0 | |
| PAR-192 | **Draft chat (new conversation).** Nothing is created until the first send. Then send `new_conversation {convId: "<ms>-<6hex>", title: "pending", folderId, initialMessage: {text, startedAt, images?}, plus only the explicit overrides}`. One draft per target folder. Queue and stop are disabled in a draft. If a stale send arrives after the draft was replaced or a chat was selected, the text is restored. Focus moves to the new chat only if the user hasn't navigated away. | `OA:UI/Chat/DraftChatView.swift`, `CM:767-849,2115-2204` | P0 | |
| PAR-193 | **Vision check:** images on a model without vision show "Image inputs are not supported by p/m. Remove the attachment or switch to a vision-capable model." | `TUI:main.ts:793-798` | P1 | |
| PAR-194 | **Not signed in to the provider:** hold the message and prompt to sign in (PAR-293). Send it after login. | `TUI:main.ts:780-791` | P2 | |
| PAR-195 | **OpenAI prewarm:** `prewarm_conversation {convId, draft?}` while composing, at most once per 30s for each conversation, model, effort and fast combination. | `TUI:prewarm.ts` | P2 | |
| PAR-196 | **The editor is one stable instance** across keyboard changes, page swipes, theme and Dynamic Type changes and draft loads. Text, selection, undo history and focus all survive. | `todo:header-composer`, `todo:composer-caret` | P0 | |
| PAR-197 | **Sending waits for readiness.** While not ready, Send is disabled and the subtitle says "Connecting…"; nothing is silently dropped. | `README` item 14 | P0 | |
| PAR-401 | **No next-message suggestion.** The predicted-next-message chip above the composer was removed (2026-10-21), together with Exocortex's `next_message_suggestion` event and `experimental.nextMessageSuggestions` flag. | Exocortex `a6bfc12c` | P2 | The user didn't want it. Do not reintroduce it. |

## 10. Commands, macros & prompt syntax

| ID | Feature / behaviour | Source | Pri | Notes |
|---|---|---|---|---|
| PAR-198 | **Command and macro picker.** Shown when the editor is focused, the page is visible, the recorder is idle, there is no IME composition, the selection is collapsed, and the user hasn't dismissed it for the current text. **Commands appear only at the leading position; macros appear anywhere** after whitespace. Commands and Macros tabs show counts. Height is min(space below the header − 12, **240**, the desired height), and the panel is **hidden if under 88pt**. It sits 6pt above the island at full width. Rows are at least 44pt (name in accent, description). A 44pt ✕ dismisses without closing the keyboard. Taps outside it pass through. | `OA:PromptSuggestionsView.swift`, `ChatComposer.swift:43,112-120` [NEW], `T/Dev:1352` | P0 | The old app fixed taps falling through to the transcript and a flickering list. |
| PAR-199 | **Choosing a suggestion inserts only.** It replaces the token at the caret (UTF-16 and emoji safe), adds a trailing space, keeps undo and focus, and **never runs or sends**. The panel closes when there are no further suggestions. An exact match stays selectable. | `ChatComposer.swift:349-360`, `ComposerTextEditor.swift:13-33`, `OA:Core/PromptSyntax.swift:99-139` | P0 | |
| PAR-200 | **Nested argument completion.** Dynamic lists: `/model <provider> <model>`, `/default-model current\|reset\|<p> <m> <effort> <off\|fast\|ultrafast>` (only the branch being typed), `/effort <the model's efforts>`, `/fast on\|off`, `/ultrafast on\|off`, `/theme <name>`, `/goal pause\|resume\|complete\|clear`, `/trim <mode>`, `/instructions clear`, `/chrono list\|cancel <id>`, `/queue <target>`, and `/tool install\|uninstall <tool>` (from installed tools). | `PCD:33-79`, `TUI:commands/*.ts getArgs` | P0 | |
| PAR-201 | **Fuzzy slash search.** Case-insensitive substring match through nested arguments, so "/model opus" finds "/model anthropic claude-opus-5-5". Rank shallower first, then by match quality. On submit, a single-line "/…" prompt resolves to its first suggestion ("/mod opus" becomes the full command). Inputs that match nothing, and `/queue` targets, are left as typed. | `TUI:slashsearch.ts` | P1 | |
| PAR-202 | **Hint footer:** "\<usage\>\n\<description\> · Tap Run to execute."; "Unknown command. Use /help, or start with // to send a literal slash." (warning colour); "Remove attachments to run a command." Hidden while suggestions are listed or an error is shown. | `ChatComposer.swift:72-83` | P0 | |
| PAR-203 | **`//` escape:** a leading `//` sends one literal slash and skips macro expansion. | `PromptSyntax.swift:51-57` | P0 | |
| PAR-204 | **Unknown commands are never sent to the model.** Error: "\<name\> isn't supported on phone yet. Use /help…". A token containing a second `/` or a `.` is a path, so it is sent as a prompt. | `PromptSyntax.swift:80-88`, `PCD:252-253` | P0 | |
| PAR-205 | **Commands can't carry attachments** ("Slash commands cannot carry attachments…"). | `PCD:10-12` | P0 | |
| PAR-206 | **Command results** appear as a local, selectable, copyable system notice in the transcript (or in the live turn's tail, PAR-161). Long results (`/help`, `/system`, `/model` listings) open the full reader. Command errors go to the composer error label. | `OA:ContentView.swift:78-85`, `TUI:pushSystemMessage` | P0 | |
| PAR-207 | **Macro expansion happens on the client.** Regex `(?<=^\|\s)(\/[\w-]+(?:[ \t]+[\w-]+)*)`; the longest nested prefix wins; matches anywhere and repeatedly, in a single right-to-left pass with no recursion; trailing words are kept. Applied to sends, queued sends, `/queue`, `/chrono` messages and voice-inserted text. URLs and paths are untouched. | `PromptSyntax.swift:26-41`, `TUI:macros.ts:325-349`, `T/PR:48-59` | P0 | |
| PAR-208 | **Macro catalog** is generated from `tui/src/macros.ts` by the protocol sync (the old app bundled `MacroCatalog.json`). Daemon paths are substituted from `tools_available.macroEnvironment` (repoRoot, storageDir, externalToolsDir, installedToolDirs). Without it, use placeholders such as `<daemon-repo>` plus the resolve-on-daemon prefix. Covers /consider, /commit [exocortex], /noop, /todo [wait], /plan [other], /fix, /go, /questions, /thoughts, /long, /subagents, /html, /autoresearch [stop], /publish [closed], /diagnose, /improve [plan], /quality, /exocortex …, /worktree …, /tool …, and /update. | `TUI:macros.ts:56-60,160-254,295-338` | P0 | Hot updates let the catalog track the TUI. |
| PAR-209 | **Inline modifiers anywhere in a message:** `/model p m`, `/effort X`, `/fast [on\|off]`, `/ultrafast [on\|off]`, `/queue [target]`. They are validated in order against simulated state; one invalid modifier rejects the whole message and keeps the text. Valid ones are removed from the text and sent as `set_model`, then `set_effort`, then `set_fast_mode`. A message with only modifiers changes settings without sending. | `TUI:inlineeffort.ts`, `TUI:main.ts:846-865,1118-1123` | P1 | |
| PAR-210 | Valid commands, macros and arguments are highlighted in the command colour inside the editor. | `TUI:prompthighlight.ts` | P2 | Needs an overlay behind the textarea. |
| PAR-211 | **Guard messages:** "Stop generation before using X.", "X needs an existing conversation.", "Usage: X", and the syncing error. | `PCD:81-96` | P0 | |
| PAR-212 | `/help` lists phone commands and macros with descriptions and usage notes. | `PCD:99-104`, `TUI:commands/help.ts` | P0 | |
| PAR-213 | `/new` starts a fresh draft (in the current folder) and keeps the Chat page. | `PCD:105-108` | P0 | |
| PAR-214 | **`/model`.** No arguments: current model plus provider lists. `/model <provider>`: that provider's models and efforts. `/model <p> <m>`: refused while streaming; the model must be in the catalog unless `allowsCustomModels`; effort and speed are normalised. Sends `set_model` for an existing chat, or edits the draft override. Notice: "Model set to p/m (effort X) (fast off)". Warns "chat-only: tools unavailable" and "context too large → /trim" when applicable. | `PCD:128-149`, `TUI:commands/model.ts`, `TUI:commands/shared.ts:82-92` | P0 | |
| PAR-215 | **`/default-model`:** show; `reset` (aliases clear, product, default); `current`; or `<p> <m> [effort] [fast\|ultrafast\|off\|na]`. Validated against the catalog. See PAR-278. | `PCD:150-187` [NEW], `TUI:commands/default-model.ts` | P0 | |
| PAR-216 | **`/effort <level>`** must be supported by the model. With no argument or an invalid level, show the current, default and available levels with descriptions. Sends `set_effort`, or edits the draft. | `PCD:188-201`, `TUI:commands/effort.ts` | P0 | |
| PAR-217 | **`/fast [on\|off]` and `/ultrafast [on\|off]`.** No argument toggles. Refused when unsupported ("Ultrafast is not advertised for this model/account."). Sends `set_fast_mode {enabled: bool\|"ultrafast"}`. | `PCD:202-211`, `TUI:commands/speed.ts` | P0 | |
| PAR-218 | **`/rename [title]`.** With a title: `rename_conversation`, keeping any mark prefix, optimistic. Without: `generate_title`. | `PCD:212-214`, `TUI:commands/rename.ts` | P1 | |
| PAR-219 | **`/replay`** (see PAR-270). | `PCD:215-218`, `TUI:commands/replay.ts` | P1 | |
| PAR-220 | **`/compact`** (see PAR-271). | `TUI:commands/compact.ts` | P1 | |
| PAR-221 | **`/trim messages\|thinking\|toolresults <n>`** (see PAR-272). | `PCD:219-225`, `TUI:commands/trim.ts` | P2 | |
| PAR-222 | **`/goal`** (see PAR-297/298): show, `<objective>`, `max-time <d h m s> <objective>`, pause, resume, complete, clear. Removed flags give errors (`--max-turns`: "--max-turns was removed. Use /goal max-time …"). With no conversation open, `/goal <objective>` creates one via `new_conversation {goalObjective, goalMaxTimeMs}`. | `PCD:236-247`, `TUI:commands/goal.ts`, `TUI:main.ts:976-1001` | P1 | |
| PAR-223 | **`/chrono`** (see PAR-303). | `TUI:commands/chrono.ts`, `TUI:chronoschedule.ts` | P1 | |
| PAR-224 | **`/btw <query>` and `/btw close`** (see PAR-305). | `TUI:btw/command.ts` | P1 | |
| PAR-225 | **`/instructions [text\|clear]`.** No argument shows them. Sends `set_system_instructions`. With no conversation open, create one first and apply the instructions after `conversation_created`. | `PCD:226-231`, `TUI:main.ts:922-939` | P1 | |
| PAR-226 | **`/system`** sends `get_system_prompt {convId}` and shows the reply in the full reader. | `PCD:232-235` | P1 | |
| PAR-227 | **`/queue [target]`** (see PAR-262). Bare `/queue` as its own message shows usage. | `TUI:commands/queue.ts`, `TUI:queuetargets.ts` | P1 | |
| PAR-228 | **`/usage`** shows a summary notice ("5-hour: N% remaining · resets …"). **`/usage reset`** is PAR-292. | `PCD:116-127`, `TUI:commands/usage.ts` | P1 | |
| PAR-229 | **`/accounts`** opens the Accounts screen (PAR-288). **`/account`**, **`/login`** and **`/logout`** are PAR-293. | `TUI:commands/accounts.ts,account.ts,login.ts,logout.ts` | P1 | `/accounts` is P1; the rest are P2. |
| PAR-230 | **`/tokens [days\|models\|providers\|sources\|cost]`** (see PAR-295). | `TUI:commands/tokens.ts` | P2 | |
| PAR-231 | **Small commands.** `/time [n]` shows the time of the nth-from-last message. `/convo` copies conversation info (title, id, provider, model, effort, fast, messages, created, updated, flags). `/diagnostics [on\|off]` toggles token counts in footers. `/hide [on\|off]` toggles email censoring. | `TUI:commands/time.ts,convo.ts,diagnostics.ts,hide.ts` | P2 | |
| PAR-232 | **`/theme [whale\|cerberus\|tonikawa]`** shows or sets the phone theme. | `PCD:109-115` | P0 | |
| PAR-233 | **`/stop`** stops generation. **`/ping`** reports the daemon round-trip time. | `PCD:248-251` | P1 | |
| PAR-234 | **`/proxy [<provider> <alias>\|<provider> off]`** sends `provider_proxy` and shows the status text. | `TUI:commands/proxy.ts` | P2 | |
| PAR-235 | **Remote path completion** for `~`, `~/`, `./`, `../` and `/x` tokens: `list_path_directory {directory, prefix}` → `path_directory_entries`. Directories first; dotfiles only when the prefix starts with ".". Cache entries are fresh for 15s, stale up to 5min, and requests expire after 8s. | `TUI:remote-path-completion.ts`, `TUI:autocomplete.ts:247-375` | P2 | |
| PAR-236 | **Mid-prompt shorthand:** after `/model`, `/effort`, `/fast` or `/ultrafast`, the longest run of words that resolves to a full argument is expanded. | `TUI:slashsearch.ts:360-378` | P2 | |

## 11. Attachments, voice & media

| ID | Feature / behaviour | Source | Pri | Notes |
|---|---|---|---|---|
| PAR-237 | **"+" menu** ("Add attachment or voice"): Photo library (`media.pickPhotos`, up to 6), Take photo (`media.takePhoto`, only when a camera exists), Browse files (`media.pickDocuments`), Record voice. | `ChatComposer.swift:246-267`, `AdaptiveChatComposerViews.swift:5-24` | P0 | Native menus, so they never overflow above a tall draft or the keyboard. |
| PAR-238 | **At most 6 attachments per message** ("You can attach up to 6 items to one message."). Photos are named "Photo N"; camera shots are "Camera photo.jpg". | `ChatComposer.swift:402-492` | P0 | |
| PAR-239 | **Images are normalised natively:** HEIC/HEIF/RAW become JPEG (or PNG when there is alpha), the long edge is at most 2048px, the size at most about 3.5 MB, and EXIF orientation is applied. Sent as `images: [{mediaType, base64, sizeBytes}]` on `send_message`, `queue_message` and `initialMessage`. | BRIDGE `media.*`, `ChatComposerAttachmentLoader.swift:48-115`, `TUI:heic.ts` | P0 | The old app passed through PNG, JPEG, GIF and WebP up to 4 MB. |
| PAR-240 | **Documents:** source up to 20–24 MB ("Choose a file smaller than 24 MB."). PDFs have their text extracted with `[Page N]` markers; text files are decoded as UTF-8, then UTF-16, then Latin-1. **At most 120,000 characters**, flagged as truncated beyond that. Sent as an `<exocortex_file …>[Attached file: name]\n<text>[\n[Content truncated by the phone client.]]</exocortex_file>` envelope in the message text. Errors: "This file type cannot be attached yet…", "This PDF has no extractable text. Attach page screenshots instead.", "The selected file could not be read as text." | `ChatComposerAttachmentLoader.swift:6-188`, `ChatComposerModels.swift:71-96` | P0 | Pass `maxTextChars: 120000`. The daemon does not support original binary documents. |
| PAR-241 | **Attachment tray:** horizontal chips, each 43pt tall with a 33pt thumbnail or icon, the name (max width 118, one line), the size, and an 18pt ✕ ("Remove \<name\>"). A "Preparing…" chip with a spinner shows while importing. The tray is hidden while recording. | `AdaptiveChatComposerViews.swift:39-136` | P0 | |
| PAR-242 | **Paste an image** from the clipboard (`media.clipboardImage`), from the editor's paste action or a "Paste image" item in the "+" menu. | BRIDGE, `TUI:clipboard.ts` | P1 | The old app lacked this. |
| PAR-243 | **Start recording.** Tapping the mic (or "Record voice") dismisses the keyboard and requests permission ("Microphone access is required for voice transcription."). A **recording strip** replaces the editor row with fixed geometry (48pt): cancel ✕, a red dot with an `m:ss` timer, the waveform, pause/resume, and an accent ✓ finish ("Finish recording and transcribe"). | `VoiceRecordingStrip.swift:10-58`, `ChatComposerVoiceRecorder.swift:78-85`, `todo:exocortex-phone-client` (focused recording UI) | P0 | All controls use the circular island style with 44pt targets. |
| PAR-244 | **Waveform and states.** The waveform is driven by measured mic levels (`audio.level`, about 20Hz): 2pt bars with 3pt gaps, height 2 + level×28, accent at 85% (20% when silent), with smooth attack and release, so it stays flat in silence. Paused state: "Paused" with resume and "Transcribe saved recording". While waiting for permission or transcribing: a spinner with "Microphone…" or "Transcribing…", and cancel becomes "Cancel transcription". Phase changes cross-fade over 0.2s (none with Reduce Motion). | `VoiceRecordingStrip.swift:69-88`, `OA:Core/VoiceLevelMeter.swift` | P0 | |
| PAR-245 | **The screen stays awake only while recording.** The previous idle-timer state is restored on finish, cancel, failure, interruption or backgrounding. | `OA:Core/RecordingAwakeState.swift`, BRIDGE `audio.start` | P0 | |
| PAR-246 | **5-minute limit:** recording auto-stops and keeps the file with "Five-minute recording limit reached. Your recording is saved for transcription." | `ChatComposerVoiceRecorder.swift:261-265` | P0 | |
| PAR-247 | **Transcription:** `transcribe_audio {audioBase64, mimeType}` → `transcription_result {text}`, with a **90s** timeout ("Voice transcription took too long. Try again."). The trimmed text is inserted (with a space if needed) and focus returns to the editor. | `CM:994-1025`, `ChatComposer.swift:510-530` | P0 | The old app sent 16kHz WAV and the bridge records m4a. Confirm the daemon accepts `audio/mp4`; otherwise convert natively. |
| PAR-248 | **Failed recordings are preserved.** The recording is deleted **only after a non-empty transcript**. It is kept when the file is too short ("The recording was too short to transcribe."), when no speech is detected ("No speech was detected in the recording."), on a transcription error, on interruption ("Recording saved after interruption. Retry transcription or discard it."), on backgrounding, page exit and teardown. | `ChatComposerVoiceRecorder.swift:141-215,290-301`, BRIDGE `audio.*` | P0 | |
| PAR-248a | **Action Button voice message:** a press records with the app closed or the phone locked, the next press stops and sends to Paramount with no further taps, under the limit and keep-until-transcript rules above. | `docs/ACTION_VOICE.md` | P1 | Phone-only; no TUI equivalent. |
| PAR-249 | **A saved recording survives relaunch** (`audio.list`). Opening its chat shows "A saved voice recording is available to retry." with **Retry voice** and **Discard recording**. A new recording is blocked until it is resolved ("Retry or discard the saved recording before recording another."). | `ChatComposerVoiceRecorder.swift:36-74` | P0 | One saved recording per conversation context. |
| PAR-250 | **Stale transcriptions are discarded.** Each attempt has an id, so a late result never updates a different composer, a cancelled attempt, or a newer recording. | `ChatComposerVoiceRecorder.swift` | P0 | |
| PAR-251 | **Pending voice send:** submitting while a transcription is running posts a "… Transcribing…" placeholder, then sends the real text when it arrives (queued if a turn is streaming). | `TUI:voiceinput.ts:725-746`, `TUI:pendingvoice.ts` | P2 | |
| PAR-252 | **Image viewer:** full screen, pinch-zoom from 1× to 6×, swipe through the message's images ("2/5"), "Decoding image…" while loading, and "Image unavailable / The image bytes are missing or could not be decoded." with Retry. Save or share via `media.save` / `share.present`. | `OA:TranscriptImageView.swift:23-86`, `docs/inline-images.md` | P1 | |
| PAR-253 | **`get_image` previews:** `get_image {reqId, imageId, convId?, format: "png", width, height}` → `image_data`. Retries back off from 250ms to 4s, with at most 3 requests in flight, into a bounded cache. Shows "loading image…" or "image unavailable". | `TUI:inlineimages.ts:237-252,563-714` | P1 | |
| PAR-254 | Saving an image to Photos from the viewer (`media.save`). | BRIDGE | P2 | |
| PAR-255 | When image bytes are absent and there is no `imageId`, show an "N image attachment(s)" block. Such a message can't be rewound (PAR-266). | `ChatBlockView.swift:25-31`, `OA:Core/ConversationState.swift:45-54` | P1 | |

## 12. Queue, stop, rewind/edit, replay, compaction

| ID | Feature / behaviour | Source | Pri | Notes |
|---|---|---|---|---|
| PAR-256 | **Queueing while streaming** goes through the send-button menu (PAR-183). Sends `queue_message {queueId: uuid, convId, text, timing: "next-turn"\|"message-end", images?}` and adds an optimistic shadow with a spinner. The entry settles on a correlated `ack`, or when `queue_updated` contains its id or lists it in `settledQueueIds`. On failure the shadow is removed and the text restored. 20s timeout. | `CM:851-915`, `TUI:queue.ts:256-294` | P0 | |
| PAR-257 | **The stream ends while the queue menu is open:** send the message directly instead (TUI), rather than failing with "The response finished before this message could be queued." | `TUI:queue.ts:256-294`, `todo:chat-chrome-redesign` | P0 | |
| PAR-258 | **`queue_updated` is authoritative**, plus any optimistic entries that haven't settled. Parse `id`, `convId`, `timing`, `images` count, `createdAt`, `automation`, `source`, `waitTarget` and `command`. | `CM:1667-1686`, `OA:Core/ChatModels.swift:272-288` | P0 | |
| PAR-259 | **Removing a queued message:** long-press it → "Remove from queue" → `unqueue_message {queueId}`. **The entry stays visible until acknowledged**; a rejection keeps it and shows the error. | `CM:917-935`, `T/CMR` | P0 | |
| PAR-260 | **Queue editor** (from the queued row or the inspector): edit text and timing (`update_queued_message {queueId, text, timing, images?}`), and move earlier or later (`move_queued_message`). Unavailable for optimistic entries. | `OA:QueueEditorSheet.swift`, `ChatConsoleControls.swift:199-231` | P1 | The old app couldn't edit entries with images. Send `images` to fix that. |
| PAR-261 | **Pull a queued item back into the composer:** unqueue it and restore its text and images, like the TUI's Ctrl+W on a queued item. | `TUI:main.ts:1527-1533` | P1 | |
| PAR-262 | **`/queue [target]`** puts the message on the daemon's idle queue (`source: "global-idle"`, timing message-end). Targets: none means `{type: "global"}`; a conversation title or id means `{type: "conversation", convId, label}`; `📁 <folder>` means `{type: "folder"}`; a duration such as `30s`, `2h 30m` or `9d` means `{type: "delay", delayMs, label}`. A duration wins over a lookalike title. From a draft, use `target: "new-conversation"` with the captured provider, model, effort, fast and folderId. `/queue` also wraps `/replay` and `/compact` as `command: {name}`. "Nothing to queue." when empty. | `TUI:main.ts:1063-1117`, `TUI:queuetargets.ts`, `TUI:queue.ts:141-166` | P1 | The old app had only a "Queue draft after global idle" button. |
| PAR-263 | **`queue_notice {level, message}`** sets the command error and adds a notice row (warning or error colour). | `CM:1456-1460`, `T/CMR` | P0 | |
| PAR-264 | **Stop:** `abort {convId, expectedStartedAt}`, so a queued follow-up turn is never killed. Completes on a correlated `ack`, `message_complete` or `streaming_stopped`; 12s timeout; a second press says "Exocortex is already stopping this response." Works during connection and usage waits and does not require readiness. | `CM:956-992`, `TUI:main.ts:1658-1669` | P0 | |
| PAR-265 | **Move running tool to background:** `background_tool {convId}`, offered while a tool is running in the live turn. | `TUI:main.ts:1671-1672` | P2 | |
| PAR-266 | **Rewind eligibility.** Allowed only for a user row that has an `unwindFingerprint`, whose `contextCheckpoint.editable` is not false (compaction locks rows), whose image count matches, and whose image bytes are all present. The conversation must not be streaming or hydrating. | `OA:Core/ChatModels.swift:120-127`, `T/CMR` | P0 | |
| PAR-267 | **Rewind flow.** "Edit sent message" sheet, with the explainer "Rewind removes this message and everything after it from canonical history. Your edited message returns to this chat’s draft; it is not sent automatically." and "N image(s) will be restored." It is pre-filled with the **original text before macro expansion**. Steps: decode the images (abort if any is missing: "Original image bytes are unavailable; rewind was not performed."), write the text and images to the draft, flush storage (abort on error), then send `unwind_conversation {operationId, convId, userMessageIndex = historyStartUserIndex + canonical user rows before it, targetFingerprint, expectedStartedAt}`. The sheet can't be cancelled or swiped away while busy ("Waiting for daemon acknowledgement…"). While the rewind is pending, ignore stream and history events for that conversation, and a submit says "Finishing conversation rewind; submit again in a moment." | `OA:MessageRewindSheet.swift`, `CM:939-954`, `TUI:editmessage.ts:271-398` | P0 | |
| PAR-268 | **Edit list** (TUI Ctrl+W): an "Edit…" picker covering system instructions (re-entered as `/instructions <text>`), editable sent messages, a pending voice item, and queued items. The newest queued item is the default. | `TUI:editmessage.ts:29-261` | P1 | |
| PAR-269 | After a rewind, restore the context token count from the message's checkpoint. | `TUI:editmessage.ts:311-351` | P1 | |
| PAR-270 | **`/replay`:** `replay_conversation {convId, startedAt}`, accepted by a `streaming_started` with the same `startedAt`. Guards: "No active conversation to replay.", "Cannot replay the conversation while it is streaming.", "No conversation history to replay." | `TUI:replay.ts`, `PCD:215-218` | P1 | |
| PAR-271 | **`/compact`:** `compact_conversation {convId, startedAt}`. Status per PAR-159. Same guards as `/replay`. | `TUI:compact.ts` | P1 | |
| PAR-272 | **`/trim`** with a positive count sends `trim_conversation {mode, count}`; refused while streaming. With no arguments it shows help with current and max context. For Anthropic it notes that `/compact` is the way to shrink the session. | `TUI:commands/trim.ts`, `TUI:commands/shared.ts:136-154` | P2 | |
| PAR-273 | When the turn is sleeping inside a long Chrono call, "next turn" queueing is picked and confirmed automatically. | `TUI:main.ts:1131-1136` | P2 | |
| PAR-274 | **Branching:** clone, then rewind the clone (`clone_conversation` from the menu, PAR-068). | `app-modernization-todo` | P2 | |
| PAR-415 | **Sending in Chat.** A message sent while a turn runs steers into it at its next boundary (`next-turn`, the TUI's `CHAT_SEND_TIMING`; no timing picker, no queue row): his bubble shows at once as delivered, above the Working row, and a quiet turn it joins becomes his reply. Voice sends follow the same rule. A send that fails shows `✗ not delivered: <reason> · back in the composer` under it and puts the text back if the composer is empty. Messages, Work and Detail keep the queue rows and picker. | `Exocortex/docs/owner-chat.md` (sending), `TUI:queue.ts` | P0 | `state/app.ts` `CHAT_SEND_TIMING`, `FailedSend` |

## 13. Model, effort, speed & defaults

| ID | Feature / behaviour | Source | Pri | Notes |
|---|---|---|---|---|
| PAR-275 | **Catalog** from `tools_available.providers`: models (`label`, `supportedEfforts`, `defaultEffort`, `supportsFastMode` (default true), `supportsUltrafastMode`, `maxContext`, `supportsDaybreak`), plus provider-level `allowsCustomModels` and `supportsFastMode`. | `OA:Core/PromptProvider.swift`, `TUI:events/provider.ts` | P0 | |
| PAR-276 | **Console inspector** (tap the chat title). Generation section: Provider, Model, Effort and Speed (Standard, Fast, Ultrafast; Ultrafast only when supported) pickers. Changing the provider picks its first model. An unsupported effort becomes the model default (else its first effort). Speed resets to Standard when the new choice is unsupported. "Apply configuration" sends `set_model`, `set_effort` and `set_fast_mode`; it is disabled while streaming, busy, not ready, or with an empty field. | `ChatConsoleControls.swift:149-371` | P0 | Unknown or custom values stay visible. |
| PAR-277 | **Sparse draft settings.** A blank draft sends **no** provider, model, effort or fast mode, so the daemon defaults apply. Per-draft explicit overrides are persisted sparsely (`schemaVersion: 2`). "Use daemon defaults for this draft" clears them. Legacy forced Astra/High/Standard configs migrate to inherit. | `OA:Core/ChatDraftStore.swift:4-83` [NEW], `T/PR:24-47` | P0 | |
| PAR-278 | **Daemon-owned defaults.** The snapshot comes from `tools_available.conversationDefaults` or `conversation_defaults`; it is connection-scoped and display-only. Show it as "User default" or "App default", with provider, model, effort and speed. `set_conversation_defaults {defaults}` and `reset_conversation_defaults` are confirmed **only** by a `conversation_defaults` carrying the same reqId; a broadcast or generic ack never confirms. On success, matching draft overrides are cleared only if the draft is unchanged since the request. These mutations are never queued while disconnected. Inspector controls: "Use as daemon default" and "Reset daemon default to app default". Before data arrives: "Waiting for defaults from the connected daemon." | `CM:1361-1389,2954-2966` [NEW], `T/CMR:55-181`, `todo:daemon-defaults` | P0 | |
| PAR-279 | **Model label** in the header: the catalog label, else the raw id. "Working · \<model\>" while streaming. | `ChatConsoleControls.swift:94-106` | P0 | |
| PAR-280 | Model, effort and speed command semantics and notices are PAR-214 to PAR-217. A draft change is local only; nothing goes on the wire until the first send. | `PCD:142-147` | P0 | |
| PAR-281 | **Context display:** "Context 123,456 / Max 200,000" (en-US grouping, "?" when unknown) in the inspector Activity section. Updated by `context_update` and by the `contextTokens` field of loaded and updated history. Resets to unknown on a model change. | `TUI:statusblocks/context.ts`, `ChatConsoleControls.swift:156-184` | P1 | |
| PAR-282 | **Delegation and legacy toggles** ("Delegation", "Allow legacy models"), sent on `new_conversation` and `set_model`. | `ChatConsoleControls.swift:272-298` | P2 | |
| PAR-283 | **Daybreak alias** `gpt-6-sol-daybreak`: offered only when the model advertises `supportsDaybreak`; retired or unavailable ids get fixed messages. | `shared/src/daybreak.ts` | P2 | |
| PAR-284 | **`conversation_created`** (matched by reqId and convId) applies its provider, model, effort, fastMode and goal to the open chat and to the optimistic sidebar row. | `CM:1604-1609,2115-2204` | P0 | |

## 14. Accounts, usage & limits

| ID | Feature / behaviour | Source | Pri | Notes |
|---|---|---|---|---|
| PAR-285 | **Usage limits** (Settings section) from `usage_update`, per provider (OpenAI, Anthropic, DeepSeek, …): "5-hour" and "Weekly" rows showing "N% remaining" (100 − utilization) with a 3pt bar. Colour: **accent above 20%, warning at 20% or less, error at 0**. Reset line: "Resets \<date, time\>", "Reset time passed · awaiting provider update", or "Reset time unavailable". Badges: "LAST KNOWN" when older than 300s, "OFFLINE · LAST KNOWN" when disconnected. Refreshes every 60s. Also "Available resets N" and "Next credit expires …". Empty states: "Waiting for provider usage…" or "Connect to load usage". | `OA:UsageLimitsSection.swift`, `OA:Core/ProviderUsage.swift` | P0 | The TUI uses no colour thresholds; keep the old app's. |
| PAR-286 | **Combined Claude capacity** (`capacity` = 100 per usable account): show "NN/200%" with bars scaled to capacity, and the two soonest account resets ("1h20m · 3h05m"). Accounts with no 5-hour limit (`fiveHourCapacity`, `noFiveHourLimit`): the 5-hour row counts only the accounts that have it ("99/100% remaining", their resets, "1 of 2 accounts") with the others' share of the bar crossed out; with none left it reads "Not applicable"; the Accounts cell reads "n/a". | `TUI:statusblocks/usage.ts`, `TUI:accountsscreen.ts`, `Exocortex/docs/claude-accounts.md` | P1 | |
| PAR-287 | **Compact usage chip** (5h and weekly mini bars) in the sidebar header or the chat inspector. When several accounts exist (`accounts.enabled`), tapping it opens Accounts. | `TUI:statusline.ts`, `TUI:mouse.ts:52-62` (usage click) | P1 | |
| PAR-288 | **Accounts screen.** Opens immediately with the last snapshot, or "Loading accounts…". Sends `accounts {watch: true, convId}` on open and `{watch: false}` on close, page leave or background. Re-watch after reconnect. If `enabled` is false, close it with a hint on how to add an account. | `TUI:accountsscreen.ts:44-120`, `Exocortex/docs/daemon-ipc.md` | P1 | |
| PAR-289 | **Claude account rows:** a state dot and text. ready = green. limited = yellow plus "limited 2h". blocked = red, "blocked: \<detail\> · retry in \<duration\>". signed_out = red. not_subscription = yellow, "not a subscription (\<detail\>)". unchecked = muted, "checking…". Each row has its own 5-hour and Weekly cells (percent plus reset duration). The account the current conversation uses is drawn **bold accent**; the account that will take new work is tagged "new work". Rows of remote conversations can't be opened here. | `TUI:accountsscreen.ts:188-227,358-397` | P1 | |
| PAR-290 | **Accounts notes**, shown only when useful: "X is near its weekly/5-hour limit → new work goes to Y", "every account is near a limit → …", "no account can take new work" (warning), "sign in \<id\>: \<loginCommand\>", and /proxy remote state ("/proxy alias connecting…", "down: reason"). | `TUI:accountsscreen.ts:180-277` | P1 | |
| PAR-291 | **OpenAI rows:** a green dot on the current login. The name is the email (censored when PAR-294 is on), else displayName, else "account N". Usage cells appear only for the current account. | `TUI:accountsscreen.ts:288-304` | P1 | |
| PAR-292 | **`/usage reset`** (OpenAI, signed in): `consume_usage_reset` → `usage_reset_result`, shown as "Usage reset. You have N usage resets left." or "No usage limit resets are available." | `TUI:commands/usage.ts`, `TUI:events.ts:200-220` | P2 | |
| PAR-293 | **Account management.** `/account` (list or switch OpenAI accounts; `/account claude [add <name> [dir]\|remove <name>]`). `/login [provider] [code]`: prefer the device-code method on a phone, and render `auth_status.deviceCode` (URL plus code with copy buttons) and `openUrl` (via `shell.openURL`). `/logout <provider>`. | `TUI:commands/account.ts,login.ts,logout.ts`, `P:auth_status` | P2 | |
| PAR-294 | **Hide sensitive info** setting censors emails (`j****@domain`) in Accounts, usage and auth text. | `TUI:privacy.ts` | P2 | |
| PAR-295 | **Token statistics** (`/tokens`, from `token_stats`): totals plus a daily heatmap, with breakdowns by model, provider and source, and cost. | `TUI:commands/tokens.ts` | P2 | |
| PAR-296 | **/proxy status** from `provider_proxies`: "via \<alias\>" in the model label, plus connecting, down or not-logged-in state. | `TUI:topbar.ts:22-30`, `TUI:provider-proxies.ts` | P2 | |

## 15. Goals, Chrono, tasks, BTW & instructions

| ID | Feature / behaviour | Source | Pri | Notes |
|---|---|---|---|---|
| PAR-297 | **Goal display** in the inspector and the activity panel. Shows the objective, status (active, paused, blocked or complete; ◆ for active, ◇ otherwise, in the goal purple #c792ea), turns, time used and the limit, and the reason. An incomplete goal is the first activity row ("objective — reason"). The `message` from `goal_updated` is shown as a muted notice. | `TUI:activitypanel.ts:64-73`, `ChatConsoleControls.swift:156-184`, `Exocortex/docs/goals.md` | P1 | |
| PAR-298 | **Goal actions:** set an objective with an optional max time; Pause, Resume, Complete and Clear (`set_goal`). | `PCD:236-247`, `TUI:commands/goal.ts` | P1 | |
| PAR-299 | **Activity panel.** A chip in the chat header with the task count expands into a list of the open conversation's goal, `tasks` (excluding Chrono `wait`) and `integrations`. Collapsed it is at most about 12 rows, with "▸ N more" to expand. Repaint only at unit boundaries: every second for the first hour, then every minute up to 24h, then hourly up to 7 days, then daily. | `TUI:activitypanel.ts:24-185,396-476` | P1 | |
| PAR-300 | **Task rows:** "◆ Exocortex" subagents (the ◆ is coloured by the child's activity state, PAR-057), "◆ \<toolName\>" for Claude Code Agent and Workflow tasks, "◷ Chrono" (countdown "in Ns/Nm/Nh/Nd", "due", or elapsed while running), and "$ Bash" for background commands (elapsed). Elapsed format: `Ns`, `Mm Ss`, `Hh Mm`, `Dd Hh`, `Ww Dd`. Colours come from the daemon tool registry, falling back to exo blue #1d9bf0, chrono teal #4ec9b0 and bash orange #d19a66. Fallback titles: "Subagent task", "Chrono task", "Background task". | `TUI:activitypanel.ts:114-354` | P1 | |
| PAR-301 | **Managed tasks:** `list_tasks {convId}` → `tasks_list` for details. "Stop exact task" sends `stop_task {convId, taskId}`, answered by `task_stopped`. Subagents are stopped with `abort` on the child conversation. | `ChatConsoleControls.swift:156-184`, `Exocortex/docs/daemon-ipc.md` | P1 | |
| PAR-302 | **Subscription rows** (`integrations`): tool label and colour, title, and "\<delivery\> \<status\>" (delivery is wake, inbox or soft; status is active, offline or disabled), under a "Subscriptions" divider. | `TUI:activitypanel.ts:206-211,366-394` | P2 | |
| PAR-303 | **Chrono UI.** The `/chrono <when> <message\|!command>` grammar. Once: `30m`, `in 2h 30m`, `at 9am`, `noon`, `tomorrow 14:30`, `fri 5pm`, ISO dates. Repeating: `every 2h`, `every weekday at 8:30`, `every mon,thu at 18:00`, `hourly`, `daily`, `weekly`, `monthly`. A leading `!` means a shell command. Sends `chrono {action: create, at (ISO with offset), timezone (the phone's IANA zone), repeat?, message (macro-expanded) \| command}`. Plus `/chrono list` and `/chrono cancel <id\|all>`. **A native schedule list** shows each entry with cancel, and a "New schedule" form with a date picker. | `TUI:chronoschedule.ts`, `TUI:commands/chrono.ts`, `Exocortex/docs/chrono.md` | P1 | |
| PAR-304 | **`chrono_result` rendering:** "Chrono schedules (N):", then `<8-char id> HH:MM (in 2h) · every … · <status> · <payload…>`; "Scheduled …"; "Cancelled …"; or "No Chrono schedules in this conversation…". | `TUI:chronoschedule.ts:279-332` | P1 | |
| PAR-305 | **BTW side conversation.** `/btw <query>` (or a "Ask aside" action) opens a bottom sheet for the open conversation and sends `btw_query {sessionId, convId, query, startedAt}`. While it is open, asking again sends `btw_followup {turnId}`. Answers render with the normal block renderer (text, thinking, tools), with a status line ("Thinking…"). Errors show the message or "No answer was produced." Guard: "Wait for the current /btw answer before asking a follow-up." Close sends `btw_close`. | `TUI:btw/*`, `P:btw_*` | P1 | The old app had no BTW. |
| PAR-306 | **BTW state.** It is restored from `conversation_loaded.btw` and `btw_snapshot` (null clears it). The full `turns` history is shown. Streamed `btw_*` events are applied by sessionId and turnId, and stale sessions are ignored. A start, follow-up or close the daemon hasn't confirmed is re-sent after reconnect until `btw_mutation_settled` arrives. | `TUI:btw/events.ts`, `TUI:btw/replay.ts`, `TUI:btw/state.ts` | P1 | |
| PAR-307 | **System instructions editor** in the inspector: pre-filled, with "Save instructions" (`set_system_instructions`) and "Read effective system prompt". `system_instructions_updated` replaces the pinned box. | `ChatConsoleControls.swift:232-236`, `CM:1509-1517` | P1 | |
| PAR-308 | **Effective system prompt viewer:** `get_system_prompt {convId}` → `system_prompt`, shown in the full reader. | `PCD:232-235` | P1 | |
| PAR-309 | Tapping a subagent task row opens the child conversation (PAR-090). | `TUI:activitypanel.ts` | P1 | |
| PAR-409 | **Scratchpad contents by hash** (`scratchpad` capability, Exocortex `docs/scratchpad.md`). A summary's `scratchpad` names the contents by a 12-hex hash (absent for a missing or blank file); contents arrive in the bootstrap `scratchpads` and in `scratchpad_updated` (ahead of the summary naming them). They are kept by hash (`cache/scratchpads`, 256 entries / 1 MiB, least recently used out) and listed in `client_capabilities.scratchpadHashes` on every connection, so the bootstrap leaves them out and a cold start paints from the cached sidebar. The card shows only the contents its summary's hash names, never another version. | `TUI:scratchpadstore.ts`, `P:ScratchpadUpdatedEvent`, `P:ScratchpadsEvent` | P1 | `state/scratchpad.ts`, `test/scratchpad.test.ts`, `e2e/scratchpad.ts` (test daemon only) |
| PAR-410 | **Scratchpad card.** The TUI's markdown subset: `#` headings bold (#b4bac4), `- [ ]` as `○` (muted glyph), `- [x]` as `✓` (success glyph, the line dimmed), `-` as `•`, anything else a muted note, `**text**` in the warning colour without the asterisks, nested items indented a level per two spaces (at most three), blank lines dropped. Closed, the card shows one truncated row per line, at most 10 rows with "▸ N more"; a tap shows every line wrapped (scrolling past 42% of the screen), another tap goes back. | `TUI:scratchpadpanel.ts` | P1 | Phone: tasks are a sheet, so the scratchpad is a chip + card instead of the TUI's right column. |
| PAR-411 | **Scratchpad chip.** A "Scratchpad N" chip (N = open to-dos, no count without checkboxes) sits with the Tasks chip under the chat header when the conversation has a scratchpad; a tap opens or folds the card below it, over the transcript. Folded by default so it never covers the chat unasked; each conversation remembers it open (`ui/scratchpad-open`, the TUI's per-conversation folds). The card steps aside while the keyboard is up. Updates live; no chip for a missing or blank file. | `TUI:sidecards.ts`, `TUI:scratchpadpanel.ts` | P1 | |

## 16. Notifications & background

| ID | Feature / behaviour | Source | Pri | Notes |
|---|---|---|---|---|
| PAR-310 | **Completion notifications** are opt-in (Settings toggle). Turning them on asks for permission; if denied: "Notifications are disabled in iPhone Settings." | `OA:Core/CompletionNotifications.swift:7-22`, `SettingsView.swift:28-34` | P0 | |
| PAR-311 | **Notify for any conversation.** A notification fires when a conversation's summary goes from `streaming: true` to `false`, with no `streamStopReason`, no pending queue or sleep work, and `notificationsMuted` not set. | `TUI:ping.ts:148-260`, `TUI:main.ts:617-632` | P0 | The old app only notified for the **selected** chat's `message_complete`. |
| PAR-312 | **Suppressed when on screen:** no notification if that conversation is open on the Chat page and the app is active. Otherwise post one (banner plus sound). | `TUI:ping.ts` (focus rule), BRIDGE | P0 | |
| PAR-313 | **Notification content:** title is the conversation title, body is the first line of the final response (truncated), `threadId` is the convId, and the convId is in the data. | `CompletionNotifications.swift:23-35` | P1 | The old app used "Exocortex" / "A conversation finished." |
| PAR-314 | **Tapping a notification** (`notifications.tapped` or `launch.notificationTap`) selects that conversation as soon as it exists (retrying on each sidebar update) and pages to Chat. | `ContentView.swift:55-65` | P0 | |
| PAR-315 | At most one notification per conversation per 5s. | `CompletionNotifications.swift:23-33` | P0 | |
| PAR-316 | Opening a conversation removes its delivered notifications (`notifications.remove {threadId}`). | BRIDGE | P1 | |
| PAR-317 | The app badge counts unread, non-muted conversations (`notifications.setBadge`). | BRIDGE | P2 | |
| PAR-318 | **Background grace:** while a visible turn is streaming and the app backgrounds, request background time (`shell.setBackgroundWork {active: true}`) so a turn that finishes within iOS's grace window still notifies. Flush drafts and the cache on background. | BRIDGE, `OA:App/...App.swift:62-69` | P1 | |
| PAR-319 | **Real push** through APNs (`push.register` → token sent to a relay on whale) for completions while the app is suspended. | BRIDGE `push.*`, `app-modernization-todo` | P2 | Needs a server-side relay. |
| PAR-416 | **Owner chat pings** (TUI rule). In an owner chat seen in Chat, the phone notifies only for a message to him: a turn that answered him (`conversation_updated.ownerReply`, body = its reply) and a sent message (`ownerMessage`, body = that message); quiet work never notifies. Elsewhere a finish notifies only when the daemon says the turn truly finished (`ownerTurnFinished: true`), so restarts, aborts and chained turns stay silent. PAR-312 and PAR-315 still apply. | `Exocortex/docs/owner-chat.md` (pings), `TUI:ping.ts` | P0 | `state/ops/notify.ts` `pingFor` |
| PAR-417 | **Presence** (`client_presence {focused, lastInputAt}`). The daemon skips the Discord push of a sent message while some client is present (focused, input within 10 minutes). The phone says `focused: true` only while it is in the foreground **and** its notifications are on (so it can show the message itself), refreshing input at most once a minute; backgrounded, disconnected or with notifications off it says `focused: false`. A wrong guess costs a duplicate, never a missed message. Sent only to daemons that offer `send_user_message`. | `Exocortex/docs/owner-chat.md` (presence), `P:ClientPresenceCommand` | P1 | `state/presence.ts` |
| PAR-421 | **Token statistics on demand** (`token-stats-on-demand`): the ~0.7 MB `token_stats` snapshot is no longer pushed on every connect and turn; the Token statistics screen asks for it (`get_token_stats`) when it opens, and Usage always offers the row. | `P:GetTokenStatsCommand` | P1 | |

## 17. Settings, themes & appearance

| ID | Feature / behaviour | Source | Pri | Notes |
|---|---|---|---|---|
| PAR-320 | **Themes, persisted (default whale).** `whale` (accent #1D9BF0, secondary #48CAE4, text #FFF, muted #646464, error #FF453A, warning #FFD60A, success #50C878, tool #BF5AF2, app background #00050F, sidebar #030814, surface #090D35, selection #0F193C, user #090D35, automated #0E1F2C, border #555, badge #C62828). `cerberus` (accent #D32F2F, app background #141414, …). `tonikawa` (accent #E47FAC, app background #131116, …). Switching animates over 0.2s and updates `shell.setAppearance`. | `OA:UI/Theme/ExocortexTheme.swift:5-139`, `TUI:themes/*` | P0 | Copy all three palettes exactly from the old theme file. |
| PAR-321 | **Fixed colours:** daemon `#RRGGBB` tool colours override the theme. Inline-code background #162030, code gutter #374150, Tasks panel background #00050F. | `ExocortexTheme.swift:152-164`, `TUI:markdown/formatting.ts:7` | P0 | |
| PAR-322 | **Operator Console style.** Monospaced type throughout. Square corners (radius 0) everywhere except the composer island (26) and the circular composer controls. 0.5pt hairlines, 3pt selection rails, a 2pt rail at 78% for unselected items, 3.5% tint washes. Spacing scale 4/8/12/16/20. | `OA:UI/DesignSystem/ExocortexUI.swift`, `OperatorChrome.swift` | P0 | The user chose this design from mocks. |
| PAR-323 | **Appearance picker:** three rows, each with a swatch (accent, secondary and background on 48×28), the uppercase name, a summary ("Deep blue and cyan", "Red accents on charcoal", "Rose and lavender on plum") and an accent checkmark. | `OA:ThemePickerSection.swift` | P0 | |
| PAR-324 | **Notifications section:** the toggle plus a footer that explains the delivery limits honestly. | `SettingsView.swift:28-34` | P0 | |
| PAR-325 | **Connection card:** a 3pt rail and a 7pt dot (**success** with a glow when connected; **warning** and hollow otherwise), "CONNECTED" or the state label, "yeyito.dev · secure SSH" or the error, and a Reconnect button when disconnected. | `OA:ConnectionStatusCard.swift` | P0 | |
| PAR-326 | **Local storage section:** "Drafts and failed recordings are protected on this iPhone. Clearing chat snapshots does not erase them." A storage error shows with "Retry protected draft storage", and "Clear cached chats" is always available. | `SettingsView.swift:45-58` | P1 | |
| PAR-327 | **SSH and Security sections:** account user@host, port, forward target and channel "direct-tcpip"; "Host verification: Pinned Ed25519 key"; "Device identity: Keychain-backed"; "Copy this iPhone’s public key" (with a haptic and a toast) and "Share public key". | `SettingsView.swift:60-89` | P0 | Needed to provision a new device. |
| PAR-328 | **About and Updates:** shell version and build, bundle version and source (embedded or downloaded), update state, the last check time, "Check now", the bundle list and Rollback (`updates.*`). | BRIDGE, UPDATES | P1 | |
| PAR-329 | Diagnostics toggle (token counts in footers, PAR-116) and the hide-sensitive-info toggle (PAR-294). | `TUI:diagnostics.ts`, `TUI:privacy.ts` | P2 | |
| PAR-330 | **Settings list style:** plain, full-bleed rows on the app background, separators in the border colour at 52%, rows at least 44pt, no asymmetric insets. | `OA:SettingsListRowStyle.swift`, `todo:exocortex-phone-client` | P1 | |

## 18. Search, share, export, copy & links

| ID | Feature / behaviour | Source | Pri | Notes |
|---|---|---|---|---|
| PAR-331 | **Find in chat:** debounced 180ms, case- and diacritic-insensitive, at most 500 results. Previews start 80 characters before the match and are at most 350 characters, under a role label. Note: "Search covers loaded history. Load earlier messages to search further." Tapping a result closes the sheet, scrolls to the message and pauses follow. | `ChatConsoleControls.swift:387-437`, `ChatTranscriptView.swift:367-372` | P1 | |
| PAR-332 | **Full text reader** (used for every "Open" or "Read full"): a sheet with Done, Copy ("Copy full text") and Share. Selectable monospaced text with Dynamic Type. Find with "i/N" or "No matches" and previous/next buttons (150ms debounce, at most 500 matches); the current match is selected and scrolled into view. | `OA:FullTextReader.swift` | P0 | |
| PAR-333 | **Export the loaded transcript:** "ROLE\n\<plain blocks\>" joined by blank lines, built off the main thread, opened in the reader titled "Loaded transcript", and shareable. | `ChatConsoleControls.swift:55-63,85-87` | P1 | |
| PAR-334 | "Copy conversation link" copies `exocortex://conversation/<id>`. Disabled for drafts. | `ChatConsoleControls.swift:65-69` | P1 | |
| PAR-335 | Copy and Share a message (PAR-142), with a light confirmation such as a selection haptic or toast. | `ChatTranscriptView.swift:221-228` | P0 | |
| PAR-336 | `/convo` copies the conversation info (PAR-231). | `TUI:commands/convo.ts` | P2 | |
| PAR-337 | http(s) links open externally (`shell.openURL`), never inside the app's web view. | BRIDGE | P0 | |
| PAR-338 | **Local file links** (relative paths, `/abs`, `~/…`, `file://`) and bare qualified paths: `resolve_file_link {convId, target}` → `file_link_resolved` (path, kind, size only; no content). Show a sheet with the path, kind and size and a "Copy path" button. | `TUI:remote-file-links.ts`, `Exocortex/docs/local-links.md` | P2 | |
| PAR-339 | "Load all & search": page in the rest of the history on demand, then search it. | — | P2 | Lifts a limit of the old app. |

## 19. Performance & feel

| ID | Feature / behaviour | Source | Pri | Notes |
|---|---|---|---|---|
| PAR-340 | **Cold start:** the sidebar and last chat render from the cache within a few hundred ms of the web view loading, without waiting for SSH. No white flash. | ARCHITECTURE goal 3, PAR-039 | P0 | |
| PAR-341 | **Scrolling stays at 60/120fps** in long transcripts and large sidebars. Transcript rows are virtualised with bounded DOM: only visible rows and a margin are mounted (the old test asserted fewer than 15 visible cells). | `T/Dev:104`, `OA:Docs/DevicePerformance.md` | P0 | |
| PAR-342 | **Markdown and math are prepared off the main thread** (in a worker), reusing unchanged paragraphs. **Keep the previous rendering until its replacement is ready**: no raw-syntax flash. Genuinely empty text clears at once. | `todo:completion-flicker`, `SelectableMarkdownContent.swift:49-68` [NEW] | P0 | |
| PAR-343 | Multi-megabyte JSON is parsed without long main-thread tasks (PAR-034). The bridge's 8ms event batches are processed in one pass. | `T/PR:150-207`, BRIDGE | P0 | |
| PAR-344 | **Timers:** one 1s ticker for live clocks, one 60s ticker for sidebar times, activity rows on unit boundaries. No per-row intervals. | PAR-056, `TUI:activitypanel.ts:155-185` | P0 | |
| PAR-345 | **Haptics** (via `haptics.*`), and no others unless added here: long-press recognised = `impact medium 0.9`; drop target changes = `selection`; composer focus = `impact light 0.8`; public-key or message copied = `selection` (new). **No page-arrival haptic** (PAR-012). | `SidebarView.swift:109-113`, `ChatComposer.swift:175-180` | P0 | |
| PAR-346 | **Reduce Motion** removes paging, disclosure, theme and recording animations. Read it from `prefers-reduced-motion`. | `ContentView.swift:181-185`, `todo:header-composer` | P0 | |
| PAR-347 | **Bounded image caches:** thumbnails decoded at about 200px, full images at 2048px, a decoded cache of about 64 images or 12 MB, a math raster cache if one is used, and a composer preview cache of 24. | `TranscriptImageView.swift:96`, `AdaptiveChatComposerViews.swift:144` | P1 | |
| PAR-348 | **Memory bounds:** in-memory transcripts are bounded (the warm tier from PAR-044); very large messages use previews and the reader (PAR-134). | `CM:317-344` | P0 | |
| PAR-349 | **Streaming causes no jank:** at most one layout per frame, no layout thrash from measuring every row, and no scroll correction per token. | `todo:streaming-stability`, `README` item 16 | P0 | |
| PAR-350 | **Animation constants:** disclosure `smooth 0.24`, transcript follow without animation, page 0.3s, menu 0.17s in and 0.16s out, theme 0.2s, recording phase 0.2s, drop highlight 0.16s, reorder capsule 0.12s. | `ExocortexUI.swift:40-48`, sidebar files | P1 | |

## 20. Hot updates & diagnostics

| ID | Feature / behaviour | Source | Pri | Notes |
|---|---|---|---|---|
| PAR-351 | **`shell.ready`** is called right after the first render, from the cache, within 15s even if SSH is down. Otherwise the watchdog rolls the bundle back. | UPDATES | P0 | |
| PAR-352 | **"Update ready" chip.** On `updates.staged`, show an unobtrusive chip. Apply automatically when idle (no focus in the editor, no recording, no open sheet, no rewind in flight). `applyImmediately` releases apply at once but still wait while typing or recording. | UPDATES, ARCHITECTURE | P0 | |
| PAR-353 | **Reloads are seamless.** Before any reload, persist the page, selected conversation, read anchor, open draft (text and caret), and the expanded folders and disclosures. Restore them after the reload with no visible jump. | ARCHITECTURE | P0 | |
| PAR-354 | **Feature detection:** check `hello.methods` before calling any non-v1 bridge method, and degrade gracefully (hide the control). | BRIDGE | P0 | |
| PAR-355 | `window.onerror` and unhandled rejections → `shell.log {level: "error"}`, so they reach update-server reports. | UPDATES (reports) | P0 | |
| PAR-356 | Version, Rollback and Check now in Settings (PAR-328). | BRIDGE `updates.*` | P1 | |
| PAR-357 | Native event batches (`__exoNative.dispatch`) are processed in order and unknown native event types are ignored. | BRIDGE | P0 | |
| PAR-358 | A FakeBridge fixture replays recorded daemon sessions for tests: streaming, completion, injected turns, rewind and reconnect. | BRIDGE, `T/CMR` scenarios | P1 | Port the old regression scenarios (§24). |
| PAR-359 | A DevBridge supports desktop-browser development against the real daemon through `ssh whale -W`. | BRIDGE | P1 | |
| PAR-420 | **Startup and resume timing reports.** Each cold start reports `startup` to the update server's log with ms since page start for boot, bridge, hydrated, render, paint, ssh, channel, ready, sidebar, chat, chatPaint, the storage read/parse sizes and times, and the bytes the daemon sent; each foreground after background reports `resume` (at most one per 2 min). Updater errors the shell retries silently are logged once per distinct message per boot (`update check failed: …`). | `web/src/state/ops/startup.ts`, `e2e/startup-profile.ts` | P1 | `bun run publish -- --reports` |

## 21. Accessibility

| ID | Feature / behaviour | Source | Pri | Notes |
|---|---|---|---|---|
| PAR-360 | **Dynamic Type** for all text: transcript, composer, headers and settings. It was tested up to accessibility5, where the header rails grow (to 107pt at accessibility3) and the composer stays 8pt above the keyboard. | `todo:composer-caret`, `todo:header-composer` | P0 | |
| PAR-361 | Every control has a target of at least 44×44 (the old app asserted containment in each composer state). | `T/Dev:934`, `ComposerIslandControlTests.swift` | P0 | |
| PAR-362 | **VoiceOver labels.** Conversation row: the title, hint "Double tap to open. Long press for conversation actions."; jump button: "Jump to latest message"; composer: "Message Exocortex"; send variants as listed; mic: "Record voice message"; stop: "Stop generation"; recording: "Recording" with the time as its value; the full metadata string; theme rows with the selected trait; the unread badge label. | various `OA:` files | P1 | |
| PAR-363 | **Transcript reading order** is visual, top to bottom. Three-finger scroll pages by 85% and announces "Earlier messages" or "Newer messages". The transcript is hidden from accessibility while not yet positioned. | `ChatTranscriptView.swift:620-640,727-742` | P1 | |
| PAR-364 | The accessibility escape gesture closes the picker and sheets without dismissing the keyboard. | `PromptSuggestionsView.swift:224-228` | P2 | |
| PAR-365 | Tables are labelled "Markdown table". Equations are labelled "Equation: \<latex\>". Task-list items read "Completed task" or "Incomplete task". | `SelectableMarkdownContent.swift`, `NativeMathRenderer.swift:104-112` | P1 | |

---

## 22. Protocol coverage map

The phone vendors `shared/src/protocol.ts` via `scripts/sync-protocol.sh`. The vendored set also
includes `messages.ts`, `model-display.ts`, `daybreak.ts`, `duration.ts`, `goals.ts`,
`chrono.ts` and `tui/src/macros.ts`, or equivalents generated from them.

### Commands the phone sends

| Command | PAR IDs | Pri |
|---|---|---|
| `client_capabilities` (`history-folded-elision`, `scratchpad` + `scratchpadHashes`) | 017, 037, 408, 409 | P0 |
| `client_presence` | 417 | P1 |
| `get_token_stats` (`token-stats-on-demand`: the Token statistics screen only) | 421 | P1 |
| `ping` (bootstrap / `updateStatusOnly` resume probe / `/ping`) | 019, 020, 024, 233, 086 | P0 |
| `subscribe` / `unsubscribe` | 018, 091, 106 | P0 |
| `list_conversations` | 062, 073, 074 | P0 |
| `load_conversation` (`turns`/`viewport` incl. `folded`, `initialBackfill`, `cachedEntryHashes`) | 018, 091, 093, 094, 049, 408 | P0 |
| `load_conversation_history` (`beforeEntryIndex`, `beforeBlockIndex`, `requestSource`, `folded`) | 094, 095, 096, 408 | P0 |
| `load_display_blocks` (`ranges`, `maxBytes`) | 405, 408 | P1 |
| `load_tool_outputs` | 101 | P0 |
| `get_image` | 108, 127, 253 | P1 |
| `new_conversation` (`convId`, `initialMessage`, `folderId`, overrides, `goalObjective`) | 192, 222, 225, 262 | P0 |
| `send_message` | 185 | P0 |
| `queue_message` (timing, `source:"global-idle"`, `waitTarget`, `target`, `command`) | 256, 262 | P0 |
| `unqueue_message` | 259, 261 | P0 |
| `update_queued_message` / `move_queued_message` | 260 | P1 |
| `abort` (`expectedStartedAt`) | 264 | P0 |
| `background_tool` | 265 | P2 |
| `prewarm_conversation` | 195 | P2 |
| `replay_conversation` / `compact_conversation` | 270, 271 | P1 |
| `trim_conversation` | 272 | P2 |
| `unwind_conversation` | 266, 267 | P0 |
| `set_model` / `set_effort` / `set_fast_mode` | 214–217, 276 | P0 |
| `set_conversation_defaults` / `reset_conversation_defaults` | 215, 278 | P0 |
| `set_goal` | 222, 298 | P1 |
| `chrono` | 223, 303 | P1 |
| `btw_query` / `btw_followup` / `btw_close` | 224, 305, 306 | P1 |
| `list_tasks` / `stop_task` | 301 | P1 |
| `transcribe_audio` | 247 | P0 |
| `delete_conversation` / `delete_conversations` | 072, 077 | P0 |
| `pin_conversation` / `mark_conversation` / `mute_conversation` | 067, 068 | P0 / P1 |
| `rename_conversation` / `generate_title` | 068, 083, 218 | P1 |
| `clone_conversation` | 068, 274 | P1 |
| `create_folder` / `rename_folder` / `pin_folder` / `mute_folder` / `delete_folder` | 065, 078 | P0 / P1 |
| `pin_sidebar_items` / `move_sidebar_items` | 070, 073, 075, 077 | P0 |
| `load_folder_instructions` / `set_folder_instructions` | 078 | P1 |
| `undo_delete` / `redo_delete` | 077, 079 | P1 |
| `set_system_instructions` / `get_system_prompt` | 225, 226, 307, 308 | P1 |
| `accounts` (`watch`) | 288 | P1 |
| `account` / `login` / `logout` | 293 | P2 |
| `consume_usage_reset` | 292 | P2 |
| `provider_proxy` | 234, 296 | P2 |
| `list_path_directory` | 235 | P2 |
| `resolve_file_link` | 338 | P2 |

### Events the phone handles

| Event | PAR IDs | Pri |
|---|---|---|
| `pong` (`updateStatus`) | 020, 024, 086 | P0 |
| `ack` / `error` | 026, 027 | P0 |
| `tools_available` (providers, tools, externalToolStyles, macroEnvironment, conversationDefaults, experimental, authByProvider, providerProxies) | 146, 208, 275, 278, 127 | P0 |
| `conversation_defaults` | 278 | P0 |
| `conversations_list` / `conversation_moved` / `sidebar_items_reordered` / `sidebar_state_patched` | 073, 081 | P0 |
| `conversation_updated` (+`streamStopReason`) / `conversation_marked` / `conversation_pinned` / `conversation_restored` / `conversation_deleted` | 080, 081, 311 | P0 |
| `conversation_created` | 082, 192, 284 | P0 |
| `conversation_loaded` (+`initialBackfillReqId`) | 094, 099, 109, 110 | P0 |
| `conversation_history_loaded` | 095 | P0 |
| `history_updated` | 098 | P0 |
| `conversation_unwound` | 103, 267 | P0 |
| `tool_outputs_loaded` | 101 | P0 |
| `display_blocks_loaded` (+`truncated`) | 408 | P1 |
| `image_data` | 253 | P1 |
| `streaming_started` | 151, 160 | P0 |
| `block_start` | 150 | P0 |
| `text_chunk` / `thinking_chunk` | 149 | P0 |
| `streaming_sync` | 152 | P0 |
| `tool_call` / `tool_result` | 153 | P0 |
| `tokens_update` | 154 | P0 |
| `context_update` | 281 | P1 |
| `message_complete` | 155 | P0 |
| `streaming_stopped` | 156 | P0 |
| `user_message` | 157, 185 | P0 |
| `stream_retry` | 158 | P0 |
| `context_compaction_status` | 159 | P0 |
| `connection_wait_status` | 160 | P0 |
| `connectivity_status` | 030 | P1 |
| `system_message` | 128, 161 | P0 |
| `system_instructions_updated` | 307 | P1 |
| `queue_updated` / `queue_notice` | 258, 263 | P0 |
| `usage_update` | 285 | P0 |
| `accounts` | 288 | P1 |
| `usage_reset_result` | 292 | P2 |
| `token_stats` | 295 | P2 |
| `goal_updated` | 297 | P1 |
| `chrono_result` | 304 | P1 |
| `tasks_list` / `task_stopped` | 301 | P1 |
| `scratchpads` / `scratchpad_updated` | 409–411 | P1 |
| `btw_started` / `btw_followup_started` / `btw_block_start` / `btw_text_chunk` / `btw_thinking_chunk` / `btw_content` / `btw_tool_call` / `btw_tool_result` / `btw_status` / `btw_finished` / `btw_error` / `btw_closed` / `btw_mutation_settled` / `btw_snapshot` | 305, 306 | P1 |
| `folder_instructions_loaded` / `folder_instructions_updated` | 078 | P1 |
| `system_prompt` | 226, 308 | P1 |
| `transcription_result` | 247 | P0 |
| `auth_status` | 293 | P2 |
| `provider_proxies` | 296 | P2 |
| `path_directory_entries` | 235 | P2 |
| `file_link_resolved` | 338 | P2 |
| `daemon_shutdown` | 029 | P1 |

### Protocol not used by the phone (with reason)

| Command / event | Reason |
|---|---|
| `client_exec_request` / `client_exec_cancel` / `client_exec_result` | The phone is not a `client_bash` host and must not announce `clientHost` (PAR-037). |
| `prepare_shutdown` / `shutdown_prepared` / `restart_daemon` | Service-wrapper and admin flows. A restart could become a P2 admin button later, but never from inside a turn. |
| `provider_proxy_*` link messages | These are daemon-to-daemon traffic. |
| `register_/list_/subscribe_/unsubscribe_/update_/publish_external_notification*` and their events | Tool-owned integration admin. The phone only *displays* `integrations` (PAR-302). |
| `manage_external_tool_daemon` / `external_tool_daemon_result` | Admin tooling for external tools. |
| `llm_complete` / `llm_complete_result` | Internal one-shot completion API; it has no user-facing feature. |
| `get_tool_policy` and the rest of the retired tool-policy commands | Retired; the daemon rejects them. |
| `move_conversation` / `move_sidebar_item` (up/down) | Superseded by `move_sidebar_items` with anchors (PAR-073). |

---

## 23. Not applicable on phone

| TUI / old-app feature | Why it doesn't apply on a phone |
|---|---|
| Vim engine: modes, operators, motions, text objects, registers, visual mode, `:noh` (`TUI:vim/*`, `historymotions.ts`, `historytextobjects.ts`, `historycursor.ts`) | These are terminal keyboard editing. The phone uses native text editing, selection and undo. |
| Key chords (Ctrl+Q/A/W/O/N/P/M/S/J/K…, F14–F24, `g a`, J/K/t/T, `{ } [ ]`) | The actions they trigger are mapped to buttons and gestures in this checklist (stop, background, edit list, tool output, new chat, accounts…). The chords themselves don't exist on a phone. |
| `/quit`, `/exit` | iOS apps don't quit themselves. |
| `/ssh` (switching daemons) | The phone has one pinned daemon route through its shell. |
| `/folders navigate\|tree` | The phone always uses tree view (PAR-053). |
| `/ping` sound/notif/BEL modes, ffmpeg/aplay | Replaced by native notifications (§16). |
| TUI `/theme` terminal colour-depth adaptation | The phone has its own theme rendering (same three theme names). |
| Clipboard via osascript/xclip/wl-paste/OSC 5522, terminal image paste | Replaced by `media.clipboardImage` and `clipboard.*`. |
| Kitty graphics, half-block image drawing, `EXOCORTEX_TUI_IMAGES` | The phone renders real images. |
| Local file openers (`openers.rules`, xdg-open, `ssh -t … nvim`, SFTP previews) | The phone has no local editor; it resolves metadata only (PAR-338). |
| Local filesystem path completion | Only remote completion applies (PAR-235). |
| pw-record/arecord/ffmpeg recorders, hold-Space push-to-talk | Replaced by native `audio.*` and a mic button. |
| Sidebar width, sidebar focus, terminal scroll offsets, status-line block dropping by width | Terminal layout. |
| `tui-state.json`, `tui-preferences.json`, `config.tui.*` | The phone persists equivalents through `storage.*`. |
| Local vs remote update-status footer (two routes) | The phone has one route. It may show daemon update status (PAR-086). |
| Prompt undo stack (200 snapshots) | iOS provides native undo. |
| Realtime voice calls | Retired in the daemon (`LEGACY_CALL_STATUS_KIND`). Old rows stay muted (PAR-107). |
| The old app's iOS 17 pager fallback, UIKit inverted-table tricks, `Don't Lock` utility, XCTest fixture plumbing | Implementation details of the old app, not features. |
| Tool-policy editor | Retired by the daemon. |

## 24. Known limits of the old app that the rebuild can beat

1. **Math:** move from SwiftMath rasters (4 KiB limit; falls back to source for `\hspace`,
   `\kern`, `\rule` and `\raisebox`) to **KaTeX**, with selectable layout and LaTeX-source
   copy (PAR-139).
2. **Notifications:** the old app notified only for the *selected* chat, with a generic body.
   Notify for every conversation, with the title and a snippet (PAR-311, PAR-313).
3. **Background:** add a background-task grace period while streaming (PAR-318) and an APNs
   path (PAR-319). The old app had neither.
4. **History paging:** the old app needed an explicit "Load earlier" tap and a fixed
   `turns: 5`. Use auto-loading with a pinned anchor, viewport-sized windows, block pagination
   and initial backfill (PAR-093 to PAR-096).
5. **Syntax highlighting** of code blocks (PAR-137); the old app had none.
6. **Images missing from history:** the old app couldn't view them. Fetch them with
   `get_image` (PAR-108, PAR-253).
7. **Queued entries with images** were not editable. Use `update_queued_message` with
   `images` (PAR-260).
8. **Command set:** grow from 18 phone commands to the TUI set, including `/btw`, `/chrono`,
   `/queue` targets, `/accounts`, `/tokens`, `/login` and inline modifiers (§10), with fuzzy
   slash search (PAR-201).
9. **New surfaces:** BTW, Accounts screen, activity panel and Chrono UI (§14, §15).
10. **Activity colours:** the old app's yellow meant "queued" only. Adopt the TUI semantics,
    which include `providerWaiting`, sleeps and the global-idle queue (PAR-057).
11. **Footer:** add a throughput figure from `generationThroughput` and aggregate one footer
    per assistant run (PAR-116, PAR-117).
12. **Clipboard image paste** (PAR-242).
13. **Undo snackbar after delete** (PAR-079).
14. **History delta cache and offline idempotent replay** (PAR-049, PAR-036).
15. **Search beyond loaded history** (PAR-339).
16. **Hot updates.** Every fix in this document can ship without connecting the phone to the
    Mac.
17. **Still limited by the daemon, not fixable client-side:** original binary documents (only
    extracted text is sent); file links resolve to metadata only.

## 25. Gotchas and source drift

- **Resume probe:** `Docs/AppAudit-2026-10-01.md` says 30s/8s and `Docs/CachedStartup.md`
  says the active chat is reloaded on resume. The code uses **3s/4s and pings only**
  (PAR-024).
- **"Daybreak"** is the model alias `gpt-6-sol-daybreak`. It is not a day separator, and the
  transcript has none (PAR-120, PAR-283).
- **Usage colours:** the TUI uses accent for all usage. Keep the old app's 20% and 0%
  thresholds (PAR-285).
- **Transcription format:** the old app sent 16 kHz WAV and the bridge records m4a. Confirm
  daemon support (PAR-247).
- **Media limits:** the bridge allows ≤2048px and about 3.5 MB per image and 20 MB per
  document. The old app allowed 4 MB images and 24 MB documents, with 120k text characters.
  Pass `maxTextChars: 120000` (PAR-239, PAR-240).
- **`block_start`:** the old app ignored it until the uncommitted fix. Handling it is
  required to avoid completion flicker (PAR-150).
- **Delete:** the old app's sidebar delete went straight to `delete_conversation` after
  confirmation, with no undo affordance. The TUI arms the row on the first press. The phone
  keeps the confirmation and adds an undo snackbar (PAR-072, PAR-079).
- **Old regression scenarios to port** into FakeBridge fixtures (PAR-358):
  - from `T/CMR`:
    - readiness;
    - A→B→A stale load;
    - warm reuse;
    - tool outputs;
    - unqueue acknowledgement;
    - unwind suffix;
    - notice deduplication;
    - late send and create isolation;
    - verified sidebar mutations;
    - injected-turn continuity;
    - same-type `block_start`;
    - single-stream reconnect;
    - silent-bootstrap reconnect;
    - daemon-defaults correlation;
  - from `T/Dev`:
    - zero tail movement through sizing, completion and reload;
    - reader anchor;
    - explicit jump during momentum;
    - caret on 16 numbered lines;
    - picker geometry and insert-only behaviour.
