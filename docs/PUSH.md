# Messages to the owner as push notifications

A message he should see reaches the phone as a real iOS notification: with the
app suspended or closed, without a connection, and with a reply field in it.
Needs shell build 103 (`PUSH_SHELL`, `web/src/bridge/types.ts`); on older shells
everything works as before, posted by the page while it runs.

```
agent ─ send_user_message ─▶ exocortexd ─ ownerMessages.push.command ─▶ server/src/push-send.ts ─▶ APNs ─▶ iOS
                                                                          ▲ push-devices.json
phone ─ PUT /v1/push/device (SSH, update server) ─────────────────────────┘
phone ─ PUT /v1/reply/<id> ─▶ update server ─▶ queue_message ─▶ exocortexd
```

There is no relay watching the daemon. Exocortex already decides which messages
are for him and when nobody is there to see them (presence, PAR-417), and runs a
command for each; the push is that command.

## Registering

- iOS gives the shell a token at each launch (`push.register`, `push.token`).
  The page (`web/src/state/ops/push.ts`) tells whale once per launch when his
  notifications are on and iOS allows them, under an id of its own per install,
  and takes it back (`DELETE`) when he turns them off.
- On the first launch of a shell that can push, notifications turn themselves on
  and iOS asks him, once. His answer, and the switch in Settings, stand after that.
- Whale keeps `push-devices.json` next to the releases: one token per install.
  The sender drops a token Apple calls gone.

## Sending

`bun server/src/push-send.ts`, run as the daemon's push command or from it, with
the text on stdin, `EXOCORTEX_CONVERSATION_ID`, `EXOCORTEX_CONVERSATION_TITLE` and
`EXOCORTEX_ATTACHMENTS` as Exocortex sets them, and a token-based APNs key in
`APNS_KEY_P8_B64`, `APNS_KEY_ID` and `APPLE_TEAM_ID`:

| Exit | |
|---|---|
| 0 | Apple took it |
| 3 | no phone is registered |
| 1 | it failed; why is on stderr |

The caller decides what else happens: on 1 and 3 it should use another way to
reach him. The key is only in that process's environment; the update server never
has it. The notification is the whole message as plain text (up to 3000 bytes),
titled with its conversation and grouped by it. Titles and messages pass through
Apple's push service.

`environment` is `development` for builds signed with a development profile and
picks Apple's sandbox host.

## On the phone

- **Away.** iOS shows the notification. `content-available` also wakes the shell
  for some seconds (`push.received`): it adds one to the badge and has an SSH link
  ready by the time he taps. It does not load the chat then: iOS keeps the page's
  WebKit process suspended while the app is in the background, whatever the shell does.
- **In front.** iOS shows nothing by itself (`willPresent` answers `[]` for a push).
  The page gets `push.received` and posts the notice, or nothing when that chat is on
  screen. The daemon runs no push while he is present, so this is the exception.
- **Left a moment ago.** The page lives 20 s after he leaves, and stays quiet
  about sent messages while whale can push to it, so nothing shows twice. After that
  it lets go of the open chat, so that what comes next counts as unread.
- **Opening a chat** removes its notifications and the badge becomes the page's
  count again.

## Replying from the notification

`Shell/App/NotificationReplies.swift` writes the reply to disk, then
`PUT /v1/reply/<id>?conv=<convId>` over SSH. Whale marks the chat read and queues
the text as his own message under `push-reply-<id>`, which the daemon takes only
once however often it is sent. With no connection in 15 s a "Not sent yet" notice
carries the text, and the reply goes out on the next push, the next time the link
comes up, or when he opens the app.

## Testing without Apple

On the simulator there is no token. Point the shell at a test sshd with the
`EXO_SSH_*` hooks (`Shell/SSH/SSHConfiguration.swift`), run a demo daemon whose push
command writes `payload()` to a file and hands it to `simctl push`, and everything
after APNs is the real thing. `server/test/push.test.ts` covers the sender against a
local HTTP/2 server.
