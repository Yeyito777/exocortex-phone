# Push notifications: proposal for a whale-side relay

Status: **proposal, not implemented.** Today completion notifications
(PAR-310–318) are posted locally by the web app while it holds its live SSH
connection: in the foreground, and for iOS's short background grace period
(`shell.setBackgroundWork`) while a turn is streaming. Once iOS suspends the
app, nothing arrives. PAR-319 asks for real APNs delivery.

What exists already:

- The shell implements `push.register` and emits `push.token { token,
  environment }` / `push.error` (docs/BRIDGE.md). The web app calls it
  (feature-detected) once notifications are enabled and authorised, stores the
  token under `push/token` and shows it in Settings → Notifications.
- The phone can reach loopback services on whale through its pinned SSH
  connection (`permitopen` for 46281 daemon, 46283 updates).
- The daemon already decides when a conversation finished: the
  `conversation_updated` streaming → idle transition with no
  `streamStopReason`, no queued work and `notificationsMuted` unset (the same
  rule the phone and the TUI use).
- Owner chats (Dec 2026, PAR-416/417): the phone's local pings follow the
  TUI's rule, so a relay should too: `conversation_updated.ownerReply`
  (a turn answered him) and `ownerMessage` (a sent message) for owner chats,
  `ownerTurnFinished: true` for a true finish elsewhere. The daemon already
  pushes sent messages to Discord unless a client reports `client_presence`
  `focused: true`; the phone does so only in the foreground with
  notifications on.

## Design

```
phone ──(SSH, permitopen 46283)──▶ exocortex-phone-updates /v1/push/register
                                        │ devices.json (token, env, device, muted?)
exocortexd ──NDJSON (46281)──▶ push relay (inside exocortex-phone-updates)
   conversation_updated…                │ HTTP/2 + JWT (.p8 key) ──▶ APNs
```

1. **Where it runs.** Inside the existing `exocortex-phone-updates` service
   (Bun, 127.0.0.1:46283) to avoid another unit and port. It gains one
   long-lived daemon client: `client_capabilities` + `ping` like any client,
   then it only reads `conversations_list` / `conversation_updated` /
   `queue_updated` (read-only; it never sends mutations).
2. **Registration.** `POST /v1/push/register { token, environment, deviceId,
   bundleVersion }` (JSON, `Content-Length`, same server conventions) stores
   the device in `push-devices.json` (atomic replace). `DELETE`-style
   `POST /v1/push/unregister { deviceId }` when the user turns notifications
   off. The phone calls it over a raw channel exactly like
   `src/state/ops/update-server.ts` does for `/v1/releases`.
3. **Deciding to push.** Apply the shared completion rule per conversation
   (track the previous `streaming` per id; queued count from `queue_updated`).
   Throttle to one push per conversation per 5 s, like the app.
4. **Avoiding duplicates.** While the app is in the foreground it posts its
   own notifications and suppresses the open chat. The phone reports
   `POST /v1/push/presence { deviceId, state: "active" | "background",
   openConvId }` on every `app.state` change; the relay skips devices that
   reported `active` within the last ~30 s (and the conversation on screen).
   A device that went to background without saying so is covered by the
   timeout.
5. **Payload.** `aps.alert = { title: <conversation title>, body: <first line
   of the final response> }`, `aps.sound = "default"`, `aps["thread-id"] =
   convId`, custom `convId`. The body needs the last assistant text: one
   `load_conversation {turns: 1}` + `unsubscribe` per completion (what the app
   does for its own snippets). The shell already routes taps through
   `notifications.tapped` / `hello.launch.notificationTap` with `data` — the
   web app opens `data.convId` as soon as it exists.
6. **Badge.** Optional: `aps.badge` = unread, non-muted conversation count
   computed from the summaries (same as `notifications.setBadge`).
7. **APNs credentials.** A token-based `.p8` key (Key ID, Team ID) stored in
   the `secrets` store on whale and injected as env vars into the unit; topic
   `dev.yeyito.exocortex-phone`; `api.sandbox.push.apple.com` for
   `environment: development`, `api.push.apple.com` for production. Bun's
   `fetch` speaks HTTP/2 to APNs; the JWT (ES256) is cached for 50 minutes.
   Remove a token on APNs `410 Unregistered`.
8. **Privacy / safety.** Titles and first lines leave whale for Apple's push
   service; make the body configurable (`title only` vs `title + snippet`) and
   default to title only if that is a concern. The relay is read-only towards
   the daemon.

## Native shell needs

No new bridge methods: `push.register`, the token events and tap routing exist
in bridgeVersion 1. But the current build ships **without** the
`aps-environment` entitlement (see `ios/README.md` → Push), so `push.register`
rejects with `unavailable` and Settings → Notifications shows "Push token:
Unavailable …". Enabling it is a one-time Mac rebuild (entitlements file +
`CODE_SIGN_ENTITLEMENTS`, steps in `ios/README.md`); the web side then picks the
token up with no further change.

## Effort

Roughly: registration + storage (½ day), daemon watcher + completion rule
(½ day, shared code with the web app's `isCompletion`), APNs client + JWT
(½ day), presence endpoint + phone calls (½ day), tests with a fake APNs.
