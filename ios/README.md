# Exocortex iOS shell

The small native host for the hot-updatable web UI: a full-screen `WKWebView`
serving the active bundle from `exo://app/`, the native↔web bridge
([docs/BRIDGE.md](../docs/BRIDGE.md)), one pinned SSH connection to whale with
generic channels, and the native updater ([docs/UPDATES.md](../docs/UPDATES.md)).
Swift 6, iOS 18+, iPhone portrait, bundle id `dev.yeyito.exocortex-phone`,
product `Exocortex`, `CURRENT_PROJECT_VERSION` = shell build (`minShellBuild`).

Change the shell rarely: every change needs a Mac rebuild and reinstall. UI and
behaviour belong in `web/`.

## Build and install

```sh
scripts/build-ios.sh          # bun run build in web/ (if present) → xcodegen → Release for devices; prints the .app
scripts/install-ios.sh        # devicectl install + launch on the user's iPhone
```

By hand:

```sh
cd ios
xcodegen generate                          # Exocortex.xcodeproj is generated, never committed
xcodebuild -project Exocortex.xcodeproj -scheme Exocortex -configuration Release \
  -destination 'generic/platform=iOS' -derivedDataPath build/DerivedData -allowProvisioningUpdates build
xcrun devicectl device install app --device C35579AB-41FF-5D07-ADA3-1C169DD99CC4 \
  build/DerivedData/Build/Products/Release-iphoneos/Exocortex.app
```

Signing is automatic (team `6BHWAL2UBU`). The app installs over the previous
native app and keeps its Keychain SSH key (same bundle id, Keychain service
`dev.yeyito.exocortex-phone.ssh`, account `device-ed25519-v1`), so the key
already in whale's `authorized_keys` keeps working.

**Push:** `Shell/Exocortex.entitlements` asks for `aps-environment`
(`development`), which the provisioning profile must allow. The shell reads the
environment from the embedded profile. How messages arrive, and the reply field in
them, is in `docs/PUSH.md`. Keep `keychain-access-groups` out of the entitlements:
the device's SSH key lives in the default group and an update has to find it there.

**Simulator against a test server:** `EXO_SSH_HOST`, `EXO_SSH_PORT`,
`EXO_SSH_HOST_KEY` and `EXO_SSH_PORTS` in the launch environment point the app at a
local sshd and test daemons, and stay for later launches
(`Shell/SSH/SSHConfiguration.swift`). Device builds ignore them.

### Embedded bundle

A post-build phase (`BuildScripts/embed-web-bundle.sh`) copies `../web/dist/`
into the app as `WebBundle/` when `web/dist/index.html` exists, otherwise the
bridge harness (`Harness/`). `bundle.json` (`{ version, createdAt, minShellBuild }`)
identifies it. `EXO_EMBED_HARNESS=1` (as an `xcodebuild` setting or env for the
scripts) forces the harness.

## Layout

```
Shell/App/          AppDelegate/SceneDelegate, Shell (composition root, app state,
                    network/memory monitors, appearance, idle timer, background
                    work), ShellViewController (web view, keyboard events,
                    navigation), WebViewTweaks (accessory bar, keyboard observers)
Shell/Bridge/       Bridge (method table), EventHub (coalesced events),
                    BundleSchemeHandler (exo://app), JSONValue, errors, channel sink
Shell/SSH/          SSHConnection (connect/backoff/keepalive/channels),
                    ForwardedChannel (handler, flow control, line framing),
                    DeviceIdentityStore (ported verbatim), Timeout
Shell/Updates/      Updater (poll, stage, activate, watchdog, rollback),
                    BundleStore (objects/bundles/state.json), UpdateHTTPClient,
                    Reporter (/v1/report)
Shell/Capabilities/ Storage, Notifications, AudioRecorder, MediaPicker,
                    MediaNormalizer, Haptics, WavFile
Shell/Voice/        ActionVoice (the Action Button voice message), VoiceSpool,
                    App Shortcut (docs/ACTION_VOICE.md)
Shared/             In the app and the widget extension: the intents, the Live
                    Activity's attributes
VoiceWidgets/       Widget extension: the Live Activity's views, the control
Harness/            Bridge diagnostics page (embedded when web/dist is absent)
UITests/            XCUITests that drive the harness in the simulator
UnitTests/          Logic tests (launch counter, rollback policy); scheme ShellUnitTests
```

## How it works

**Bridge.** `window.webkit.messageHandlers.exo.postMessage({method, params})`
lands in `Bridge.handle`, which runs on the main actor but never blocks it:
storage I/O runs on a serial queue (so calls apply in order), hashing and
normalisation run detached, and channel writes go through a per-channel serial
queue (order preserved even when large base64 payloads are decoded off-main).
Errors reject as `"<code>: <message>"`. Native → web events are queued in
`EventHub` (thread-safe, ordered), merged per channel, and delivered with
`callAsyncJavaScript("window.__exoNative.dispatch(events)")` once per ~8 ms or
immediately past ~256 KB. Nothing is delivered before `shell.hello`; a page
reload drops the old page's channel traffic and keeps other events.
Channel bytes are credited back to SSH flow control only after the page has
processed them, so a slow page pauses the channel (1 MiB high watermark).

**Keyboard.** WebKit's keyboard observers are removed from the `WKWebView`, so it
neither shrinks its visible rect nor scrolls the focused input into view; the
root scroll view is pinned at the origin as a backstop; the form accessory bar
is removed by swapping WebKit's content view to a runtime subclass. The page
gets `keyboard` events (`height` = overlap in CSS px, `duration`, CSS `curve`)
and lays itself out. `UITests` asserts the page does not move when a bottom
textarea focuses.

