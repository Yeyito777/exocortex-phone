# exocortex-phone / web

The hot-updatable half of the iPhone app: the entire UI, the daemon protocol
client and all state. It runs in the Swift shell's WKWebView (`exo://app/`), in
a desktop browser via the dev bridge, and in `bun test` via a fake bridge.
Read `../docs/ARCHITECTURE.md`, `../docs/BRIDGE.md` and `../AGENTS.md` first.

Stack: Vite + Preact + `@preact/signals` + TypeScript (strict), bun. No UI
libraries. `marked` for Markdown; KaTeX and highlight.js are lazy chunks.

```sh
bun install
bun run dev            # dev bridge (ssh whale) + Vite on http://127.0.0.1:5173
bun run build          # tsc + vite → dist/ (relative URLs, hashed assets, dist/bundle.json)
bun run serve:dist     # dev bridge also serving dist/ on http://127.0.0.1:5199
bun test               # unit + fixture-replay tests (no network)
bun run e2e            # Playwright WebKit, iPhone 13, against the real daemon (read-only)
bun e2e/media.ts [--transcribe] [--live]   # attachments, voice, viewer, queue, rewind, replay/compact
bun run e2e -- --live  # + one cheap send/stream and a new chat in phone-app-test
bun e2e/ops.ts [--live] [--only=<name>]  # ops screens (accounts, usage, diagnostics, updates; --live: goal/Chrono/BTW/notifications)
bun e2e/suggestion.ts      # next-message suggestion chip + attached images, no daemon (EXO_E2E_CHROMIUM=<chrome> where WebKit can't run)
bun e2e/qa-tour.ts [--text=6] [--out=dir]   # screenshot walkthrough, all screens/sheets/menus × 3 themes + touch-target audit (.artifacts/qa/)
bun e2e/turn-fold.ts [--entries=f.json]   # folded turns, notifications, live turn (PAR-402…405), no daemon (.artifacts/turn-fold/)
bun e2e/cleanup.ts --yes   # delete what e2e/fixtures created on the daemon
bun run sync-protocol  # re-vendor the daemon protocol (scripts/sync-protocol.sh)
bun run publish -- --notes "…"   # ship to the phone (scripts/publish.ts)
```

Open the dev page with an iPhone-sized window; `?safe=47,34` simulates the
notch/home-indicator insets, `?debug` enables diagnostic logs and debug
globals, `?bridge=fake` runs with no daemon at all. `window.__exoApp` is the
App root in every build (handy in Safari Web Inspector on the phone).

## Data flow

```
 native shell ──events──▶ bridge/ ──channel.lines──▶ daemon/client.ts ──Event[]──▶ state/app.ts handleEvent
   (WKWebView)  ◀─calls──         ◀──channel.write──   (reqId, handshake,            │ routes to stores:
                                                          reconnect, liveness)       ├─ sidebar.ts      (conversations, folders, queue, activity)
                                                                                     ├─ transcripts.ts  → transcript/reducer.ts (pure)
                                                                                     ├─ daemon-info.ts  (tools, providers, defaults, usage)
 ui/ components ◀── signals (fine-grained) ─────────────────────────────────────────┘  ui.ts / drafts.ts / settings.ts / updates.ts
      │ user actions
      └──▶ App methods (openConversation, submit, loadOlder, abort, …) ──▶ client.request(...)
 persist.ts ⇄ bridge storage.* (sidebar/transcript caches, drafts, ui state, settings)
```

* **Boot** (`src/main.tsx`): detect bridge → `shell.hello` → `App.hydrate()`
  (one `storage.getMany`: settings, ui, sidebar cache, daemon cache, the open
  chat's transcript) → first render → `shell.ready` → `App.start()` (daemon
  connection, update watcher, cache warm-up). The reload after a hot update
  lands on the same page, chat and scroll anchor.
