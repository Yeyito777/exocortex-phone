# Parity status — `ops` (feat/ops)

Scope: §14 accounts/usage, §15 goals/Chrono/tasks/BTW/instructions, §16
notifications, the remaining §17 settings items and §20 update history /
diagnostics. Code: `src/state/ops/`, `src/ui/ops/`. Tests:
`test/ops-logic.test.ts` (pure), `test/ops-flows.test.ts` (App on FakeBridge),
`e2e/ops.ts` (WebKit iPhone 13 vs the real daemon; `--live` uses a Haiku chat in
this checkout's own `phone-app-test` folder). Screenshots: `.artifacts/ops/`.

| ID | Status | Evidence / notes |
|---|---|---|
| PAR-285 | done | Settings › Usage limits + Usage sheet: per provider, 5-hour/Weekly "N% remaining", 3pt bar, accent/warning ≤20%/error 0, the three reset lines, LAST KNOWN (>300 s) / OFFLINE · LAST KNOWN, 60 s refresh, Available resets + next credit expiry, both empty states. Last known usage is cached (`cache/usage`) for cold start. `usage-view.ts`, tests "usage view", e2e "settings: usage limits". |
| PAR-286 | done | Combined capacity: "140/200% remaining", bars scaled to capacity, two soonest account resets ("Resets in 1h20m · 3h05m"). Shows remaining (old-app convention) rather than used. |
| PAR-287 | partial | `UsageChip` (5h + weekly mini bars; opens Accounts when several accounts, else Usage). Floats in the chat chips when the chat's provider is at ≤20% of a window; the chat menu's "Accounts & usage" row always shows the numbers. Not placed permanently in the sidebar header (sidebar agent owns it) — drop `<UsageChip provider=…/>` into the sidebar TopBar if wanted. |
| PAR-288 | done | `openAccounts`: opens at once with the last snapshot or "Loading accounts…" when several accounts are known, else asks first and shows the hint without flashing a card. `accounts {watch:true, convId}` on open, `{watch:false}` on close/background, re-watch on foreground and reconnect. Tests "accounts watch lifecycle"; e2e "accounts screen". |
| PAR-289 | done | Rows: state dot + text for ready/limited/blocked/signed_out/not_subscription/unchecked, per-account 5-hour/Weekly cells, bold accent current account, "new work" tag; remote conversations listed but disabled. |
| PAR-290 | done | Notes: near-limit routing, every account near a limit, no account can take new work (warning), sign-in commands, /proxy remote connecting/down/cannot serve. |
| PAR-291 | done | OpenAI rows: green dot on current, email (censored with PAR-294) / displayName / "account N", usage only on current. |
| PAR-292 | partial | Display-only by scope: available resets + expiry shown, `usage_reset_result` messages rendered; `/usage reset` explains it is not used from the phone (consuming a credit is not reversible). |
| PAR-293 | no | Out of scope (never add/remove accounts or log in/out against the real daemon). |
| PAR-294 | done | Settings › Privacy & diagnostics "Hide sensitive info" + `/hide [on|off]` censor emails (`j***@domain`) in Accounts. |
| PAR-295 | done | `/tokens` + Usage › Token statistics: today/lifetime totals, est. cost, 26-week daily heatmap (tap a day), Models/Providers/Sources breakdowns with cost. e2e "token statistics". |
| PAR-296 | no | P2, model label is in the chat header (not touched). |
| PAR-297 | done | Goal sheet (objective, ◆/◇ status in goal purple, turns, active time of limit, reason, time left); incomplete goal is the first activity row; `goal_updated.message` shown in the Activity/Goal sheets and as a toast for the open chat. |
| PAR-298 | done | Set (objective + optional max time, `--max-turns`/flag errors), Pause, Resume, Complete, Clear (confirm). `/goal` with all TUI forms; with no conversation open it creates one via `new_conversation {goalObjective, goalMaxTimeMs}`. Tests + e2e "goal". |
| PAR-299 | done | Header chip (glyphs + "TASKS n") → Activity sheet; collapsed ≤10 rows with "▸ N more"; one repaint timer on the soonest unit boundary. |
| PAR-300 | done | Row labels/colours/fallback titles/elapsed + countdown formats exactly as the TUI; colours from the daemon registry with the TUI fallbacks; subagent glyph tinted by the child's activity. Test "activity rows". |
| PAR-301 | done | `list_tasks {convId}` details (pid, cwd, output, id) in the row's action sheet; "Stop exact task" (confirm) → `stop_task` / `task_stopped`; subagents stop with `abort` on the child. Live stop not exercised (no task of ours to stop). |
| PAR-302 | done | Subscription rows under a "Subscriptions" divider: tool label/colour, title, "<delivery> <status>". |
| PAR-303 | done | Full `/chrono` grammar (ported 1:1, tests), `/chrono list|cancel|help`; native Chrono sheet with per-row Cancel, Cancel all, and "New schedule" (Pick time: native date picker, repeat, weekdays, message or shell command; Type it: grammar with live preview). Sends ISO instant + phone IANA zone. Macro expansion of messages is not applied (composer owns the macro engine). e2e "Chrono". |
| PAR-304 | done | `formatChronoResult` identical to the TUI ("Chrono schedules (N):", "Scheduled …", "Cancelled …", empty text). |
| PAR-305 | done | `/btw <query>` / `/btw close` and "Ask aside (BTW)" in the chat menu open a tall sheet; answers use the normal block renderer, status line, error or "No answer was produced.", busy guard text, End aside → `btw_close`; dismissing keeps the aside (BTW chip reopens). e2e "BTW". |
| PAR-306 | done | Restored from `conversation_loaded.btw` / `btw_snapshot`, full turn history, events applied by session/turn (stale ignored), unconfirmed start/follow-up/close re-sent after reconnect until `btw_mutation_settled`. Tests "BTW". |
| PAR-307 | partial | Read-only by scope: System prompt sheet shows this chat's instructions; no "Save instructions". |
| PAR-308 | done | `get_system_prompt {convId}` → reader (Copy full text, Share); `/system`. e2e "system prompt". |
| PAR-309 | done | Tapping a subagent row opens the child conversation; its ⋯ button offers Stop. |
| PAR-310 | done | Opt-in toggle (default off); enabling calls `notifications.request`; denied → "Notifications are disabled in iPhone Settings." |
| PAR-311 | done | Any conversation: summary streaming→idle, no stop reason, no queue, no Chrono sleep, not `notificationsMuted`. Tests "completion rule" + flows. |
| PAR-312 | done | Suppressed only when that chat is on the Chat page with the app active; otherwise posted (also in-app for other chats). |
| PAR-313 | done | Title = conversation title ("New chat" while the daemon title is pending), body = first line of the final response (local transcript, else a `load_conversation {turns:1}` that never reaches a store, then `unsubscribe`), threadId + data.convId. e2e: posted `{"title":"ok reply title","body":"done",…}`. |
| PAR-314 | done | `notifications.tapped` and `hello.launch.notificationTap` open the chat as soon as it exists (retry on sidebar updates, 2 min). e2e tap via `/__dev/event`. |
| PAR-315 | done | ≤1 per conversation per 5 s. |
| PAR-316 | done | Existing `openConversation` removes by threadId (kept). |
| PAR-317 | done | Badge = unread non-muted conversations (`notifications.setBadge`, debounced). |
| PAR-318 | done | `shell.setBackgroundWork {active}` while the open chat streams or (notifications on) any non-muted chat streams; flush on background (existing). |
| PAR-319 | partial | `push.register` feature-detected after permission, token stored (`push/token`) and shown (copyable) in Settings; relay design in `docs/PUSH.md` (not implemented). |
| PAR-324 | done | Notifications section: toggle + honest delivery footer + push token row. |
| PAR-325 | done | Connection card: 3pt rail, 7pt dot (success + glow / warning hollow), CONNECTED or state label, "host · secure SSH" or the error, Reconnect when disconnected, latency, link to diagnostics. |
| PAR-326 | done | Local storage section (replaces main's "Drafts" section): protection text, draft load state with "Retry protected draft storage", "Clear cached chats" (confirm). |
| PAR-327 | done | SSH (account, port, forward target, direct-tcpip) and Security (pinned Ed25519 + fingerprint, Keychain identity, Copy public key with selection haptic + toast, Share public key). |
| PAR-328 | done | About (shell version/build, bundle version/source, built-in version, device, bridge) and App updates (state, last check, Check now, Apply, Rollback with confirm, Update history). |
| PAR-329 | partial | Hide-sensitive toggle done; the token-count diagnostics toggle belongs to transcript footers (PAR-116, not in this branch). |
| PAR-330 | partial | New rows follow the plain full-bleed style (≥44pt, hairlines); the built-in rows' styling was left to its owner. |
| PAR-356 | done | Version, Check now and Rollback in Settings + Update history sheet. |
| §20 history | done | Update history sheet: running/staged, bundles on the phone (`updates.list`), local boot history (`diag/boots`, rollbacks marked), published releases with notes from the update server (`GET /v1/releases` over a raw SSH channel). |
| §20 diagnostics | done | Diagnostics sheet: daemon status, round trip, handshakes/reconnects, last daemon error, SSH state/attempt/retry, SSH connects/drops since launch, last SSH error + recent transitions, network, recent `shell.log` warnings/errors (persisted, expandable data, Copy all, Clear), this device's update-server reports. e2e "diagnostics sheet". |
