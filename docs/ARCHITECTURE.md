# Exocortex Phone — architecture

A from-scratch rebuild of the Exocortex iPhone client (predecessor:
`~/Desktop/exocortex-phone-client`, native SwiftUI). Goals, in priority order:

1. **Hot updates.** UI and behaviour change remotely without the phone ever being
   connected to the Mac again. Publishing a new UI is one command run on whale or
   the Mac; the phone picks it up within seconds while open.
2. **Parity.** Full feature parity with Exocortex (daemon protocol / TUI features that
   make sense on a phone) and every nicety of the previous iPhone app
   (see `docs/PARITY.md`).
3. **Fast, responsive, good.** Instant cold start from cache, 60/120 fps scrolling,
   no jank while streaming, native-feeling gestures, haptics and keyboard.

## Shape

```
┌──────────────── iPhone ───────────────────────────────┐
│ Native shell (Swift, ios/)          rarely changes    │
│  • WKWebView host + exo:// scheme serving the bundle  │
│  • Bridge (docs/BRIDGE.md)                            │
│  • Pinned SSH (Citadel) → direct-tcpip channels       │
│  • Keychain device identity (same key as old app)     │
│  • Updater: stage/verify/activate/rollback bundles    │
│  • Mic, camera, photos, documents, notifications,     │
│    haptics, clipboard, share, keyboard, storage       │
│                                                       │
│ Web bundle (TypeScript, web/)      hot-updatable      │
│  • Entire UI + daemon protocol client + state         │
└─────────────┬─────────────────────────────────────────┘
              │ SSH yeyito@yeyito.dev:22, host key pinned
              │ (authorized_keys: restrict, permitopen only)
┌─────────────▼──────────── whale (yeyito.dev) ──────────┐
│ 127.0.0.1:46281  socat → exocortexd.sock (NDJSON IPC) │
│ 127.0.0.1:46283  exocortex-phone-updates (server/)    │
│                  bundle releases + device reports     │
│                  /v1/lane → the daemon, compressed    │
└───────────────────────────────────────────────────────┘
```

Nothing listens publicly. Both ports are loopback-only on whale and are reached
exclusively through the pinned SSH connection that the app already uses.

## Why a web bundle

iOS forbids a native app from replacing its own compiled code, and a
development-signed app can only be reinstalled from the Mac. Interpreted code
loaded into WKWebView can be replaced at will. So everything that changes often
(all UI, protocol handling, behaviour) lives in the web bundle, and the native
shell is a small, stable, capability-rich host with a versioned bridge. The
shell is built defensively so that it rarely needs a reinstall: generic SSH
channels (any loopback port), generic storage, feature detection via
`shell.hello().methods`, forward-compatible event handling, and push-token
registration already wired.

## Repository layout

```
docs/      ARCHITECTURE, BRIDGE (native↔web contract), UPDATES, PARITY
ios/       XcodeGen project + Swift shell (bundle id dev.yeyito.exocortex-phone)
web/       Vite + Preact + @preact/signals + TypeScript UI
server/    Bun update server for whale (systemd user unit)
scripts/   build/publish/install helpers
```

## Key decisions

- **Same bundle id and Keychain item** as the previous app
  (`dev.yeyito.exocortex-phone`, service `dev.yeyito.exocortex-phone.ssh`, account
  `device-ed25519-v1`). Installing over the old app keeps the SSH identity already
  authorised on whale, so nothing needs re-provisioning.
- **Pinned host key** `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBxKVmlXLgXIVSzApKYkWmMixoZC7CigVdtFGrTxCV8b`
  (`SHA256:vTKCtkw41IxsGtvaJQqyy4gBtDGDdwxW62ZmJvH1248`), user `yeyito`, host `yeyito.dev:22`.
- **Origin `exo://app/`** served by a `WKURLSchemeHandler` from the active bundle
  directory. A stable custom origin means bundle swaps do not change origin.
- **Persistent state goes through native storage** (`storage.*`), not
  localStorage/IndexedDB, so it survives bundle swaps and WebKit data eviction.
- **Updater is native.** A broken bundle can therefore never block the fix: the
  shell keeps long-polling the update server and has a boot watchdog that rolls
  back bundles that never report `shell.ready`.
- **Daemon protocol** is vendored as TypeScript from the Exocortex repo
  (`shared/src/protocol.ts`), synced by `scripts/sync-protocol.sh`. The phone
  talks to whale's daemon (`~/Workspace/exocortex`); the Mac's checkout at
  `~/Desktop/Exocortex` currently has the identical protocol file.

## Hot-update loop (the point of all this)

1. Someone (you, or an Exocortex agent on whale) edits `web/`.
2. `bun run publish` (in `web/` or via `scripts/publish.ts`) builds, hashes and
   uploads a release to whale and flips the `current` pointer atomically.
3. The phone's shell is long-polling `/v1/wait`; it downloads only changed
   (content-addressed) files, verifies SHA-256, stages the bundle and emits
   `updates.staged`.
4. The web app applies it at a safe moment (immediately when idle, otherwise via
   an unobtrusive "Update ready" chip; state is persisted so a reload is
   seamless). A release published with `applyImmediately` reloads at once.
5. The booted bundle calls `shell.ready`; the shell reports `booted <version>` to
   the update server, so the publisher can confirm the phone is running it
   (`bun run publish -- --status`).

If the new bundle never becomes ready, the shell rolls back to the previous good
bundle (or the embedded one) and reports the failure.
