# QA report: integration of ops, media, sidebar, composer and transcript

Branch `feat/qa`, based on `main` at 5a020a4 (the five merged feature branches).
The work was done on the Mac against the real daemon through the dev bridge.
It followed AGENTS.md: mutations only inside this checkout's `phone-app-test` folder, using `claude-haiku-5-5`.
The remaining issues it listed were then fixed by the polish pass on `feat/polish` (next section).
Everything the suites created is deleted: `bun e2e/cleanup.ts --yes` reported 62 conversations plus the folder, and a dry run afterwards reports none.

## Polish pass (`feat/polish`)

Based on `main` at 2766f09. Done on the Mac against the real daemon through the dev bridge (port 5371), following AGENTS.md. Mutations stayed inside this checkout's `phone-app-test` folder with `claude-haiku-5-5`. `bun e2e/cleanup.ts --yes` deleted 14 conversations and the folder; a dry run afterwards reports none.

### What changed

1. **Touch targets.** Every control is at least 44×44 pt. That includes these fixes:
   - inputs: `.find-input`, `.sbs-filter input` and `.reader-find-input`;
   - the sidebar search field (the whole bar height is the target; the box is drawn inset) and its clear button;
   - the emoji marks (a 5-column grid; nine at 38 pt did not fit one row);
   - the composer's error close (was 44×32), the settings copy buttons (were 20 pt), the chat title (42 pt);
   - segmented controls (were 36 pt with a pseudo-element);
   - the update chip, the attachment remove button (now 44×44, ending at the next chip's edge).

   The token heatmap had 182 buttons of 12 pt. It is now one surface: tap or drag across it to read a day.

   The whole app was audited, not just these. `e2e/touch-targets.ts` measures the region that actually activates each visible control with `elementFromPoint`, so pseudo-element extensions count and covered edges do not. The tour runs it on every screenshot.
2. **One button family** in `styles/base.css`:
   - `btn primary`, `btn secondary`, `btn destructive`, `btn plain`;
   - `block` makes a button share a `.btn-row` equally.

   It replaces `sbs-btn`, `sheet-btn`, `gen-primary`/`gen-secondary`, `ops-primary`, `ops-chip-btn`, `chip-btn`, `text-btn`, `ops-link` and `reader-btn`. `.danger` is gone; `.destructive` is the only destructive modifier.

   **One icon module**: `src/ui/icons.tsx`. The reader, sidebar, ops and media icon files were merged into it and the duplicates collapsed: `IconDoc` ×3 (plus `IconPrompt`), `IconShare` ×2, `IconPencil` ×2, `IconFolderSmall`, `IconEllipsis`, `IconSave`, `IconMoveUp`/`IconMoveDown` and `IconTasks`. The composer's inline warning SVG now uses `IconWarning`.
3. **Text size everywhere.**
   - Every font size multiplies by `--text-scale`. `test/text-scale.test.ts` fails on any fixed font size; the exceptions are the setting's two "A" glyphs and the boot error.
   - 16 px inputs use `max(16px, …)`.
   - Icons next to text scale with `--icon-scale` (clamped 1–1.5). This covers the composer's buttons and the topbar icons.
   - Boxes that hold text use `min-height`.
   - **Sidebar.** Rows and headers compute their height from the scale (`rowHeights`): rows are 58 px up to Default, 73 px at Extra large +1, and 107 px at Accessibility 3. `VirtualList` re-lays out when the height function changes. The old ×1.24 cap is gone.
   - **Anchored menus** widen (up to the screen) and their rows grow. **Picker** rows, header and hint grow.
   - **Dense layouts re-stack under `html.text-large`:**
     - the accounts grid (usage columns under the name);
     - the ops key/value rows (key above value);
     - theme cards (auto-fit columns);
     - the text-size row (controls wrap as one group);
     - the new-chat header.
4. **One relative-time format.** `formatAgo` in `src/ui/time.ts` matches the old app's sidebar: `RelativeDateTimeFormatter`, `.abbreviated`, `.numeric`, "now" under a minute. It gives "5 min. ago", "2 hr. ago", "3 days ago", "1 wk. ago".
   - It replaces ops' "5m ago"/"just now" and the accounts sheet's duration-plus-"ago".
   - The ops views no longer run their own intervals; they use the shared second and minute clocks.
   - `formatRelative`, `ago` and `useTicker` were removed.
5. **One connection wording.** `src/state/connection.ts` (`App.connection`) is used by:
   - the sidebar's empty state and pill;
   - the chat subtitle;
   - the model inspector;
   - the settings card.

   `App.reconnect()` is the one Retry/Reconnect action.
6. **`/rename`** (and `/rename` with no title, which generates one) goes through `sidebarActions.renameConversation`/`generateTitle`: optimistic, verified, and rolled back on failure. A new `throws` option sends the error to the composer label instead of a toast. It keeps the chat's emoji mark using the sidebar's `MARKS`; the command's own copy of the list was removed.
7. **Stop slots.** `TurnOps.stopping` holds one slot per conversation (a set). "Stop subagent" no longer occupies the open chat's slot. The Activity row shows "stopping…" while a subagent stops. The composer's Stop button reads the same state instead of keeping its own.
8. **Picker header.** It names what is being completed: Commands, Macros, Files, or the argument, e.g. "Provider" after `/model `, "Model" after `/model anthropic `, "Title" for `/rename x`, "Fast mode", "Effort". The typed prefix is shown beside it.
   - Names come from the new `SlashCommand.argNames`, or from plain `<arg>`/`[arg]` tokens of `usage`; macro arguments read "Options".
   - Before, `/model ` (with the trailing space) read "Commands".

### Evidence

| check | result |
|---|---|
| `bun test` (Mac, bun 1.3.14) | **256/256** (+7: text-scale guard ×2, relative time, connection wording, picker header ×2, per-conversation stop slots) |
| `bun run typecheck` / `bun run build` | clean / ok. Main chunk 421.7 kB / 133.3 kB gzip (was 422.9 / 133.7) |
| `e2e/run.ts` | 7/7 default, 9/9 `--live` |
| `e2e/ops.ts` | 8/8, 16/16 `--live` |
| `e2e/media.ts` | 5/5, 9/9 `--live` |
| `e2e/sidebar.ts` | 10/10 (new text-size check), 20/20 `--live` |
| `e2e/composer.ts` | 14/14, 18/18 `--live` |
| `e2e/transcript-ui.ts` | 16/16 |
| `e2e/transcript-live.ts` | 4/4, 5/5 `--live` |
| `e2e/transcript-perf.ts` | 4/4 |
| touch targets under 44 pt | **0**, across 119 default-size and 143 Accessibility 3 screenshots in all three themes (before: 199 findings on one whale default pass, mostly heatmap cells, plus the chat title and the segmented controls) |

The new sidebar check runs at Extra small, Default, XXL and Accessibility 3. At each size it scrolls a flat list of about 500 rows (search "e"), dispatching a scroll event and rendering each step. It asserts:
- no title, meta or header text is clipped by its row;
- the window follows the scroll;
- the DOM stays windowed.

| size | row | rows in DOM | worst main-thread stall |
|---|---|---|---|
| Extra small | 58 px | ≤35 | 22 ms |
| Default | 58 px | ≤35 | 18 ms |
| XXL | 73 px | ≤28 | 32 ms |
| Accessibility 3 | 107 px | ≤19 | 9 ms |

Frame spacing is not a usable measure in headless WebKit: it throttles rAF to about 2.5 fps whatever the work. The stall is measured with run.ts's 10 ms interval probe instead.

**Runs that failed first, with their causes:**
- The first default run had `run` composer geometry 6/7, `media` voice 3/5 and the sidebar text-size check failing.
  - The tour's text-size reset was not persisted before the page closed (it now flushes). The bridge's storage still held Accessibility 3, so `run` and `media` measured an XXL composer.
  - The aborted media run then left the dev bridge's fake recorder busy until the bridge was restarted.
  - The sidebar check first measured rAF spacing (see above) on a list that never scrolled: the folder tree is mostly collapsed. It now uses the flat search list and the stall probe.
- The first `sidebar --live` was 19/20: the folder-inspector save used an old selector.

All the counts in the table are re-runs on the same `src`; only e2e files changed between them.

`sidebar --live` also recorded an earlier run's clone instead of the new one when run twice without cleanup. That left one clone unrecorded; it was identified (created by this run, in our folder, 0 messages) and deleted. The script now excludes recorded ids. That last e2e fix was not re-run live.

### Walkthrough

`bun e2e/qa-tour.ts --out=polish/default` and `--text=6 --out=polish/xxl` produced 262 screenshots in `web/.artifacts/polish/`, reviewed as contact sheets in `*/grids/`. The tour gained:
- the rename and move sheets, the folder inspector, Accounts and Token statistics;
- `/model anthropic ` and the `/rename x` hint;
- the `--text` and `--out` options;
- the touch-target audit.

Found and fixed during review, all at Accessibility 3:
- anchored menu labels truncated at 244 pt;
- account usage numbers overlapping;
- ops keys running into values ("Daemon connections");
- the third theme card cut off;
- "NEW CHAT · PHONE-APP-TEST" overflowing the left edge;
- the "Run" label overflowing its capsule;
- the System prompt tabs overflowing;
- the sidebar search placeholder truncated (it is a hint, so it is capped at ×1.6);
- icons that stayed 16–22 pt beside 30 pt text.

Default size in all three themes: no regressions. Cerberus's secondary and destructive buttons look alike because its accent is red; that is the theme's palette.

### Known limits

- At Accessibility 3 in Playwright's 664 pt viewport with the keyboard up, the slash picker does not open: there are 86 pt between the header and the island, below its 88 pt minimum. On the phone's 844 pt web view there is about 250 pt.
- Long words still break inside narrow controls at Accessibility 3, e.g. "Effectiv|e prompt".

## What was checked

- **Unit tests, types and build.**
  - `bun test` and `bun run typecheck` on the Mac (bun 1.3.14).
  - `bun test` on whale (bun 1.4.2), run from a copy in `/tmp`. Nothing was committed on whale.
  - `bun run build`.
- **Every e2e suite**, in both its default and `--live` modes, in Playwright WebKit with the iPhone 13 profile: `run`, `ops`, `media`, `sidebar`, `composer`, `transcript-ui`, `transcript-live`, `transcript-perf`.
- **Cross-feature review.** I read the merged hubs: `state/app.ts`, the command registry and built-ins, ops/media commands, `submit.ts`, `ChatScreen`, `Composer`, `Sidebar`, overlay, settings sections, readers, CSS. Two read-only reviewers did a second pass. Every finding was checked against the code before I acted on it.
- **Hands-on walkthrough.** `e2e/qa-tour.ts` (new) takes 32 screenshots per theme of every screen, sheet and menu, in all three themes, plus offline and toast states. That is 98 screenshots in `web/.artifacts/qa/`, reviewed as contact sheets in `web/.artifacts/qa/grids/`.
- **The two known issues** (the Markdown lexer cliff and bundle size), measured before and after.

## Test results (final code)

| suite | default | `--live` |
|---|---|---|
| `bun test` (Mac, bun 1.3.14) | **249/249** | — |
| `bun test` (whale, bun 1.4.2) | **249/249**; `test/markdown.test.ts` 17/17 five runs in a row | — |
| `bun run typecheck` / `bun run build` | clean / ok | — |
| `e2e/run.ts` | 7/7 | 9/9 |
| `e2e/ops.ts` | 8/8 | 16/16 |
| `e2e/media.ts` | 5/5 | 9/9 (twice in a row) |
| `e2e/sidebar.ts` | 9/9 | 19/19 |
| `e2e/composer.ts` | 14/14 (twice) | 18/18 |
| `e2e/transcript-ui.ts` | 16/16 | — |
| `e2e/transcript-live.ts` | 4/4 (three times) | 5/5 |
| `e2e/transcript-perf.ts` | 4/4 | — |

The full sequential run of the final `src` (log: `.artifacts/qa/final/`) passed everything except two checks:
- `composer` picker geometry (13/14);
- `transcript-live` tool prefetch (3/4 default, 4/5 live).

Both were root-caused and fixed in their e2e scripts (dd67933) and re-run green. Only e2e files changed after that run; `src` did not.

**Baseline at 5a020a4:**
- `bun test` 247/247 on the Mac; `test/markdown.test.ts` failed on whale.
- Default e2e: `composer` 11/14 and `transcript-perf` 3/4; the rest passed.
- First `--live` run (bundle = 5a020a4 plus the Markdown and transcript fixes): `run` 8/9, `media` 7/9, `sidebar` 17/19, `composer` 16/18, `ops` 16/16, `transcript-live` 5/5.

## Fixes by area

### Known issue 1: Markdown lexer cliff (ca5c4cc)

- **Cause.** marked's `lheading` regex walks a paragraph one character per lazy iteration: `(?:.|\n(?!…))+?`. Its `paragraph` regex walks one line per iteration. JavaScriptCore's regex JIT gives up on such loops past a few thousand iterations and falls back to the interpreter. Every top-level block tries `lheading` first.
  - Measured on whale, regex alone: the `lheading` exec took 1.3 ms on 7,500 characters and 27 ms on 8,500.
  - It is the scanned length that matters, not the input length: a 2k paragraph followed by 30k of other text takes 0.3 ms.
- **Fix.** `src/markdown/linear.ts` keeps marked's tokenizers and swaps in exact per-line equivalents built from marked's own rule sources. Each regex execution scans a single line.
  - If a future marked release changes the rule shapes, the originals stay in use.
  - The test checks that the rules are recognised.
- **Output is identical.**
  - Differential tests compare 20,000 random documents rule-for-rule against marked's regexes, and 2,500 documents token-for-token.
  - Seven deliberate mutations of `linear.ts` are each caught by the tests.
- **Measurements.** `marked.lexer` on one paragraph of short lines:

  | characters | whale, before | whale, after | Mac, before | Mac, after |
  |---|---|---|---|---|
  | 7,500 | 1.93 ms | 0.33 ms | 15.4 ms | 4.5 ms |
  | 8,500 | 28.2 ms | 0.39 ms | 26.0 ms | 7.1 ms |
  | 15,000 | 68.2 ms | 0.54 ms | 39.0 ms | 11.6 ms |
  | 30,000 | 132.8 ms | 1.08 ms | 65.0 ms | 26.1 ms |
  | 60,000 | 265.8 ms | 2.21 ms | 168.8 ms | 35.3 ms |

  Mac timings were taken while e2e suites were running alongside.
- **Test.** "long line runs scale linearly" now compares 1,500 and 6,000 lines, best of five runs, with a limit of 10×. The cliff showed up as about 70×.

### Known issue 2: bundle size (363b604)

- **What is now lazy.**
  - The ops sheets: Accounts, Activity, BTW, Chrono, Diagnostics, Goal, System prompt, Tokens, Update history.
  - The image viewer, the reader, the model inspector, the sidebar sheets, Find in chat.
  - The Chrono grammar, all settings sections, the legacy-data import, and the desktop bridges (dev/fake; the phone never loads them).
- **How.** `src/ui/lazy.ts` provides `lazy()`, `openLazy()` and an idle prefetch that starts 3 s after boot. Menus, chips and commands import openers (`ui/ops/open.ts`, `ui/sidebar/open-sheets.ts`, `ui/reader/index.ts`), never the sheet modules. A failed chunk load shows one error toast.
- **Main chunk:** 550.8 kB / 174.7 kB gzip → **422.9 kB / 133.7 kB gzip**.
- **JavaScript fetched before first render:** 538 kB → 443 kB.
  - Rolldown extracts four small shared chunks: preact and signals 22 kB, plus `lazy`, `run` and `jsxRuntime` at about 3.7 kB together. They are loaded as modulepreloads.
- **Boot to first render**, measured with `.artifacts/qa/scripts/boot-bench.ts`: WebKit iPhone 13 profile, the old and new bundles interleaved, a fresh context per load, the same cached daemon state, n = 25 each.

  | | module evaluation (script fetched → evaluated) | first render, median (p90) |
  |---|---|---|
  | before | 15 ms | 95 ms (102) |
  | after | 14 ms | 94 ms (101) |

  On the Mac the difference is within noise (WebKit timers are 1 ms granular). Most of the 95 ms is hydrating over the dev bridge's WebSocket. The saving should show on the phone's slower CPU, but I did not measure it there, because that would require publishing a bundle.

### Merge defects and duplicated logic

- **Transcript completion remount (3e36643).** The live tail was rendered as a separate keyed child after the visible rows' array. On completion, Preact matched the finished history row inside the array and remounted the whole assistant row.
  - Result: a 48–54 ms main-thread block on an 18k-character answer. This was the `transcript-perf` failure.
  - With one keyed list, the element is kept and the block is 15–22 ms.
- **`/queue` had two pipelines.** Media registered its own `/queue`, which replaced the composer's modifier-aware built-in. Media's version:
  - did not expand macros or apply inline `/model`;
  - skipped the vision-model and size checks;
  - put daemon defaults on the wire and gave no "Queued:" notice;
  - broke nested `📁 parent/child` targets.

  Now:
  - there is one `/queue`, and `submit` hands every delivery to `App.deliver`, which adds attachments, so the idle queue gets documents and images too;
  - `QueueOps.queueIdle` is the only `queue_message` for `/queue`;
  - failed queues restore text and attachments into the draft.

  New tests cover durations, chats, folders, the inline form, new-chat attachments and overrides, and failure restore.
- **Shadowed fallback commands removed.** Built-in copies of `/replay`, `/compact`, `/trim`, `/system`, `/goal`, `/chrono`, `/usage` and `/accounts` were dead in production; the unit tests exercised them instead of the real commands.
  - The built-in `/replay`, `/compact` and `/trim` now use `TurnOps`. `commands/turns.tsx` is gone.
  - The ops commands use `CommandContext`, so results land in the chat the command ran in rather than whichever chat is open later.
  - They now carry the completion metadata. `/usage` no longer advertises a reset it refuses.
  - `DaemonInfoStore.usage`, a second usage store, is removed.
- **One way to create a new chat.** Five paths created conversations without a first send, each choosing the model differently. Two of them ignored the e2e model pick, which matters for AGENTS.md safety. They now share `App.newChatOverrides` and `App.createConversation`.
- **`/ping notif`** now goes through `ops.notify.setEnabled`, which asks iOS for permission. Before, it only flipped the setting.
- **`queue_notice`** was shown twice (a toast plus a row), and repeated notices were dropped because rows were deduplicated by text hash. Now each notice is its own uniquely keyed row, with a toast only when that row is off screen.
- **One reader.** There were three readers: the transcript's, ops' second reader without Find, and an ops→composer wrapper chain. The System prompt sheet now embeds `ReaderView`. `ui/reader` installs the command-result presenter itself; before, that only happened as a side effect of importing `DraftNotices`.
- **Settings.**
  - The built-in Connection, Drafts, Updates and About sections were dead: ops replaced them under the same ids. The dead copies included a Rollback with no confirmation.
  - There is one `SwitchRow`/`Toggle` and one `Field`; "New chats" now uses `Field`, keeping line breaks.
  - Section orders no longer collide: Text and Notifications both had order 15.
  - Copy and share go through `app.copy`/`shareText`.
- **Model names.** Token statistics used a second model-name formatter ("Opus 5.5") while everything else shows "Opus-5.5". The vendored formatter is now used everywhere.
- **Dead code removed**, each confirmed unused by grep:
  - 13 unused exports and the unused imports flagged by `tsc --noUnusedLocals`;
  - CSS for the removed sections and media's never-matching composer modifiers.
- **Ops.** A stopped task's "stopping…" mark is now cleared. Cancelling a schedule from Activity gives the same haptic as the Chrono sheet.

### UI consistency (3155358)

- **Stylesheet order.** `base.css` loaded after every component stylesheet, so its utilities won ties. As a result:
  - `meta error-text` rendered grey instead of red, at about 14 sites;
  - letter-spacing and spinner-size overrides were ignored.

  Base styles now load first, and shared utilities moved into `base.css`.
- **Stacking.** There is one z-index scale, `--z-chip … --z-toast`. Toasts were hidden behind the image viewer, so "Saved to Photos" was invisible.
- **Text on accent.** New `--on-accent` token: white or the app background, whichever contrasts more with the theme accent. Primary buttons and chips used `#fff` in four places and the app background in five.
  - Tonikawa's white on pink was 2.6:1 and is now 7.1:1.
  - Whale is 6.8:1; Cerberus is 5.0:1.
- **Segmented control.** There is now one, `.seg` / `.seg.fill`. Turns' `.seg` (a button) collided with ops' `.seg` (a container), since both stylesheets load globally. The model inspector uses it too.
- **Sheets.** There is one sheet rule: every sheet rides above the keyboard with the same bottom inset.
- **Snackbar.** The undo snackbar now sits above the composer in a chat instead of covering it.
- **Hard-coded colours** were replaced with theme tokens (Activity background, diagnostics badge). Find highlights use the theme's search colours.
- **Image viewer and `sheetOpen`.** `ui.sheetOpen` is now computed from the overlay stack and the image viewer. Previously, closing either one cleared the flag while the other was still open; hot updates wait on that flag.
- **Chat menu order.** Stop, model, Find, then the feature panels, then reload, export, copy link/id (now with details), discard.

### Navigation and gestures (0b22fc1, aac1cc5, 6581ec8)

- **Pager settle race.** A smooth `scrollTo` can report its start and then go quiet for longer than the 60 ms settle debounce. `settle()` then snapped the page back to where it came from. This was the `run --live` composer-geometry flake, with the island at x = 14.
- **Focused field blocked navigation.** WebKit keeps a focused input in view and cancels programmatic horizontal scrolls. With the sidebar search focused, opening a chat set the page to "chat" but the pager never moved; I reproduced this in WebKit. A field on the page being left now gives up focus, as it already did on a swipe.
- **Long press cancelled by unrelated scrolls.** The long press was cancelled by any scroll in the document. A chat streaming on the offscreen chat page kept its transcript scrolling, which cancelled every sidebar long press. Now only scrolls of the list, the pager or the window cancel it.

### e2e flakes, root-caused (df73efd, 294d370, dd67933)

- **Headless WebKit throttles rendering updates while idle.** This affected three things:
  - scroll events from the sidebar's `scrollIntoView` arrived with the next touchstart and cancelled the long press. This caused 5 of 19 `sidebar --live` failures;
  - IntersectionObserver prefetch callbacks were held back ("nothing prefetched (46 rows still waiting)");
  - sheets slid in late, so taps landed on the backdrop: only the document arrived and no photos.

  The fix is to render frames or wait for animations, not to wait longer.
- **Queued rows never held still.** They follow the streaming tail and never pass Playwright's stability check. The tap is now dispatched to the row directly, and a longer answer keeps the turn running for all the queue steps.
- **Stale selectors after the merge.**
  - The ops reader became the shared reader.
  - Media's `.bubble-files` became the transcript's `.file-chip`.
  - Message actions open from a tap on the text, not media's contextmenu. The bubble's centre can be the file chip, and with the composer focused the first tap only dismisses the keyboard.
  - `/trim` help is a transcript notice now.
  - The ops notification body is compared with the actual final response instead of the literal "done".
  - `transcript-live` skips this checkout's own test chats.

## Walkthrough notes

All 98 screenshots were reviewed. The fixes they led to are the ones above: error colour, accent contrast, segmented controls, field line breaks, snackbar placement and the toast/viewer stacking. Beyond those:
- empty, offline and toast states render correctly in all three themes;
- safe areas (`?safe=47,34`) are respected;
- the composer rides above the simulated keyboard and its picker stays above the island.

## Remaining issues

The list this report originally ended with was fixed on `feat/polish`; see "Polish pass" below. What is still open:

- **Not exercised.**
  - `bun e2e/media.ts --transcribe`, which calls daemon transcription, was not run.
  - Boot time was not measured on the phone, which would need a publish.
- **Unchanged partial items** listed in the `PARITY-STATUS-*.md` files are as their owners left them.

## Tools added

- `e2e/qa-tour.ts`: read-only screenshot walkthrough in all three themes. It opens only this checkout's `phone-app-test` chats. `--text=<step>` and `--out=<dir>` were added by the polish pass.
- `e2e/touch-targets.ts` (polish pass): the activating region of every visible control, measured with `elementFromPoint`; the tour writes `<out>/touch-targets.txt`.
- Throwaway measurement scripts, not committed, in `web/.artifacts/qa/scripts/`: `boot-bench.ts`, `chunk-sizes.ts` (bytes per module from sourcemaps), `dead-css.ts`, `unused-exports.ts`, `grid.ts` (contact sheets).
