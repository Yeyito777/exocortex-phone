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
| `GET /v1/current` | 200 current manifest |
| `GET /v1/wait?have=<version>&timeout=<s ≤ 55>` | long-poll: 200 manifest as soon as current ≠ `have`, else 204 at timeout |
| `GET /v1/objects/<sha256>` | file bytes (`application/octet-stream`) |
| `GET /v1/releases` | list of release manifests (newest first) |
| `POST /v1/report` | JSON body, appended to `reports.jsonl` |
| `GET /v1/reports?n=50` | newest reports |
| `GET /v1/health` | `{ ok: true }` |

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

1. `vite build` → `web/dist/`.
2. Hash every file, write the manifest (`version` from UTC time + git short SHA,
   `-dirty` suffix if the tree is dirty; `--notes`, `--apply-immediately`,
   `--min-shell N` flags).
3. Upload missing objects + manifest, then atomically replace `current.json`.
   On whale this is local file I/O; elsewhere it goes over `ssh whale`.
4. Print the version. `--status` shows the current release and the latest
   device reports (is the phone running it?). `--rollback <version>` re-points
   `current`. `--list` lists releases.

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
- Old bundles/objects beyond the active, previous-good and staged ones are
  garbage-collected.

## Reports

The shell POSTs `{ at, device, shellBuild, bundleVersion, event, message?, data? }`
with `event` in `booted`, `staged`, `applied`, `rollback`, `boot_timeout`,
`webview_crash`, `skipped_min_shell`, `js_error`, `log`. This is how a
publisher (human or agent) verifies an update actually landed on the phone
without touching it.
