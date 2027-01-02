# Hot updates

## Server (whale)

`server/` — a Bun HTTP/1.1 server, systemd user unit
`exocortex-phone-updates.service`, bound to **127.0.0.1:46283 only**. The phone
reaches it through the same pinned SSH connection as the daemon
(`authorized_keys` for the phone key carries `permitopen="127.0.0.1:46281"` and
`permitopen="127.0.0.1:46283"`).

State directory: `~/.local/share/exocortex-phone/`

```
objects/<sha256>            content-addressed files (immutable)
releases/<version>.json     release manifests
current.json                { "version": "…" }  (atomically replaced)
reports.jsonl               device reports (bounded, newest kept)
```

Every response has `Content-Length` (never chunked) and `Connection: close`, so
the shell's minimal HTTP client stays trivial.

| endpoint | meaning |
|---|---|
| `GET /v1/current` | 200 current manifest (404 `{error:"no_current_release"}` if none yet) |
| `GET /v1/wait?have=<version>&timeout=<s ≤ 55>` | long-poll: 200 manifest as soon as current ≠ `have`, else 204 at timeout. `have` may be empty/omitted; `timeout` defaults to 50 and is clamped to 0…55 |
| `GET /v1/objects/<sha256>` | file bytes (`application/octet-stream`); 400 unless 64 lowercase hex, 404 if absent |
| `GET /v1/releases` | JSON array of release manifests (newest first) |
| `POST /v1/report` | JSON report object, or an array of ≤ 100 (body ≤ 64 KiB, each needs a string `event`); appended to `reports.jsonl` with a server `receivedAt`; replies `{ ok, accepted }` |
| `GET /v1/reports?n=50` | JSON array of the newest reports, newest first (`n` ≤ 1000) |
| `GET /v1/video/<id>/playlist[?retry=1]` | Attached video prepared for the phone, starting the work on first asking: `{ state: "preparing" }`, `{ state: "failed", error }` or `{ state: "ready", mime, complete, segmentsMs }`; 404 if whale doesn't hold it. See `docs/VIDEO.md` |
| `GET /v1/video/<id>/init`, `/seg/<n>` | The init segment and media segment `n` |
| `GET /v1/video/<id>/original` | The stored file (≤ 128 MiB, else 413) |
| `PUT /v1/voice/<id>?createdAt=&durationMs=[&retry=1]` | Action Button recording (raw WAV, ≤ 12 MiB), durable before it answers; `{ state, error? }`. See `docs/ACTION_VOICE.md` |
| `GET /v1/voice/<id>` | `{ state, error? }`, 404 if whale doesn't hold it |
| `DELETE /v1/voice/<id>` | Removes whale's copy |
| `PUT /v1/secret/<NAME>[?replace=1]` | Saves the body as a secret with whale's `secrets` CLI (`EXO_PHONE_SECRET_COMMAND`, value on stdin, never logged); 200 saved, 409 the name exists (and no `replace`), 503 without the command |
| `PUT /v1/push/device` | `{ token, environment, device }`: this install's APNs token; `DELETE …?device=` takes it back. See `docs/PUSH.md` |
| `PUT /v1/reply/<id>?conv=<convId>` | A reply typed into a notification (text body), queued as the owner's message; the same id is one message |
| `GET /v1/health` | `{ ok: true, current, waiters }` |

Every request is logged to the journal (`journalctl --user -u exocortex-phone-updates`:
method, target, status, bytes, time); `EXO_PHONE_UPDATES_ACCESS_LOG=0` turns it off.
That is how to see whether a phone checks for and downloads a release when the
reports show no `staged` (the shell retries failed checks and downloads without
reporting them; the web app logs them as `update check failed: …` since PAR-420).

One request per connection: the server closes the socket after each response.
A client may half-close after sending its request and still get the reply.
Request bodies must use `Content-Length` (`Transfer-Encoding` → 411).

### Manifest

```json
{
  "schema": 1,
  "version": "20261017.143210-ab12cd3",
  "createdAt": "2026-10-17T14:32:10Z",
  "minShellBuild": 1,
  "applyImmediately": false,
  "notes": "Composer: bigger send button",
  "entry": "index.html",
  "files": [ { "path": "index.html", "sha256": "…", "size": 1234 }, … ]
}
```

Versions sort lexicographically by time. `minShellBuild` is raised only when a
bundle needs a newer native shell; older shells skip such releases and report
`skipped_min_shell`.