* **Connection** (`daemon/client.ts`): opens a `lines` channel to
  `127.0.0.1:46281`, sends `client_capabilities`, runs `onConnected` hooks (the
  App sends `load_conversation` for the open chat *before* the multi-MB
  bootstrap), then `ping` (whose answer is the bootstrap: tools, usage,
  `conversations_list`, queue…). Status `ready` after `pong`. On
  `channel.closed` pending requests fail with `ConnectionLostError` and it
  reconnects (backoff 250 ms → 8 s; immediately on `ssh.state` connected).
  A silent channel is detected by an idle `ping {updateStatusOnly}` probe and
  on foreground after ≥3 s in background.
* **Transcript** (`state/transcript/`): `reduceTranscript(state, event)` is
  pure and keeps object identity of unchanged messages. Messages are keyed by
  identity (`u:<startedAt>`, `a:<startedAt>`, `#n` for repeats) so the
  optimistic echo → live tail → completed → canonical history transitions
  never remount a row. The live tail (`pending`) follows the TUI: snapshots
  (`streaming_started` blocks, `streaming_sync`, `history_updated.pendingAI`)
  reconcile chunks; injected user turns commit the visible segment early and
  completion subtracts it (`pending.committed`). History windows carry
  absolute entry/block cursors; older pages prepend and split AI entries join.
* **Rendering**: the transcript re-renders the live tail at most once per frame
  (`useRafSignal`), Markdown is split per top-level block with an HTML cache so
  streaming only touches the growing block, and a growing text is re-lexed only
  from its last block. Rows are virtualised (a window of ~2.5 viewports around
  the visible area; padding/spacer from measured heights or `estimate.ts`).
  Scroll anchoring is manual (WebKit has no CSS scroll anchoring): shifts above
  the reader's anchor are absorbed in the top padding during gestures (no
  scrollTop write, so momentum survives) and normalised when idle; see the
  header comment of `ui/chat/Transcript.tsx` for the rules.

## Module map

