# Native ↔ web bridge (bridgeVersion 1)

The contract between the Swift shell (`ios/`) and the web bundle (`web/`). The
shell changes rarely and must be reinstalled from the Mac; the web bundle is
hot-updated. Therefore:

- **Additive only.** Never change the meaning of an existing method/event. New
  capability = new method name. Bump `bridgeVersion` only for breaking changes
  (avoid).
- **Feature-detect.** The web app must check `hello.methods` before calling
  anything not in this v1 list, and must ignore unknown event types.
- **Be generous now.** Anything plausibly needed later should exist in v1 so the
  web side can grow without a reinstall.

## Transport

### Web → native (calls)

```js
const reply = await window.webkit.messageHandlers.exo.postMessage({
  method: "storage.get",
  params: { key: "drafts/abc" },
});
```

The handler is a `WKScriptMessageHandlerWithReply` named `exo`, registered in the
page content world. Reply is the JSON-compatible result (or `null`); errors
reject the promise with a string `"<code>: <message>"` where code is one of
`unknown_method`, `bad_params`, `unavailable`, `denied`, `cancelled`,
`not_connected`, `failed`.

Calls must never block the main thread natively: long work runs off-main and
replies when done. Fire-and-forget calls (haptics, log) may be sent without
awaiting.

### Native → web (events)

Native delivers batches of events by calling

```js
window.__exoNative.dispatch(events) // events: Array<{ type: string, ...fields }>
```

using `callAsyncJavaScript` with the array passed as an argument (no string
escaping). Native **coalesces** events into one dispatch per ~8 ms (and
immediately when the batch exceeds ~256 KB) so streaming text does not cause one
bridge crossing per token. Events emitted before the page has defined
`window.__exoNative` are queued and flushed after the page calls `shell.hello`.
Order is preserved across all events.

## Loading

- App URL: `exo://app/index.html`. All bundle files are served by a
  `WKURLSchemeHandler` for scheme `exo`, host `app`, from the active bundle
  directory, with correct `Content-Type` and `Cache-Control: no-store`.
- `viewport-fit=cover`; CSS `env(safe-area-inset-*)` gives safe areas.
- The web view: opaque background set to the theme colour (no white flash),
  `scrollView.isScrollEnabled = false`, `contentInsetAdjustmentBehavior = .never`,
  bounce off, pinch zoom off, link previews off, form input accessory bar
  removed, `isInspectable = true` (Safari Web Inspector), media playback inline.
- The native shell does **not** move the web view for the keyboard. The page
  stays full-screen and receives `keyboard` events to lay itself out (CSS var).
  WebKit's own "scroll focused input into view" must be neutralised.

## Methods

Params/results are JSON objects. `?` marks optional. Binary data is base64.

### shell

| method | params | result |
|---|---|---|
| `shell.hello` | — | `Hello` (below) |
| `shell.ready` | `{ version }` | `null` — marks the running bundle healthy (watchdog), flushes queued events |
| `shell.reload` | `{ applyStaged? = true }` | `null` — reloads the web view, activating a staged bundle if any |
| `shell.log` | `{ level: "debug"\|"info"\|"warn"\|"error", message, data? }` | `null` — os_log; `warn`/`error` are also batched to the update server's report log |
| `shell.openURL` | `{ url }` | `{ opened: bool }` — external URLs open in Safari/app |
| `shell.setIdleTimerDisabled` | `{ disabled }` | `null` |
| `shell.setAppearance` | `{ backgroundColor: "#rrggbb", statusBarStyle: "light"\|"dark" }` | `null` — web view + window background, status bar |
| `shell.setBackgroundWork` | `{ active, reason? }` | `null` — while active and the app backgrounds, hold a `beginBackgroundTask` so in-flight streams can finish and notifications fire |
| `shell.getState` | — | `{ appState, network, keyboard, safeArea? }` |

