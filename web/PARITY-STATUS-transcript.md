# Parity status — `transcript` (feat/transcript)

Scope: the remaining items of §5 loading & history, §6 rendering, §7 streaming,
§8 scroll/viewport/keyboard, §18 search/share/export/copy/links, §19 performance & feel
and §21 accessibility. Code: `src/ui/chat/` (Transcript, messages, blocks, `tools/`,
metadata, interactions, search, chat-menu, filelinks, …), `src/ui/reader/`, `src/ui/a11y/`,
`src/markdown/render.ts`. Tests: `test/toolstyles-port.test.ts` + `test/bashsegments-port.test.ts`
(the TUI's own tests, ported), `test/toolcall-display.test.ts`, `test/transcript-features.test.ts`,
`test/disclosures.test.ts`, `test/markdown.test.ts`. E2E (WebKit, iPhone 13):
`e2e/transcript-ui.ts` (fake bridge: rendering, actions, viewport regressions — 16 checks),
`e2e/transcript-perf.ts` (2,000 messages, streaming), `e2e/transcript-live.ts` (real daemon;
`--live` = one Haiku chat in this checkout's `phone-app-test` folder), plus the shared `e2e/run.ts`.
Screenshots: `.artifacts/ui-*.png`, `perf-*.png`, `live-*.png`, `tx-*.png`.

"foundation" = implemented before wave 2 and verified here (tests/e2e), not rewritten.

## §5 Conversation loading & history

| ID | Status | Evidence / notes |
|---|---|---|
| PAR-091 | done (foundation) | per-store loads; answers for a chat are applied in wire order (deliberate, see `App.handleEvent`). |
| PAR-092 | done | "Loading conversation…" only with no rows; status in the header subtitle; no footer added/removed (status row is the existing end marker). |
| PAR-093/094/095 | done (foundation) | viewport sizing + `initial-backfill` + paging; e2e/run.ts "history paging" (6 pages, ≤0.5 px drift). |
| PAR-096 | done | Auto-load near the top (only when the window reaches the first row), "Loading earlier…" row; zero jump: `transcript-ui` "older history prepends with zero jump" (0.25 px) and run.ts (0.5 px). |
| PAR-097/098/099/100 | done (foundation) | reducer tests. |
| PAR-101 | done | Lazy `load_tool_outputs`: rows within ±1 viewport are prefetched (IntersectionObserver, batched 120 ms) and on tap; "This result is no longer available." / "Tool result timed out." + **Retry result** (row forced open); "" valid; bodies live outside the transcript state so they survive reloads. `transcript-live` "prefetched … without a tap". |
| PAR-102 | done | "The conversation did not respond. Retry to resync; your draft is safe." + Retry; "Earlier history timed out. Retry loading." |
| PAR-103 | done (foundation) | |
| PAR-104 | done | Anchor saved on scroll (400 ms), on paging away, on teardown, on jump; restored on reopen: `transcript-ui` "reading position is restored on reopen" (≤0.2 px). |
| PAR-105 | done | An unread chat (captured at mount) opens at the start of its latest response when it is taller than the viewport; `transcript-ui` "unread chat" (8.5 px from the top). |
| PAR-106 | done (foundation) | |
| PAR-107 | done | client_host / remote_host / conversation_goal hidden (also from Find and Export); legacy call status muted. |
| PAR-108 | done | Thumbnails of id-only history images through `get_image` — verified on real history (`transcript-live` / `.artifacts/tx-history-image.png`, blob thumbnail decoded). The live check skips when no recent read conversation still has an id-only image in its first 60 turns. |
| PAR-109 | done | Reload keeps tool bodies (separate map), disclosures (module + persisted), anchor. |
| PAR-110 | done (foundation) | |

## §6 Transcript rendering

| ID | Status | Evidence / notes |
|---|---|---|
| PAR-111 | done | Right-aligned bubble hugging its text, 24pt leading gap, 12/9 padding, accent rail, plain text. |
| PAR-112 | done | `automatedUserBg` + "⚙ Label" under the bubble with the TUI labels (Notification … Daemon restart). |
| PAR-113 | done | 84×84 aspect-fill thumbnails (decoded ≤256 px), tap → viewer; "N image attachment(s)" when bytes and id are both absent. |
| PAR-114 | done | `<exocortex_file>` → chips (icon, name, size, "· truncated" in warning); tap opens "<name> · extracted text" with the envelope body; hint "Opens the extracted text sent to the model, not the original file." |
| PAR-115 | done | |
| PAR-116 | done | `MODEL \| N.N tok/s \| DURATION [\| N tokens]` uppercase, tabular digits, one line (model truncates, numbers never reflow); throughput = shared `generationTokensPerSecond` (vendored), 0.0 live / — when unknown; 1 s shared ticker; "Show token counts" setting; VoiceOver label reads all values. |
| PAR-117 | done | `metadata.ts` ports `assistantSegmentMetadata`/`combineSegmentMetadata` (2 h gap, summary-span guard, real-user / terminal-notice boundaries). Unit tests. |
| PAR-118 | done | `shared/src/model-display.ts` vendored by `sync-protocol` (EXTRA_ENTRIES). |
| PAR-119/120 | done | No wall-clock times. |
| PAR-121 | done | Merged thinking fragments, collapsed "THINKING", expanded markdown in the secondary colour with a top rule and "OPEN" (reader). |
| PAR-122 | done | Keys `<rowKey>/<block>`; at most 1000 toggles persisted under `ui/disclosures` (`test/disclosures.test.ts`). |
| PAR-123 | done | **TUI exact**: `tui/src/toolstyles.ts`, `bashsegments.ts`, `toolcalllogical.ts` ported verbatim (their tests ported and passing). Label bold in the tool colour then the detail (`$ cmd`, `Gmail search …`, MCP server label, `presentation.toolStyle`/`bashStyles` first); ✗ + ERR on errors; disclosure only when a result exists. Note: the TUI shows bash as "$", not the old app's "$ BASH". |
| PAR-124 | done | Segmenting, wrappers/setup skipped, heredoc/`--stdin` continuation, prompted transcripts — from the ported TUI code. |
| PAR-125 | done | "Read full output" (reader titled with the tool label) + "Copy", verbatim 6000-char preview ending "… preview; open full output above", error colour, "No output.", spinner, Retry result. |
| PAR-126 | done | Non-shell calls >12 rows show 8 + "… +N more lines" until expanded; shell always full. |
| PAR-127 | done | `tool_result.images` after the message text, gated on `experimental.images`. |
| PAR-128 | done | Notice pill (info icon, colour from `msg.color`, 3 lines) → "System notice" + markdown + Copy / More…; dedupe by `streamSeq`/text (foundation). |
| PAR-129 | done | Unscoped/open-chat `error` → "✗ msg" notice row in the transcript (toast without an open chat); `queue_notice` → "✗ msg" row (+ media's toast). |
| PAR-130/131/133 | done | provider notices shown; "Compaction finished" divider; `[Context:` plain dim. |
| PAR-132 | done | "System Instructions" accent box, dim, collapsible, hidden when empty, Copy/Open. |
| PAR-134 | done | Last 128 blocks + "128-block preview · Open all N blocks" (the end of a long turn stays visible), 128 markdown pieces, >24,000-char pieces preview 8,000 + "Read full paragraph (N characters)", table cells ≤2,000. |
| PAR-135 | done | Headings 1.4/1.2/1.05, quotes, nested lists, ☑/☐, code spans 8%, links, fences (unfinished while streaming), Dynamic-Type scaled. |
| PAR-136 | done | Header "TS"/"CODE" + 44pt **Wrap/No wrap**, **Open**, **Copy** (complete source past the 8,000-char preview, with the note). |
| PAR-137 | done | Exact TUI palette (#c792ea, #c3e88d, #5f6978, #f78c6c, #89ddff, #82aaff, #b4b4b4; diff +/−/@@); added C#. |
| PAR-138 | done | Grid scrolling both ways, sticky header (selection background), alignment, 160/136/124 columns, ≤12 columns, 360 max height >10 rows, "Open full response", "Markdown table". |
| PAR-139 | done | KaTeX with the currency guard (foundation); copying a selection containing math yields `$…$`/`$$…$$` source; "Copy LaTeX" on display math; bad TeX falls back. |
| PAR-140 | done | web links → `shell.openURL`; local/`file://` links → PAR-338. |
| PAR-141 | done | Native selection; only the growing block's HTML changes while streaming; selection pauses follow (e2e). |
| PAR-142 | done | Tap a user bubble or an assistant's metadata line → Copy message, Edit sent message… (media's rewind), Share, Read in full; extension point `registerMessageAction`. Long-press on text stays native selection. |
| PAR-143 | done | Media's `QueuedRow` (actions) uses `ui/chat/queue-labels.ts`: TUI labels ("queued: steer / next turn / message end / at 14:05 / after … / after folder … / global idle") and 4-group FIFO order. |
| PAR-144 | done | Compacting spinner + clock, yellow connection/usage wait with clock, "⟳ msg — retrying in Ns (a/m)…" / "retrying at HH:MM". |
| PAR-145 | done | "No messages", ≥160pt centred. |
| PAR-146 | done | Priority toolStyle/bashStyles → registry → external styles → theme `tool`; styles cached in `cache/daemon` (foundation). |
| PAR-147 | done | "subagent: <full prompt>"; "Open subagent conversation" when the result's `conversation_id` is a known chat. |

## §7 Streaming

| ID | Status | Evidence / notes |
|---|---|---|
| PAR-148–155, 157–160, 162 | done (foundation) | reducer + fixture-replay tests; e2e streaming stability (0 px through chunks, injected turn, completion). |
| PAR-156 | done | Reasons handled by the reducer; `suspended` marks the turn (warning-coloured footer). |
| PAR-161 | done | Local notices go to the tail while streaming (`local_notice`); error-class notices split (foundation). |
| PAR-163 | no | P2 (durable-sleep clocks). |
| PAR-164 | done | Rows are memoised; content-only updates re-render one row; streaming does no scroll correction when not following. |

## §8 Scroll, viewport & keyboard

| ID | Status | Evidence / notes |
|---|---|---|
| PAR-165/166/174 | done | Hidden until placed (`aria-hidden` too); e2e "chat switch never shows the previous chat or an unpositioned list". |
| PAR-167 | done | Follow resumes within 12pt (was 32); e2e. Scroll ownership is decided by the exact value we wrote, never by a frame window (that swallowed real scrolls on slow frames). |
| PAR-168 | done | Anchor conserved; shifts above it are absorbed in the top padding (no scrollTop write mid-gesture) and normalised when idle. e2e: 0 px streaming, 0.25 px prepend, 0 px keyboard. |
| PAR-169 | done | >120pt, 44×44, "Jump to latest message", cancels momentum, hidden during the initial load/paging only; e2e "jump to latest wins over momentum". |
| PAR-170 | no | P2. |
| PAR-171/172 | done | Background tap blurs; dragging down into the keyboard dismisses it. |
| PAR-173 | done | e2e "keyboard show/hide keeps the tail and the reading anchor". |
| PAR-175/176 | — | composer agent. Shared e2e keyboard-clearance flake fixed (measured after the transition; headless WebKit renders at ~5 fps — not an app bug). |
| PAR-177 | done | |
| PAR-178 | no | P2 (iOS default indicator). |

## §18 Search, share, export, copy & links

| ID | Status | Evidence / notes |
|---|---|---|
| PAR-331 | done | Menu → Find in chat: 180 ms debounce, case+diacritic-insensitive, ≤500, previews 80 before / ≤350, role label, the loaded-history note; tap closes, reveals, pauses follow. Unit + e2e. |
| PAR-332 | done | `openReader`: tall sheet, Done, Copy full text, Share, selectable mono text (text-size), Find "i/N"/"No matches", prev/next, 150 ms, ≤500, current match highlighted + scrolled (CSS Highlight API; selection fallback). The ops reader delegates here (one reader app-wide). |
| PAR-333 | done | Export loaded transcript ("ROLE\ntext", hidden notices excluded) in the shareable reader, built after the menu closes. |
| PAR-334/335/337 | done | Copy link (disabled for drafts); copy = selection haptic + toast; share via `share.present`. |
| PAR-336 | — | `/convo` (composer/commands). |
| PAR-338 | done | Local file links → `resolve_file_link` sheet: path, kind, size, "Copy path"; verified on the real daemon. Bare (unlinked) paths are not detected. |
| PAR-339 | done | "Load all & search" pages in the rest (bounded) then searches. |

## §19 Performance & feel

| ID | Status | Evidence / notes |
|---|---|---|
| PAR-341 | done | Virtualised rows: 2,000 messages mount ≤17 rows / 170 DOM nodes; 19,446 scroll steps over 422k px: avg 2.8 ms, p95 8 ms, 4 steps >16 ms, 0 px jumps (`transcript-perf`, prod build). Headless WebKit throttles rAF to ~5 fps, so the per-step main-thread cost is measured instead of fps; a device check is still worth doing. |
| PAR-342 | partial | No worker: Markdown stays on the main thread but streaming re-lexes only from the last block and finished blocks are cached; the previous render is kept until the new one exists. Long stream (18k chars at 60 Hz): worst main-thread lag 34 ms, 0 tasks >50 ms. |
| PAR-344 | done | One shared 1 s ticker for live clocks. |
| PAR-345 | done (copy) | copy = selection. Other haptics belong to their owners. |
| PAR-346 | done (foundation) | `prefers-reduced-motion`. |
| PAR-347 | partial | get_image previews LRU 80 (media's store); thumbnails decoded ≤256 px. |
| PAR-348 | done | ≤10 transcripts in memory (foundation) + bounded DOM; very large content previews into the reader. |
| PAR-349 | done | One render per frame for the live tail; no measurement of every row; no per-token scroll correction. |
| PAR-350 | partial | Disclosure 0.24 s; others belong to their owners. |

## §21 Accessibility

| ID | Status | Evidence / notes |
|---|---|---|
| PAR-360 | done / partial | Settings › Text & transcript: 9 steps (×0.82 … ×2.25 "Accessibility 3") → `--text-scale`; transcript, markdown, reader, header, sheets, settings scale; header rail grows at large sizes. Sidebar rows are fixed-height (virtualised), so their text is capped at ×1.24 — the sidebar agent would need to scale `ROW_H` for accessibility sizes. Composer sizing left to the composer agent. iOS gives WKWebView no Dynamic Type signal, hence the setting. |
| PAR-361 | done (transcript) | All transcript controls ≥44pt (tool rows, disclosures, notices, code/table/math actions, metadata line, links rows). |
| PAR-362 | partial | Jump "Jump to latest message"; full metadata label; file chip hint; tool rows `aria-expanded`; equations/tables/tasks. Composer/sidebar labels belong to their owners. |
| PAR-363 | partial | Visual order; hidden from accessibility until placed. No custom three-finger page announcements. |
| PAR-364 | no | P2. |
| PAR-365 | done | "Markdown table", "Equation: <latex>", "Completed task"/"Incomplete task". |
