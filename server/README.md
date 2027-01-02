# exocortex-phone-updates

The hot-update server for the phone's web bundle (protocol: `docs/UPDATES.md`).
Runs on whale as the systemd **user** unit `exocortex-phone-updates`, from the
whale working copy `~/Workspace/active-development/exocortex-phone`, listening
on **127.0.0.1:46283 only**. The phone reaches it through its pinned SSH
connection (`direct-tcpip`, `permitopen="127.0.0.1:46283"`).

State: `~/.local/share/exocortex-phone/` (`objects/`, `releases/`,
`current.json`, `reports.jsonl`, `voice/`, `video/`). The server only reads releases/objects and
appends reports; `scripts/publish.ts` is the only writer of releases and
`current.json`.

`GET /v1/lane` is the app's compressed connection to the daemon: `docs/LANE.md`.

## Implementation notes

- Raw TCP (`Bun.listen`) with a tiny HTTP/1.1 layer in `src/http.ts`, not
  `Bun.serve`: Bun.serve keeps sockets open despite `Connection: close` and
  aborts a pending long-poll when the client half-closes. Here each connection
  carries one request; every response has an exact `Content-Length` and
  `Connection: close`, and the server closes the socket after writing.
  Requests with `Transfer-Encoding` are refused (411); bodies ≤ 64 KiB, except
  Action Button recordings on `/v1/voice/` (≤ 12 MiB, `docs/ACTION_VOICE.md`).
- `/v1/wait` waiters are a Set of promises plus one timer each; a directory
  `fs.watch` (debounced) re-reads `current.json`, with a 1 s polling fallback.
  A client that disconnects drops its waiter; one that only half-closes still
  gets its reply.
- `reports.jsonl` keeps the newest 5000 lines (compacted when 10% over).

## Operate

```sh
systemctl --user status exocortex-phone-updates
systemctl --user restart exocortex-phone-updates     # after pulling server changes
journalctl --user -u exocortex-phone-updates -f      # logs (current flips, errors)
ss -lntp | grep 46283                                # must show 127.0.0.1:46283 only
```

Install (once; already done on whale):

```sh
mkdir -p ~/.local/share/exocortex-phone ~/.config/systemd/user
ln -sf ~/Workspace/active-development/exocortex-phone/server/exocortex-phone-updates.service \
  ~/.config/systemd/user/exocortex-phone-updates.service
systemctl --user daemon-reload && systemctl --user enable --now exocortex-phone-updates
```

The unit is sandboxed (`ProtectSystem=strict`, `ProtectHome=read-only`, only the
state dir writable), so the state dir must exist before it starts.

## Inspect

```sh
bun scripts/publish.ts --status        # current release + what the phone last booted
bun scripts/publish.ts --list          # releases (* = current)
bun scripts/publish.ts --reports 50    # raw-ish device report log
bun scripts/publish.ts --rollback <version>
```

These work on whale (local files) and on the Mac (over `ssh whale`). Over HTTP
on whale: `curl -s 127.0.0.1:46283/v1/health`, `/v1/current`,
`/v1/reports?n=20`. From the Mac, the way the phone does it:

```sh
(printf 'GET /v1/current HTTP/1.1\r\nHost: x\r\n\r\n'; sleep 3) | /usr/bin/ssh -W 127.0.0.1:46283 whale
```

## Test

```sh
cd server && bun test     # server wire format/long-poll/reports + publish.ts (local and via a fake ssh)
```
