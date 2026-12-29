# Running your own

The app talks to one machine, and that machine is compiled into it. To use it
with your own `exocortexd` you build a copy with your host in it. In these docs
"whale" is the owner's machine: read it as yours.

You need an iPhone on iOS 18 or later, a Mac with Xcode, XcodeGen and Bun, and
a machine running [Exocortex](https://github.com/Yeyito777/Exocortex) that you
can reach over SSH.

## 1. Your machine

Two loopback-only ports, reached through SSH. Nothing listens publicly.

- **46281, the daemon:** `server/exocortex-phone-bridge.service` (needs `socat`)
  forwards it to exocortexd's Unix socket. Correct the socket path if your
  checkout is elsewhere, then copy it to `~/.config/systemd/user/` and run
  `systemctl --user enable --now exocortex-phone-bridge`.
- **46283, the update server:** `server/exocortex-phone-updates.service`. It
  delivers new versions of the UI without a rebuild, and also serves attached
  videos and Action Button voice messages. In the unit, change the `bun` path,
  `WorkingDirectory` and `EXO_PHONE_ATTACHMENTS_DIR`, and set
  `EXO_PHONE_VOICE_CONV` to one of your conversation ids or delete that line.
  Create `~/.local/share/exocortex-phone` before starting it.

Keep the daemon up to date: the protocol types in `web/src/daemon/protocol/`
come from the Exocortex commit named in its `SOURCE` file.

## 2. What to change before building

| File | Change |
|---|---|
| `ios/Shell/SSH/SSHConfiguration.swift` | `host`, `port`, `username`, and `pinnedHostKey`: the first two fields of your machine's `/etc/ssh/ssh_host_ed25519_key.pub` |
| `ios/project.yml` | `DEVELOPMENT_TEAM` = your Apple team id; every `dev.yeyito.exocortex-phone…` bundle id = one of your own (keep the `.widgets` suffix on the extension) |
| `ios/Shell/Info.plist` | the two `BGTaskSchedulerPermittedIdentifiers`, only if you also rename them in the Swift code; they work as they are |

## 3. Build and install

```sh
DESTINATION='generic/platform=iOS' scripts/build-ios.sh
xcrun devicectl list devices
DEVICE=<your device id> scripts/install-ios.sh
```

`install-ios.sh` launches the app by its bundle id, so change that line too, or
open the app by hand. A free Apple account can sign it, but the build stops
opening after 7 days and has to be installed again. A phone on an iOS beta may
need the matching Xcode beta. Push notifications are off by default
(`ios/README.md`).

## 4. Allow the phone

Open the app, go to its settings, choose "Copy this iPhone's public key" and
add it to `~/.ssh/authorized_keys` on your machine, limited to the two ports:

```
restrict,port-forwarding,permitopen="127.0.0.1:46281",permitopen="127.0.0.1:46283",command="/usr/bin/false" ssh-ed25519 AAAA… my-iphone
```

Whoever holds that key can use your daemon, and the daemon can run commands as
you, so treat the phone like a logged-in terminal.

## 5. Updating the UI later

`cd web && bun run publish -- --local` on your machine; the phone picks it up in
seconds. See [UPDATES.md](UPDATES.md).