```ts
type Hello = {
  bridgeVersion: 1;
  shell: { version: string; build: number };          // CFBundleShortVersionString / CFBundleVersion
  bundle: { version: string; source: "embedded" | "downloaded"; firstBoot: boolean };
  methods: string[];                                   // every supported method name
  device: { model: string; systemVersion: string; name?: string };
  appState: "active" | "inactive" | "background";
  launch: { notificationTap?: NotificationTap; url?: string; rolledBackFrom?: string };
};
```

### ssh (pinned connection + generic channels)

The shell owns one SSH connection to `yeyito@yeyito.dev:22` (pinned host key)
authenticated with the Keychain device key. It connects on launch, reconnects
with exponential backoff (0.5 s → 15 s cap, jittered), reconnects immediately on
foreground and on network path changes (`NWPathMonitor`), and uses SSH keepalives
so dead links are detected within ~10 s. Channels are OpenSSH `direct-tcpip` to
`127.0.0.1:<port>` on whale.

| method | params | result |
|---|---|---|
| `ssh.status` | — | `SSHState` |
| `ssh.connect` | — | `SSHState` — ensure connecting/connected now (resets backoff) |
| `ssh.disconnect` | — | `null` |
| `channel.open` | `{ port, framing?: "lines" \| "raw" = "lines" }` | `{ channelId }` — rejects `not_connected` if SSH is down |
| `channel.write` | `{ channelId, data, encoding?: "utf8" \| "base64" = "utf8" }` | `null` — resolves when written to the channel (back-pressure aware) |
| `channel.close` | `{ channelId }` | `null` |
| `identity.get` | — | `{ publicKey: "ssh-ed25519 … exocortex-ios", fingerprint: "SHA256:…" }` |

```ts
type SSHState = {
  state: "idle" | "connecting" | "connected" | "waiting" | "failed";
  attempt: number;
  nextRetryAt?: number;      // epoch ms while waiting
  error?: string;            // last error, human-readable
  host: string; hostKeyFingerprint: string;
  connectedAt?: number;
};
```

Events:

- `{ type: "ssh.state", ...SSHState }` on every change.
- `{ type: "channel.lines", channelId, lines: string[] }` — `framing: "lines"`:
  native splits on `\n`, drops the `\n`, decodes UTF-8 and delivers complete
  lines in order (partial trailing data is held). Lines from one coalescing
  window are delivered together. When the channel closes with partial data
  held, that data is delivered as one last line right before `channel.closed`:
  it was never terminated, so for NDJSON it is a message cut short (the daemon
  client recognises it by the close that follows, `UNPARSED_CLOSE_GRACE_MS`).
- `{ type: "channel.data", channelId, base64 }` — `framing: "raw"`.
- `{ type: "channel.closed", channelId, error? }` — always emitted once per
  channel, including when SSH drops. Web reopens after `ssh.state` connected.

### storage (durable, native-owned)

Files under Application Support (`NSFileProtectionCompleteUntilFirstUserAuthentication`),
atomic writes, survive bundle swaps. Keys are `/`-separated paths of
`[A-Za-z0-9._-]` segments. Values are strings (callers JSON-encode).
Missing keys read as null and removing them succeeds. Unreadable values and
incomplete directory listings reject the call. Failed removals also reject,
so protected drafts can wait for the next flush.

| method | params | result |
|---|---|---|
| `storage.get` | `{ key }` | `string \| null` |
| `storage.getMany` | `{ keys: string[] }` | `{ [key]: string \| null }` |
| `storage.set` | `{ key, value }` | `null` |
| `storage.setMany` | `{ entries: { [key]: string } }` | `null` |
| `storage.remove` | `{ key }` | `null` |
| `storage.list` | `{ prefix }` | `{ keys: string[] }` |
| `storage.removePrefix` | `{ prefix }` | `null` |

### notifications & push

Foreground presentation shows banner + sound + list (the web app decides
whether to post; e.g. it suppresses notifications for the chat on screen).