**SSH.** One Citadel connection to `yeyito@yeyito.dev:22` (host key pinned) with
any number of `direct-tcpip` channels to `127.0.0.1:<port>`. Reconnects with
jittered backoff 0.5 s → 15 s, immediately on foreground / `NWPathMonitor`
changes / a dropped link. Liveness: every 4 s a `cancel-tcpip-forward` global
request (sshd answers REQUEST_FAILURE, no side effects); no answer within 5 s
and no inbound bytes since → reconnect. Right after foreground and path changes
a 3 s probe runs. Inbound bytes count as life because a probe reply can queue
behind up to a channel window of bulk data on slow links. Each channel's
receive window is 1 MiB (NIOSSH's 128 KiB default capped throughput at
~window/RTT). A rejected device key goes to `failed` and is retried only on
`ssh.connect`, foreground or a network change: whale's sshd penalises and
fail2ban bans sources that keep failing auth.

**Updater.** `Application Support/{objects,bundles,state.json}` as in UPDATES.md.
While active and connected it long-polls `GET /v1/wait?have=<last seen>` over an
SSH channel to `127.0.0.1:46283` (one request per channel; the server always
sends `Content-Length` + `Connection: close`), and does `GET /v1/current` on
foreground/connect/`updates.check`. A 404 means no release is published yet:
the shell stays on its bundle without error or backoff. New releases download
missing objects (a pool of 8 requests, SHA-256 + size verified), materialise into `.staging-<v>`, re-verify,
rename, then `updates.staged`. Skipped: releases already running, rejected
ones, `minShellBuild` > shell build (`skipped_min_shell` reported once), and
versions older than the embedded bundle. Activation: `updates.apply`,
`shell.reload`, cold launch, or foreground after ≥ 10 min in background. The web
app applies `applyImmediately` releases itself.

**Watchdog and rollback.** A downloaded bundle on its first boot must call
`shell.ready` within 15 s of foreground time, or it is rejected and the shell
reverts to `previousGood` (or the embedded bundle) and reloads. Three web
content process crashes within 60 s on a downloaded bundle also roll back.
`updates.rollback` does the same on request. Escape hatch: if the previous two
launches never reached `shell.ready`, the next launch boots the embedded bundle
(the active one is rejected). The next page learns about any of these from
`hello.launch.rolledBackFrom`. Every boot, staging, activation, rollback,
timeout, crash, skipped release, JS error and batched warn/error log is POSTed
to `/v1/report` in batches of ≤ 100 (queued on disk while offline). Old bundles and unreferenced
objects are garbage-collected.

## Migration from the previous native app

`Shell/App/LegacyMigration.swift` runs once, before the first page load (or on
first unlock if launched while locked). It copies the old app's protected
drafts file, theme / completion-notification defaults and preserved voice
recordings (header-repaired copies, mapped back to their chat via the old
sha256(chat id) file names) into `legacy/old-app/*` storage keys and
`audio.list`; `web/src/state/legacy-import.ts` merges them (never replacing
newer text), flushes, reads back, and removes the keys; the shell deletes the
originals on a later run once the keys are gone. Progress lives in
`Application Support/legacy-migration.json`.

## Adding a bridge method (additively)

1. Pick a new name; never change an existing method's meaning
   (docs/BRIDGE.md "Additive only").
2. Implement it in the relevant capability, off the main thread if it does I/O.
3. Register it in `Bridge.register()` with `on("group.name") { params in … }`,
   using `BridgeParams` accessors (they throw `bad_params`). It is listed in
   `hello.methods` automatically.
4. Document it in docs/BRIDGE.md, add a harness control, bump
   `CURRENT_PROJECT_VERSION`, and have the web app feature-detect it via
   `hello.methods`. Releases that require it set `--min-shell <new build>`.

## Testing in the simulator

```sh
xcrun simctl create "Exocortex Shell Test" "iPhone 17 Pro" com.apple.CoreSimulator.SimRuntime.iOS-26-3
xcodebuild test -project Exocortex.xcodeproj -scheme Exocortex \
  -destination 'platform=iOS Simulator,name=Exocortex Shell Test' -derivedDataPath build/DerivedData \
  EXO_EMBED_HARNESS=1 -only-testing:ShellUITests
xcrun simctl spawn booted log stream --predicate 'subsystem == "dev.yeyito.exocortex-phone"' --style compact
```

- The harness runs a self-test on every boot and logs `HARNESS PASS/FAIL …` and
  every event to os_log. Any control can be driven from outside:
  `exocortex://harness/run?g=<group>&a=<label>` (e.g. `g=updates&a=rollback`,
  `g=ssh&a=echo%20x300`). `UITests` taps the system "Open" prompt for you
  (`HARNESS_URL`, `HARNESS_WAIT` via `TEST_RUNNER_…` env).
- Each simulator generates its own device key; the shell logs its public key on
  first connect. It must be added to whale's `authorized_keys` with exactly the
  restrictions of the `exocortex-ios` line. The test simulator's key is there as
  `exocortex-ios-simulator`.
- Update tests without touching whale's release store: run a copy of the server
  locally and point a simulator build at it (simulator builds only):
  ```sh
  EXO_PHONE_STATE_DIR=/tmp/exo-state EXO_PHONE_UPDATES_PORT=47283 bun server/src/main.ts &
  EXO_PHONE_STATE_DIR=/tmp/exo-state bun scripts/publish.ts --local --dist <dir> [--apply-immediately]
  SIMCTL_CHILD_EXO_UPDATES_DIRECT_PORT=47283 xcrun simctl launch booted dev.yeyito.exocortex-phone
  ```
  (`TEST_RUNNER_EXO_UPDATES_DIRECT_PORT` for UI tests.)
