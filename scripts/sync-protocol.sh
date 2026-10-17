#!/usr/bin/env bash
# Vendor the Exocortex daemon protocol types into web/src/daemon/protocol/.
#
#   scripts/sync-protocol.sh            # from $EXOCORTEX_DIR (default below)
#   EXOCORTEX_DIR=~/Workspace/exocortex scripts/sync-protocol.sh
#
# Copies shared/src/protocol.ts and every module it (transitively) imports.
# Browser-safe modules are copied verbatim; modules that pull in Node APIs are
# reduced to their declarations (.d.ts) so only their types are vendored.
# The output is generated: never hand-edit web/src/daemon/protocol/.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/.." && pwd)"

if [[ -z "${EXOCORTEX_DIR:-}" ]]; then
  if [[ -d "$HOME/Desktop/Exocortex/shared/src" ]]; then
    EXOCORTEX_DIR="$HOME/Desktop/Exocortex"
  else
    EXOCORTEX_DIR="$HOME/Workspace/exocortex"
  fi
fi

if [[ ! -f "$EXOCORTEX_DIR/shared/src/protocol.ts" ]]; then
  echo "sync-protocol: $EXOCORTEX_DIR/shared/src/protocol.ts not found (set EXOCORTEX_DIR)" >&2
  exit 1
fi

cd "$repo/web"
[[ -d node_modules ]] || bun install --frozen-lockfile
bun tools/sync-protocol.ts "$EXOCORTEX_DIR" "$repo/web/src/daemon/protocol"
# The TUI macro catalog (PAR-208) is generated alongside the protocol.
exec bun tools/sync-macros.ts "$EXOCORTEX_DIR" "$repo/web/src/commands/macros.generated.ts"