| method | params | result |
|---|---|---|
| `notifications.status` | — | `{ authorization: "notDetermined"\|"denied"\|"authorized"\|"provisional"\|"ephemeral" }` |
| `notifications.request` | — | same as status |
| `notifications.post` | `{ id, title, body, threadId?, subtitle?, data?, sound? = true, category? }` | `null` — `category: "message"` (build 103) adds the reply field; the shell sends the reply itself (`docs/PUSH.md`) |
| `notifications.remove` | `{ ids?: string[], threadId? }` | `null` — delivered + pending |
| `notifications.setBadge` | `{ count }` | `null` |
| `push.register` | — | `null` — requests an APNs token; result arrives as event |

Events: `{ type: "notifications.tapped", tap: NotificationTap }` where
`NotificationTap = { id, threadId?, data? }`; `{ type: "push.token", token, environment: "development"\|"production" }`;
`{ type: "push.error", error }`; `{ type: "push.received", data }` (the payload; a push
iOS delivers with the app in front is shown only if the page posts it).

### audio (voice messages)

Recordings are written natively to disk and **kept until the web app deletes
them**, so a failed transcription never loses audio.

| method | params | result |
|---|---|---|
| `audio.permission` | `{ request? }` | `{ status: "undetermined"\|"denied"\|"granted" }` |
| `audio.start` | — | `{ recordingId, startMs? }` (`startMs`: how long the microphone took, build 103) — 16 kHz mono 16-bit PCM WAV (`audio/wav`, the format the daemon's `transcribe_audio` is proven with; it uploads as `audio.wav`), keeps screen awake while recording. Always pass `Recording.mimeType` along rather than assuming a format. |
| `audio.stop` | — | `Recording` |
| `audio.cancel` | — | `null` — discards the current recording |
| `audio.list` | — | `{ recordings: Recording[] }` — preserved recordings. Rejects if the recording directory is inaccessible. |
| `audio.read` | `{ recordingId }` | `{ base64, mimeType }` |
| `audio.delete` | `{ recordingId }` | `null` |
| `audio.play` / `audio.stopPlayback` | `{ recordingId }` / — | `null` (preview playback) |

`Recording = { recordingId, mimeType, durationMs, sizeBytes, createdAt }`.
Events: `{ type: "audio.level", level, recordingId, elapsedMs }` (0…1, ~20 Hz while recording),
`{ type: "audio.interrupted", recordingId, reason }` (recording stopped by the system —
`reason` is `interruption`, `background`, `stopped` or `limit` (30 min); it
is preserved), `{ type: "audio.playbackEnded", recordingId }`.

### actionVoice (Action Button recordings, shell ≥ 101)

Feature-detect. Recordings the Action Button made that have not reached the
target conversation yet; see `docs/ACTION_VOICE.md`. Kept apart from `audio.*`, so
they never show up as a draft's saved recording.

| method | params | result |
|---|---|---|
| `actionVoice.list` | — | `{ recordings: { recordingId, createdAt, durationMs, state, error?, localFailure? }[] }` — `state`: `pending`, `uploaded`, `no_speech`, `too_short`, `failed` |
| `actionVoice.retry` | `{ recordingId }` | `null` after the retry is saved. Rejects when the recording is unavailable or awaiting local removal. |
| `actionVoice.discard` | `{ recordingId }` | `null` after local removal, rejects if audio could not be removed. Requests remote deletion when connected unless delivery is already confirmed. |

A `failed` row with `localFailure: "metadata"` needs an explicit Retry or
Discard. A `localFailure` of `"discard"` or `"cleanup"` means local removal
failed after an explicit discard or a confirmed delivery respectively. These
rows offer Discard alone. A discard cannot recall a message already sent.

Event: `{ type: "actionVoice.changed" }`. While the Action Button records,
`audio.start` rejects with `failed`; a press during an `audio.*` recording stops it
with `audio.interrupted` (`interruption`), preserved as usual.

### media (photos, camera, documents)

Images are normalised natively: HEIC/HEIF/RAW → JPEG (or PNG when it has alpha),
downscaled so the long edge ≤ 2048 px and encoded size ≤ 4 MiB (the old app's proven limits, matching what
the daemon/model accepts), EXIF orientation applied. Documents return raw bytes
(≤ 24 MiB) plus extracted text when possible (PDF via PDFKit, plain-text types
decoded), bounded to `maxTextChars`.

| method | params | result |
|---|---|---|
| `media.pickPhotos` | `{ limit? = 10 }` | `{ files: MediaFile[] }` (empty if cancelled) |
| `media.takePhoto` | — | `{ files: MediaFile[] }` |
| `media.pickDocuments` | `{ maxTextChars? = 120000 }` | `{ files: MediaFile[] }` |
| `media.clipboardImage` | — | `{ files: MediaFile[] }` — image currently on the pasteboard, if any |
| `media.save` | `{ base64, mimeType, name }` | `{ saved: bool }` — save image to Photos / file via share sheet |

`MediaFile = { name, mimeType, sizeBytes, base64, width?, height?, text?, textTruncated?, pageCount? }`.

### haptics, clipboard, share, keyboard

| method | params | result |
|---|---|---|
| `haptics.impact` | `{ style: "light"\|"medium"\|"heavy"\|"soft"\|"rigid", intensity? }` | `null` |
| `haptics.selection` | — | `null` |
| `haptics.notification` | `{ kind: "success"\|"warning"\|"error" }` | `null` |
| `clipboard.writeText` | `{ text }` | `null` |
| `clipboard.readText` | — | `string \| null` |
| `share.present` | `{ text?, url?, files?: { name, mimeType, base64 }[] }` | `{ completed: bool }` |
| `keyboard.dismiss` | — | `null` |

Event `{ type: "keyboard", visible, height, duration, curve }` from
`keyboardWillChangeFrame` (height = overlap with the web view in CSS px;
duration seconds; curve is the UIKit curve as a CSS `cubic-bezier(...)` string).

### app lifecycle & environment

Events:
`{ type: "app.state", state: "active"|"inactive"|"background" }`,
`{ type: "network", status: "satisfied"|"unsatisfied"|"requiresConnection", expensive, constrained, interface?: "wifi"|"cellular"|"wired"|"other" }`,
`{ type: "memory.warning" }`,
`{ type: "url.open", url }` (custom URL scheme `exocortex://…` opened from outside).

### updates

See `docs/UPDATES.md` for the protocol. The shell auto-checks and stages; the web
app chooses when to apply.

| method | params | result |
|---|---|---|
| `updates.status` | — | `UpdateStatus` |
| `updates.check` | — | `UpdateStatus` — check now (does not wait for long-poll) |
| `updates.apply` | — | `null` — activate staged bundle and reload |
| `updates.rollback` | — | `null` — revert to the previous good bundle (or embedded) and reload |
| `updates.list` | — | `{ bundles: { version, source, createdAt, healthy, active }[] }` |

```ts
type UpdateStatus = {
  current: { version: string; source: "embedded" | "downloaded"; createdAt?: string };
  staged?: { version: string; createdAt: string; notes?: string; applyImmediately?: boolean };
  state: "idle" | "checking" | "downloading" | "staged" | "error";
  lastCheckAt?: number; lastError?: string;
  shellBuild: number;
};
```

Events: `{ type: "updates.state", ...UpdateStatus }`,
`{ type: "updates.staged", version, notes?, applyImmediately? }`.

## Web-side wrapper

`web/src/bridge/` exposes a typed `Bridge` interface implemented by:

- `NativeBridge` — the WKWebView transport above.
- `DevBridge` — for desktop-browser development: talks WebSocket to
  `web/dev/bridge-server.ts`, which implements `ssh.*`/`channel.*` by spawning
  `ssh whale -W 127.0.0.1:<port>` per channel and stubs the rest (storage in a
  local JSON dir, haptics no-op, media via file input, etc.).
- `FakeBridge` — in-memory, for unit tests and fixture replays.

All three must satisfy the same TypeScript interface so app code is
bridge-agnostic.