| path | what |
|---|---|
| `src/main.tsx` | boot, error forwarding (`shell.log` error), gesture/keyboard plumbing |
| `src/bridge/` | `types.ts` Bridge contract (BRIDGE.md v1), `native.ts`, `dev.ts`, `fake.ts`, `base.ts` (event fan-out), `methods.ts` (v1 list), `index.ts` `detectBridge()` |
| `src/daemon/protocol/` | **generated** by `scripts/sync-protocol.sh` — never edit |
| `src/daemon/types.ts` | hand-written re-exports + helpers (`EventOf<T>`, …) |
| `src/daemon/client.ts` | `DaemonClient`: channel, handshake, `request()` (reqId, timeouts, `accept`, `resolveOn`), reconnect, liveness |
| `src/state/app.ts` | `App` root: owns stores, routes events (`handleEvent`), user actions |
| `src/state/sidebar.ts` | authoritative + displayed (optimistic) conversation/folder maps, tree and search rows, activity + folder aggregation, queue |
| `src/state/sidebar-model.ts` | pure sidebar rules: titles/emoji marks, TUI activity semantics, daemon placement (move projection, pin order) |
| `src/state/sidebar-pending.ts` | optimistic sidebar edits projected over authoritative updates until shown/answered (10 s TTL) |
| `src/state/sidebar-actions.ts` | `App.sidebarActions`: verified sidebar mutations (pin/mark/mute/rename/clone/title, folders, moves, bulk, delete + undo/redo, folder instructions), multi-select, snackbar, reveal, deep links |
| `src/state/transcript/model.ts` | display model (`Msg`, `PendingAI`, windows), identity keys, block helpers |
| `src/state/transcript/reducer.ts` | pure transcript reducer (daemon events + local actions) |
| `src/state/transcripts.ts` | per-conversation `TranscriptStore` (signals, tool outputs), LRU, on-device cache |
| `src/state/{drafts,settings,ui,updates,daemon-info,images,persist}.ts` | drafts (debounced), settings, navigation/anchors/toasts, hot-update policy, bootstrap data, `get_image` previews, storage wrapper |
| `src/state/suggestions.ts`, `src/ui/chat/composer/suggestion.tsx` | next-message suggestions (PAR-401): per-chat store and the tap-to-use chip above the composer |
| `src/state/connection.ts` | the one wording of the SSH + daemon connection state (`App.connection`; `App.reconnect()` is the one Retry) |
| `src/state/{models,generation,composer,paths,prewarm}.ts` | model catalog helpers; per-chat selection + sparse draft overrides + daemon defaults (reqId-correlated); composer errors/draft notices; remote path completion cache; OpenAI prewarm |
| `src/commands/` | `registry.ts` (slash commands), `builtin/` (model/effort/speed/defaults; conversation commands incl. /queue /replay /compact /trim; info commands), `submit.ts` (the composer submission pipeline → `App.deliver`), `run.ts` (command context, result notices), `syntax.ts` (caret completion context, `//`, invocations, highlight spans), `slashsearch.ts` (TUI fuzzy search + shorthands), `inline.ts` (inline `/model /effort /fast /ultrafast /queue`), `macros.ts` + **generated** `macros.generated.ts` (TUI macro catalog), `queuetargets.ts` |
| `src/state/{attachments,voice}.ts` | composer attachments per draft (+ menu imports, document envelopes), voice recording/transcription with preserved recordings |
| `src/state/{queue-ops,turns}.ts` | queue remove/edit/move/pull-back and the idle queue (`queueIdle`, the one `queue_message` for `/queue`); stop, fingerprinted rewind, replay, compact, trim |
| `src/ui/media/` | composer media slots (`ComposerMedia.tsx`, `extension.tsx`), full-screen image viewer (`ImageViewer.tsx`: host + `openImageViewer`; `Viewer.tsx` lazy) |
| `src/ui/turns/` | queued rows + queue editor, "Edit sent message" sheet and the Edit… picker |
| `src/markdown/` | `render.ts` (marked + math + escaping, per-block cache), `linear.ts` (linear-time `lheading`/`paragraph` rules: JSC's regex JIT gives up on marked's on long paragraphs), `lazy.ts` (KaTeX/hljs loaders), `highlight-langs.ts` |
| `src/theme/` | exact Whale/Cerberus/Tonikawa palettes → CSS vars, `shell.setAppearance` |
| `src/ui/Root.tsx`, `Pager.tsx` | three pages (settings \| sidebar \| chat) on native scroll-snap, update chip, toasts |
| `src/ui/sidebar/` | `Sidebar` page, `rows.tsx`, `press.ts` (long-press timing), `interaction.ts` + `MenuHost.tsx` (anchored cut-out menu, drag-to-move/reorder, edge auto-scroll), `menus.tsx`, `sheets.tsx` (lazy; prompts, rename + marks, move picker, folder inspector — open through `open-sheets.ts`), `Snackbar` (undo; above the composer in a chat); row heights scale with the text size (`rowHeights`) |
| `src/ui/chat/` | `ChatScreen` (header), `Transcript` (virtualised scroll/anchoring/paging, tool-output prefetch), `messages.tsx` (rows: user bubble + file chips, assistant, system pills, instructions), `metadata.ts` (TUI footer + segment aggregation), `blocks.tsx` (block renderer registry, tool rows, images), `tools/` (TUI tool titles/colours: ported `toolstyles`/`bashsegments`/`toolcalllogical`), `interactions.ts` (link/code/math clicks, LaTeX copy), `message-actions.ts`, `search.tsx` (Find in chat, lazy), `chat-menu.tsx` (Find/Export/Copy link), `filelinks.tsx` (`resolve_file_link` sheet), `fileenvelope.ts`, `plaintext.ts` (copy/export text), `queue-labels.ts`, `Composer` (+ `composer/`: `Editor`, `Picker`, `slots.ts`, `DraftNotices`, settings section), `generation/` (model/effort/speed inspector; the sheet is lazy) |
| `src/ui/reader/` | the full-text reader: `index.ts` (`openReader({ title, text })`, `shareText`, `findMatches`, installs the command-result presenter) and the lazy `Reader.tsx` sheet (Find i/N, Copy full text, Share; `ReaderView` embeds it) used by every "Open"/"Read full" |
| `src/ui/a11y/` | text size (Dynamic Type substitute: `--text-scale`, `useTextScale()` for layout computed in JS, settings section "Text & transcript") |
| `src/ui/icons.tsx` | the one icon set (24×24 stroke, currentColor) |
| `src/ui/time.ts` | `formatAgo` (the one relative-time format: "now", "5 min. ago", "2 hr. ago" — the old app's sidebar) and the shared clocks (`useSecondTick`, `useMinuteTick`) |
| `src/ui/settings/` | settings page, `registry.ts` (section registry), `all.ts` (every section module — one lazy chunk loaded when the page is approached), `sections.tsx` (`Field`, `SwitchRow`, `Toggle`, Appearance) |
| `src/ui/overlay/` | sheets (`tall` sheets lay out their own scroll + footer; sheets ride above the keyboard), action sheets, confirmations |
| `src/state/ops/` | `App.ops`: accounts watch + usage cache (`stores.ts`), BTW panels + mutation replay (`btw.ts`), completion notifications / taps / badge / background grace / push token (`notify.ts`), diagnostics log + boot history (`diagnostics.ts`), update-server queries over a raw channel (`update-server.ts`), and pure view models (`accounts-view.ts`, `usage-view.ts`, `activity.ts`, `chrono.ts` grammar, `time.ts`) |
| `src/ui/ops/` | ops screens as lazy sheets opened through `open.ts`: Accounts, Usage (+ chip), Activity, Goal, Chrono, BTW, System prompt, Tokens, Diagnostics, Update history; their settings sections, chat-menu entries, slash commands (/goal /chrono /btw /accounts /usage /tokens /system /hide) and the floating chat chips |
| `src/ui/common/` | `TopBar` (with page rail), `VirtualList` |
| `src/ui/lazy.ts` | lazy chunks for rarely used screens: `lazy(() => import(…))`, `openLazy`, idle prefetch after boot |
| `dev/bridge-server.ts` | dev bridge (ssh channels, file storage in `.dev-storage/`, fake updates, `/__dev/*` hooks) |
| `test/` | unit tests; `fixtures/*.ndjson` = recorded real daemon traffic (`e2e/record-fixture.ts`) |
| `e2e/` | Playwright WebKit suite, scripted daemon client, cleanup, screenshot tour, montage |

## Conventions

* **State** lives in stores as signals; components read `.value` (auto
  subscribe) and call App actions. Keep reducers pure and return the same
  object when nothing changed. Prefer one signal per independently changing
  thing over one big object.
* **Never use localStorage/IndexedDB** — persist through `app.persist`
  (`storage.*`), keys documented at the top of `src/state/persist.ts`. Keys are
  `/`-separated `[A-Za-z0-9._-]` segments (`keySegment()` sanitises ids).
* **Bridge**: check `bridge.has("method")` before calling anything newer than
  v1; unknown events are ignored by design. Fire-and-forget with `bridge.send`.
* **Daemon**: every command goes through `app.client.request()` (or `send()` for
  fire-and-forget). Many commands are answered by a correlated event (`ack`,
  `conversation_created`, …); some only by a broadcast — use `resolveOn`
  (send_message resolves on `streaming_started`/`user_message` with its
  `startedAt`). Never leave optimistic UI looking successful after a failure.
* **Safety**: the dev bridge talks to the real daemon. Follow `../AGENTS.md`
  (mutations only inside your own `phone-app-test` folder, cheapest model —
  set `app.ui.newChatModel` — and clean up).
* **Styling**: CSS next to the component (`*.css` imported by it), theme tokens
  as `var(--kebab-token)`, monospace everywhere, square corners, hairlines
  (`var(--hair)`), ≥44 px touch targets (`e2e/touch-targets.ts` measures them
  in the tour). Inputs are ≥16 px (no focus zoom).
* **Text size**: every font size is `calc(Npx * var(--text-scale))` (or a
  `--fs-*` token / em); inputs `max(16px, calc(16px * var(--text-scale)))`;
  icons next to text `calc(Npx * var(--icon-scale))`. Boxes that hold text use
  `min-height`. `test/text-scale.test.ts` fails on a fixed font size; `html.text-large`
  (scale > 1.3) is the hook for re-stacking dense layouts.
* **Buttons**: `btn primary` (the confirming action), `btn secondary`,
  `btn destructive`, `btn plain` (text-only; combine with `destructive`); `block`
  shares a `.btn-row` equally (`styles/base.css`). Rows of a list are not buttons
  of this family (`.action-item`, `.sbs-row`, `.ops-row-btn`).
* **Icons** come from `src/ui/icons.tsx` only. **Relative times** use
  `formatAgo` with `useMinuteTick()` (never a view's own interval).
  **Connection wording** comes from `app.connection`.
* **Haptics** via `app.haptic(style)`; copy via `app.copy(text)`; external links
  via `app.openExternal(url)`.

## Extension points

**Add a daemon command / feature.** Commands and events are typed from the
vendored protocol (`Command`, `Event`, `EventOf<"x">`). For a new action, add a
method on `App` (or a small store module under `src/state/` owned by `App`)
that calls `this.client.request({...}, { accept: (e) => e.type === "…" })`.
For new events, route them in `App.handleEvent` (or give the store an
`apply(e): boolean` like `SidebarStore`/`DaemonInfoStore` and call it there).
Conversation-scoped events that change the transcript belong in
`transcript/reducer.ts` (add the type to `TRANSCRIPT_EVENTS`, add a test in
`test/transcript-reducer.test.ts`). If the protocol changed upstream, run
`bun run sync-protocol` first.

**Add a block renderer.** In any module imported at startup:
```tsx
import { registerBlockRenderer } from "../ui/chat/blocks";
registerBlockRenderer("tool_call", ({ block, ctx }) => <MyToolView block={block} ctx={ctx} />);
```
`ctx` gives `app`, `store`, `convId`, a stable disclosure `key`
(`isExpanded/toggleExpanded` in `ui/chat/expansion.ts`), `live`/`growing`
flags and the paired tool `results`. Per-tool special cases can switch on
`block.toolName` inside the `tool_call` renderer.

**Add a message action.** `registerMessageAction({ id, label, order, icon?, when?(msg, ctx), run(msg, ctx) })`
(`src/ui/chat/message-actions.ts`); the menu opens from a tap on a user bubble
or an assistant's metadata line (built-ins: Copy message 10, Share 30, Read in
full 40). `transcriptControl(convId)?.reveal(key)` (`ui/chat/control.ts`)
scrolls a message into view and pauses following. Long text anywhere: `openReader({ title, text })`.

**Add a slash command.** From a module imported at startup call
`registerCommand({ name, description, usage?, argNames?, choices?, getArgs?(app), needsConversation?, isModifier?(text), rank?, run(app, args, ctx) })`
(`src/commands/registry.ts`). `choices`/`getArgs` feed the picker's nested
argument completion (`getArgs` returns lists keyed `"/name"`, `"/name arg"`, …);
the picker header names the argument from `argNames` (e.g. `["provider", "model"]`,
or a function of the words typed), else from plain `<arg>`/`[arg]` tokens of `usage`;
`ctx` gives `notice(text, { reader? })` (local transcript row, or the full
reader), `fail(msg)`, `requireConversation()`, `requireIdle()`. Throwing shows
the error in the composer's error label and restores the draft. Commands only
run from an explicit Run; completion inserts text. Built-ins register with
`{ fallback: true }`, so a feature module's plain registration replaces them
(inheriting their completion metadata) regardless of import order. Macros come
from the TUI: `bun run sync-protocol` regenerates `src/commands/macros.generated.ts`.

**Add composer controls.** `registerComposerExtension({ id, Above?, Tray?, Leading?, IdleTrailing?, ReplaceRow?, replacesRow?, contentCount?, busy?, error?, onPaste?, discard? })`
(`src/ui/chat/composer/slots.ts`): leading buttons ("+"), the control shown
instead of Send while there is no content (mic), trays inside the island,
bars above it, a row that replaces the editor while active (the editor stays
mounted), content that enables Send, busy states, errors for the single error
label (PAR-186 order) and "Discard unsent draft". Submission: `app.submit(text, opts)`
→ `submitPrompt` (`src/commands/submit.ts`) takes `attachmentCount`, `imageCount`
and an optional `deliver(convId, body, timing, images, origin)` override for
the final send.

**Add a settings section.** `registerSettingsSection({ id, title, order, Component })`
(`src/ui/settings/registry.ts`, re-exported by `sections.tsx`) from a module
listed in `src/ui/settings/all.ts` (the sections are one lazy chunk). Orders in
use: usage 5, appearance 10, text 12, new chats 14, notifications 16,
connection 20, storage 25, updates 30, privacy 80, about 90. Reuse
`Field`/`SwitchRow`/`Toggle`; new persisted settings go in `Settings` +
`DEFAULT_SETTINGS` (`src/state/settings.ts`).

**Add a rarely used screen.** Keep it out of the boot chunk: put the sheet in
its own module and open it through `openLazy(lazy(() => import("./MySheet")), (m) => m.openMySheet(…))`
(`src/ui/lazy.ts`; see `src/ui/ops/open.ts`). Menus, chips and commands import
the opener, never the sheet module. Registered chunks are prefetched in idle
time 3 s after boot.

**Add a sheet / menu.** `openActionSheet({ title, message?, actions: [{ label, detail?, icon?, destructive?, run }] })`,
`confirmAction({...})`, or a custom body with `openSheet((close) => <View onDone={close} />, { title, tall? })`
(`src/ui/overlay/overlay.tsx`). `tall: true` gives a fixed-height sheet whose
body is a flex column (use `.ops-sheet` / `.ops-scroll` from `src/ui/ops/ops.css`
for a scroll area with a pinned footer). While a sheet or the image viewer is open
`app.ui.sheetOpen` (computed) is true (hot updates wait). Long read-only text:
`openReader({ title, text })` (`src/ui/reader`). Segmented controls:
`<div class="seg [fill]"><button class="on">…</button></div>`; text on an accent
fill: `var(--on-accent)`; stacking: the `--z-*` scale in `styles/base.css`.

**Mutate the sidebar.** Go through `app.sidebarActions` (never raw sidebar
commands): it applies the daemon's placement rules optimistically, verifies the
result (most sidebar commands are silent on failure, so each is followed by a
same-reqId `ping` barrier) and rolls back with a toast (`{ throws: true }` throws
instead, for slash commands such as `/rename`). For a new one, add a method there built on
`mutate(cmd, { edit: { label, expected, answeredBy }, failure })` (`expected` =
fields per item key `c:<id>` / `f:<id>`). Open a sidebar-style
anchored menu with `openMenu({ anchor, cutout, quick?, items })`
(`src/ui/sidebar/interaction.ts`); open any conversation row from elsewhere with
`app.sidebarActions.openRow(convId, { remote })` (refreshes unknown ids, refuses
/proxy-remote rows).

**Add a conversation-menu action.** `registerChatMenuActions("my-feature", (app, convId) => [{ label, detail?, icon?, run }])`
(`src/ui/chat/menu.ts`); entries follow the built-in actions of the chat's `…` menu.

**Observe daemon events for a feature store.** `App.handleEvent` first calls
`app.ops.observe(e, prevSummary)` (`src/state/ops/index.ts`): a store returns
`true` to consume an event (its own replies, e.g. `accounts`, `btw_*`,
`chrono_result`) or `false` to only watch it (`usage_update`,
`conversation_updated`, `conversation_loaded`). Re-send state the daemon forgets
on reconnect from `Ops.onConnected(ctx)`.

**Add a page-level view / gesture.** Pages are the three children of `<Pager>`
in `ui/Root.tsx`; keep them mounted (visibility gates work, not identity).
Navigate with `app.setPage()` / `app.openConversation()`.

**Open the image viewer.** `openImageViewer({ images, index, convId })`
(`src/ui/media/ImageViewer.tsx`) takes `ImageAttachment`s (inline base64) or
`ImageRef`s (loaded via `get_image`); swipe, pinch, share and save are built in.

**Attach to a draft / restore a draft.** `app.attachments.add(draftId, items)`
(`fromMediaFile` validates bridge `MediaFile`s); `app.restoreDraft(draftId, text, attachments)`
puts text + attachments back without clobbering what is there (failed sends, rewind, pull-back).
Async work must capture the draft id when it starts and write back to that id.

**Add a native capability.** Additive per `../docs/BRIDGE.md`: add the method to
`BridgeMethods` (+ `methods.ts` if it is v1), implement it in
`dev/bridge-server.ts` and `FakeBridge`, and guard callers with `bridge.has()`.

## Testing

* `bun test` — reducer (incl. replay of recorded real streams), daemon client
  against a scripted fake daemon (handshake order, correlation, timeouts,
  reconnect, SSH drop, liveness), App flows on `FakeBridge` (cold start from
  cache, send/stream/queue/abort/failure, new chat, drafts, hot update policy),
  sidebar semantics, Markdown.
* Record new fixtures: `bun e2e/record-fixture.ts <name> "<prompt>"` (creates a
  cheap conversation in `phone-app-test`).
* `bun e2e/sidebar.ts [--live]` — sidebar: rows, search, long-press timing
  (lift 0.15 s / menu 0.6 s, measured in the page), cancel on movement, drag
  preview, header menu + select mode, perf on the real sidebar, text sizes (row
  heights, no clipping, windowed scroll frame times), themes; `--live`
  pins/marks/mutes, renames, creates/moves/drags/reorders, clones, deletes +
  undoes, edits folder instructions — only inside this checkout's
  `phone-app-test` folder. Touch gestures: `e2e/touch.ts`. Screenshots in `.artifacts/sidebar/`.
* `bun run e2e` — WebKit with Playwright's iPhone 13 profile (390×664 CSS viewport — Safari chrome excluded; the shell's web view is the full 390×844 — @3x, touch) through the dev bridge:
  sidebar, open chat, history paging with zero anchor drift, live streaming
  with a main-thread lag probe, SSH drop (`--reconnect`), new chat, hot update
  landing in place, composer geometry + caret (16 lines), themes. Screenshots in `.artifacts/`.
  `bun e2e/tour.ts` takes a screenshot tour; `bun e2e/montage.ts out.png a.png b.png`
  makes a contact sheet.

Dev bridge hooks (`curl -X POST`): `/__dev/drop` (SSH drop), `/__dev/stage?version=V[&applyImmediately=1]`
(staged update), `/__dev/keyboard?height=336` (keyboard), `/__dev/event` (any
native event, JSON body), `GET /__dev/calls` (recent bridge calls).
Media/audio stand-ins (`dev/media-stubs.ts`): `media.*` return generated test
photos and a small document; `audio.*` is a fake recorder (levels at 20 Hz,
silence WAV). `/__dev/media` (JSON `{method, result|error}`) overrides the next
call of a method, `/__dev/audio?say=…&durationMs=…` makes recordings speech
(macOS `say`) or a fixed length, `/__dev/audio-interrupt?reason=…` and
`/__dev/audio-permission?status=…` simulate the system.