## Publishing

`bun run publish` (from `web/`, implemented in `scripts/publish.ts`):

1. `bun run build` in `web/` → `web/dist/` (or `--dist <dir>` to publish a
   prebuilt directory).
2. Hash every file, write the manifest. `version` is `dist/bundle.json`'s
   `version` when present (so the manifest and the bundle agree about what is
   running — the web build should stamp it as UTC `YYYYMMDD.HHMMSS-<sha7>`,
   `-dirty` if `web/` is dirty); otherwise publish generates one in that
   format. `minShellBuild` defaults to `bundle.json`'s. Flags: `--notes`,
   `--apply-immediately`, `--min-shell N`, `--dry-run`. Re-publishing a
   version whose files are identical just re-points `current`; the same
   version with different files is refused.
3. Upload missing objects (over ssh: one tar stream, re-hashed on whale before
   being moved into `objects/`), then write the manifest and atomically
   replace `current.json` — only after checking every object is present.
   On whale this is local file I/O; elsewhere it goes over `ssh whale`
   (`--local` / `--ssh HOST` override the detection).
4. Print the version. `--status` shows the current release and the latest
   device reports ("<device> booted <version> at <time> ✓ running current").
   `--rollback <version>` re-points `current` (objects verified first).
   `--list` lists releases, `--reports [n]` prints the report log; `--json`
   for machine-readable output.

Objects and releases are never deleted on the server (no GC yet; they are
small and content-addressed).

## Shell behaviour

- Bundles live in `Application Support/bundles/<version>/` materialised from
  `Application Support/objects/<sha256>` after SHA-256 verification. Staging is
  atomic (write to `.staging-<version>`, verify all files, rename).
- `state.json` tracks `active`, `previousGood`, `staged`, and per-version
  `healthy` / failed-boot counts.
- While the app is active the shell long-polls `/v1/wait` continuously (one
  request in flight, re-issued immediately); on foreground it does an immediate
  `/v1/current`. Errors back off (2 s → 60 s).
- Staged bundle activates on: `updates.apply`; `shell.reload`; a cold launch; or
  a foreground after ≥ 10 minutes in background. `applyImmediately` releases are
  applied by the web app as soon as they are staged (the web app may defer while
  the user is mid-typing or recording, but preserves drafts so reload is safe).
- Embedded bundle (`ios/Shell/Resources/WebBundle`, copied from `web/dist` at
  build time) is the floor. If a newer shell build ships a newer embedded bundle
  than the active downloaded one, the embedded one wins.
- **Watchdog:** a bundle booting for the first time must call `shell.ready`
  within 15 s, otherwise it is marked failed and the shell reverts to
  `previousGood` (or embedded) and reloads. Web-content-process crashes reload;
  3 crashes within 60 s on a bundle also roll it back. Every boot, failure and
  rollback is POSTed to `/v1/report` with shell build and bundle version.
- **Escape hatch:** a launch counts only after a downloaded bundle sat on screen
  for the 15 s watchdog window (foreground time on that page, summed over short
  foregrounds) without `shell.ready`, once per process, reported as
  `launch_unready`. Background launches, suspends and swipes during startup
  never count. Two counted launches in a row make the next cold launch boot the
  embedded bundle (`rollback`, reason `escape_hatch`). Staging or activating a
  bundle and `shell.ready` reset the count; embedded boots never count.
- **Retry after rollback:** a bundle that had reached `shell.ready` before and is
  rolled back by the escape hatch or a crash loop is not rejected: it is staged
  again after a cool-down (30 min, then 2 h, 8 h, 24 h per further rollback), found
  by the next foreground check or the long-poll loop once the cool-down passed
  (`staged` report with `retry: true`). A bundle that never became healthy
  (boot timeout on its first boot) and a manual `updates.rollback` stay rejected
  until a newer release is published.
- Old bundles/objects beyond the active, previous-good and staged ones are
  garbage-collected.

## Reports

The shell POSTs `{ at, device, shellBuild, bundleVersion, event, message?, data? }`
with `event` in `booted`, `staged`, `applied`, `rollback`, `boot_timeout`,
`webview_crash`, `launch_unready`, `skipped_min_shell`, `js_error`, `log`. This is how a
publisher (human or agent) verifies an update actually landed on the phone
without touching it.
