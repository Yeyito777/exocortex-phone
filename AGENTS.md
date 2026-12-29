# Working in exocortex-phone

Read `docs/ARCHITECTURE.md` first, then `docs/BRIDGE.md` (native↔web contract),
`docs/UPDATES.md` (hot updates) and `docs/PARITY.md` (feature checklist).

## Where things change

- **UI / behaviour change → `web/` only, then publish.** It reaches the phone in
  seconds with no Mac and no cable: `cd web && bun run publish -- --notes "…"`,
  then `bun run publish -- --status` to confirm the phone booted it.
- **Native shell (`ios/`) changes require a Mac rebuild + cable/Wi-Fi install.**
  Avoid them. Prefer solving things in `web/` with existing bridge methods. If a
  new native capability is truly needed, add it additively per `docs/BRIDGE.md`
  and feature-detect it in `web/` so older shells keep working.

## Two working copies

- **Mac** (`~/Desktop/exocortex-phone`): where native (`ios/`) builds and
  installs happen. Remote `whale` = `whale:Workspace/active-development/exocortex-phone`.
- **whale** (`~/Workspace/active-development/exocortex-phone`): where agents on
  whale edit `web/` and publish (`cd web && bun run publish -- --notes "…"`; on
  whale it writes the update server's state dir directly). The update server
  (`server/`, unit `exocortex-phone-updates`) runs from this copy.
- whale cannot reach the Mac, so all syncing is driven from the Mac:
  `git push whale main` (the whale repo has `receive.denyCurrentBranch
  updateInstead`, so the push updates its files; it is refused if whale has
  uncommitted changes to the same files) and `git pull whale main`. Agents on
  whale commit locally on whale; never push from whale.
- The repo is **public** on GitHub since Dec 28, 2026 (remote `github` on whale):
  `git push github main`. No personal data, names or keys in code, tests or docs.
- After pushing `server/` changes: `ssh whale systemctl --user restart
  exocortex-phone-updates`.

## Safety with the real daemon

The dev bridge and the phone talk to the **real** Exocortex daemon on whale
(the user's live conversations).

- Reads are fine (`list_conversations`, `load_conversation`, history, accounts,
  usage, tasks, …).
- Never delete, rename, move, trim, unwind, mark, pin, mute or send messages to
  conversations or folders you did not create in this session.
- Do mutation testing only inside a folder you create named `phone-app-test`
  (with conversations you create there), use the cheapest/fastest model and
  very short prompts, and delete what you created when done.
- Never call `restart_daemon`, `prepare_shutdown`, `login`/`logout`, account
  add/remove, `set_conversation_defaults` or `reset_conversation_defaults`
  against the real daemon.

## Conventions

- TypeScript strict, Preact + `@preact/signals`, no UI framework dependencies.
  Keep the bundle small; lazy-load heavy things (KaTeX, syntax highlighting).
- The daemon protocol types are vendored in `web/src/daemon/protocol/` from the
  Exocortex repo by `scripts/sync-protocol.sh`; do not hand-edit them.
- Swift 6, iOS 18+, XcodeGen (`ios/project.yml`); never commit the generated
  `.xcodeproj`.
- Commit with explicit paths (`git add <your paths>`), never `git add -A`, and
  never reset/stash/checkout files you did not change: other agents may be
  working in the same tree. Retry if `index.lock` exists.
