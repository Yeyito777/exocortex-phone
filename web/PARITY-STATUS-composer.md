# Parity status: composer (§9 composer & input, §10 commands/macros/syntax, §13 model/effort/speed/defaults)

Branch `feat/composer`. Evidence: `bun test` (`test/commands.test.ts`, `test/composer-flows.test.ts`, `test/app-flows.test.ts`),
`bun e2e/composer.ts [--live] [--themes]` (Playwright WebKit, iPhone 13, real daemon; screenshots in `.artifacts/composer/`).

| ID | Status | Evidence / notes |
|---|---|---|
| PAR-179 | done | `composer/composer.css`: 26px island, surface fill, 45% hairline, 4px padding, ≥52px, 12px margins. e2e checks that focus doesn't change the island's height (53px both ways). |
| PAR-180 | done | Leading slot ("+"), editor, Send or idle-trailing slot (mic), Stop while streaming. Media controls plug in through `composer/slots.ts`. |
| PAR-181 | done | `composer/Editor.tsx`: 17px mono, "Message" placeholder at 35%, accent caret, grows to 6 lines then scrolls, Return is a newline, IME-safe, native undo. Autocorrect/autocapitalise are off for "/". e2e: 16 numbered lines, caret overflow 0px, manual scroll not fought. Dynamic Type isn't applicable in the web view (fixed 17px). |
| PAR-182 | done | Light haptic at 0.8 on focus. |
| PAR-183 | done | 34px capsule in a 44px target. Queue icon on a warning fill opens "Deliver message" (Next turn / Steer now on non-Anthropic; Message end), and the choice is rechecked on confirm. Run capsule for commands, spinner while submitting, aria labels. |
| PAR-184 | done | Enabled when there is content (text or an extension's contentCount), nothing in flight, the extension isn't busy, and the daemon is ready. A command also needs zero attachments. |
| PAR-185 | done | Failed send/queue/new chat restores the typed (unexpanded) text into the originating draft (`\n` first if it changed) and shows the error there (`App.failSend`). Test: "macros expand … failed send restores". |
| PAR-186 | done | Single error label above the island, animated in. Order: composer error, then extension errors (attachments, voice). The picker is anchored above it (e2e asserts no overlap). |
| PAR-187 | done | Stop in the error colour with a spinner while stopping; no longer needs `ready`. |
| PAR-188 | done | Main's protected `DraftStore` (P0 pass, kept in the merge): 500ms debounce, pagehide/background flush, an unreadable store is never overwritten, Retry in Settings → Drafts. Draft model overrides use the same `draft.<folder|root>` storage ids (`draftcfg/…`). |
| PAR-189 | done | Send/command failures restore into and label their origin draft (`SendOrigin`); toast only if the user is elsewhere. |
| PAR-190 | done | Header "…" → "Discard unsent draft" with confirmation. Disabled while submitting or when empty; extensions clear their part via `discard`. |
| PAR-191 | done | 12 MB text budget in the composer. The attachments part is media's (`opts.deliver`). |
| PAR-192 | done | Nothing is created until the first send; only explicit overrides go on the wire; overrides are cleared once applied. |
| PAR-193 | done | `submitPrompt` refuses images (`imageCount` / `images`) on a model with `supportsImages: false`. Test: "vision check". |
| PAR-194 | no | P2, needs the auth/login flow (accounts are another agent's). |
| PAR-195 | done | `state/prewarm.ts`: OpenAI only, once per 30s per conv/model/effort/speed. A draft reserves a conversation id that its first send uses. Unit test. |
| PAR-196 | done | One textarea per draft, uncontrolled, never unmounted (rows are hidden, not removed). |
| PAR-197 | done | Send disabled until `ready`; the header says Connecting…/Syncing…. |
| PAR-198 | done | `composer/Picker.tsx`: open conditions (focused, chat page, row not replaced, no IME, collapsed selection, not dismissed). Commands only at the leading position, macros anywhere. Tabs with counts, height min(space−12, 240, desired), hidden under 88, 6px above the island, ≥44px rows, ✕ keeps the keyboard, taps outside pass through. e2e checked. |
| PAR-199 | done | Inserts only via undoable `execCommand("insertText")`. Caret/UTF-16/emoji safe, trailing space, focus kept; closes when nothing follows; exact match stays. e2e and unit tests. |
| PAR-200 | done | Dynamic args: /model providers→models; /default-model current/reset/p→m→effort→speed (only the typed branch); /effort for the model; /fast /ultrafast on/off; /theme; /goal; /trim; /instructions clear; /chrono list/cancel <id>/every; /queue targets. `/tool install|uninstall` come from the macro catalog (installed tools from macroEnvironment). |
| PAR-201 | done | `commands/slashsearch.ts` (TUI port): ranking, nested search, single-line shorthand on submit, /queue untouched. Tests. |
| PAR-202 | done | Hint footer: usage + "Tap Run to execute.", unknown-command warning, "Remove attachments to run a command."; hidden while suggestions or an error show. |
| PAR-203 | done | `//` sends one literal slash, without macros or commands. Test. |
| PAR-204 | done | Unknown commands are rejected ("… isn't supported on phone yet…"); names with a 2nd `/` or a `.` are paths, sent as prompts. TUI-only commands get specific messages. |
| PAR-205 | done | "Slash commands cannot carry attachments…" (except bare /queue). |
| PAR-206 | done | Results (mine and ops' via its showNotice) are local system rows in the transcript (the live tail when streaming, via the reducer's `system_message`). Long or reference output (/help, /system, /model listing) opens the full reader. Drafts show the result above the composer. Errors go to the error label. |
| PAR-207 | done | `commands/macros.ts`: TUI regex, longest nested prefix, one right-to-left pass, trailing words kept. Applied to sends, queued sends, /queue, /chrono messages. URLs/paths untouched. Tests. Voice-inserted text goes through the same send path. |
| PAR-208 | done | `tools/sync-macros.ts` (run by `scripts/sync-protocol.sh`) evaluates `tui/src/macros.ts` with sentinel paths into `macros.generated.ts`. Runtime fill comes from `macroEnvironment`, else `<daemon-…>` placeholders plus the resolve prefix. |
| PAR-209 | done | `commands/inline.ts` (TUI port): validated in order on a simulated selection, all or nothing, stripped, then set_model → set_effort → set_fast_mode. Modifiers alone don't send. Tests, plus e2e --live. |
| PAR-210 | done | A mirror behind a transparent-text textarea paints valid commands/macros/args (+ shorthands) in the TUI command colour per theme. e2e. |
| PAR-211 | done | Guards: "Stop generation before using X.", "X needs an existing conversation.", "Usage: X", syncing. |
| PAR-212 | done | /help → reader with commands (usage) and macros. |
| PAR-213 | done | /new → fresh draft in the current folder, stays on Chat. |
| PAR-214 | done | /model: listing, provider view, catalog/custom validation, Daybreak, refused while streaming, notice with effort/fast change, chat-only and context warnings. A draft edits overrides. |
| PAR-215 | done | /default-model show/reset (aliases)/current/`<p> <m> [effort] [speed]` (incl. p/m and DeepSeek aliases). Validated; saved through the correlated defaults request. Tests on FakeBridge only (never run against the real daemon). |
| PAR-216 | done | /effort set, or a listing with current/default/descriptions. |
| PAR-217 | done | /fast, /ultrafast toggles; refused when unsupported. |
| PAR-218 | done | /rename keeps the mark prefix, optimistic with rollback; empty title runs generate_title. e2e --live. |
| PAR-219/220 | done | /replay, /compact (fallback registrations; media's own replace them). `/compact /queue …` defers via queue_message `command`. |
| PAR-221 | done | /trim with help text and guards. |
| PAR-222 | done | /goal: ops' registration (merged) replaces my fallback, keeping my picker args (pause/resume/complete/clear/max-time). Mine also creates a chat via goalObjective when none is open. |
| PAR-223 | done | /chrono: ops' registration (merged) with my list/cancel <id>/every completion. A TUI parse port is also kept in commands/chrono.ts. |
| PAR-224 | done (ops) | /btw comes from ops (merged from main); not registered here. |
| PAR-225 | done | /instructions show/set/clear; without a chat, creates one first. |
| PAR-226 | done | /system → get_system_prompt → reader. e2e --live. |
| PAR-227 | done | Bare /queue shows usage; inline /queue [target] → global-idle queue_message (conversation, 📁 folder or delay). Tests. |
| PAR-228 | done | /usage summary; /usage reset → consume_usage_reset (never run against the real daemon). |
| PAR-229 | done / P2 no | /accounts: ops' Accounts screen (mine is a fallback). /account, /login, /logout reply "not supported on phone yet" (P2). |
| PAR-230 | done (ops) | /tokens from ops. |
| PAR-231 | partial | /time and /convo here, /hide from ops. /diagnostics (P2) not done. |
| PAR-232 | done | /theme show/set. |
| PAR-233 | done | /stop; /ping shows the daemon round trip; `/ping notif|off` maps to finish notifications. |
| PAR-234 | no | P2 /proxy. |
| PAR-235 | done | `state/paths.ts`: list_path_directory cache (fresh 15s, stale 5min, 8s expiry, dirs first, dotfiles only for "."). Picker "Files". e2e against whale. |
| PAR-236 | done | Inline modifier shorthand (longest run that resolves; stops at prose). Tests. |
| PAR-275 | done | `state/models.ts` catalog helpers (efforts, default, fast/ultrafast support, custom models, Daybreak). |
| PAR-276 | done | `ui/chat/generation/GenerationSheet.tsx` (title tap): provider/model/effort pickers (native wheels), speed segments, normalisation rules. Unknown values stay visible. Apply is disabled while streaming/busy/offline/empty. |
| PAR-277 | done | `state/generation.ts`: sparse overrides persisted under `draftcfg/<id>` with schemaVersion 2; "Use daemon defaults for this draft"; legacy Astra/High/Standard migrates to inherit. Tests. |
| PAR-278 | done | Defaults are display-only (inspector, Settings, /default-model). set/reset are confirmed only by a `conversation_defaults` with our reqId (acks and broadcasts ignored), never sent offline. Matching overrides clear only if the draft is unchanged. Tests (FakeBridge only). |
| PAR-279 | done | Header subtitle shows the catalog label (else the raw id), effort and fast; "Working · model" while streaming. |
| PAR-280 | done | Draft changes are local until the first send. Test. |
| PAR-281 | partial | Inspector Activity shows "Context N / Max M" (en-US, "?"). Not reset to unknown on a model change; the transcript reducer owns contextTokens. |
| PAR-282 | partial | Delegation / legacy toggles for drafts (sent on new_conversation); not offered for existing chats. |
| PAR-283 | done | Daybreak validation messages for /model, inline /model, /default-model. |
| PAR-284 | done | Existing `conversation_created` handling patches the sidebar row. |

Native-shell needs: none.
