# The lane to the daemon

The phone talks NDJSON to the daemon. It can do so on the daemon's own port
(46281), or through the update server as `GET /v1/lane` on 46283
(`server/src/lane.ts`), which carries the same conversation at a fraction of the
bytes. The app asks for the lane first and falls back to the daemon's port.

## Why

The phone is usually on a mobile link: 300 ms and more per round trip and one to
a few Mbit/s. On connecting, the daemon sends the conversation list next to the
chat he opened, and the list can be a thousand times larger. The link then spent
its first seconds on rows nobody was looking at while the chat waited behind them.

The lane does two things:

- **Down, one raw deflate stream**, flushed after each batch of lines. The
  daemon's events repeat themselves (rows, field names, earlier text), so 5 to
  10 times less crosses the link, also while a turn streams.
- **The chat goes first.** When the phone asks for a chat (`load_conversation`)
  and the list is ready before it, the list waits for the chat, at most 2.5 s.
  Everything else keeps the daemon's order; an event of that same chat ends the
  wait, since the load must stay in order with it.

Nothing is kept between connections: the daemon sees an ordinary client that
comes and goes with the phone, so unread marks and presence stay right.

## Wire

```
→ GET /v1/lane HTTP/1.1
  Connection: Upgrade
  Upgrade: exocortex-lane

  {"type":"client_capabilities",…}      the first command goes with the head
← HTTP/1.1 101 Switching Protocols

  raw deflate of the daemon's lines, Z_SYNC_FLUSH after every batch
```

Up, lines go to the daemon as they are. The phone reads the stream with one
inflater per channel (`web/src/daemon/lane.ts`).

## When it is not there

A refused channel, any answer but 101, bytes that do not inflate, or a handshake
without an answer make the app use 46281 for ten minutes. An older server
answers 404. So restart `exocortex-phone-updates` after pulling, before
publishing a web bundle that asks for something new here.

`EXO_PHONE_DAEMON_PORT` says which daemon the lane leads to. A test setup that
points 46281 at a demo daemon must point 46283 at an update server of its own as
well (`EXO_SSH_PORTS`), or the lane leads to the real one. `web/dev/bridge-server.ts`
does this by itself with `--daemon-socket`.

Startup and resume reports carry `inboundKB` (what the daemon said) and `wireKB`
(what of it crossed the link).
