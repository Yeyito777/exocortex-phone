#!/bin/bash
# Copies the embedded fallback web bundle into the app as WebBundle/.
# Prefers the built web app (../web/dist); otherwise the bridge harness (Harness/).
set -euo pipefail
dest="${TARGET_BUILD_DIR}/${UNLOCALIZED_RESOURCES_FOLDER_PATH}/WebBundle"
web_dist="${SRCROOT}/../web/dist"
# EXO_EMBED_HARNESS=1 (build setting/env) forces the harness, e.g. for shell tests.
if [[ -f "${web_dist}/index.html" && "${EXO_EMBED_HARNESS:-0}" != "1" ]]; then
  src="${web_dist}"
else
  src="${SRCROOT}/Harness"
fi
rm -rf "${dest}"
mkdir -p "${dest}"
# -L: never embed symlinks pointing outside the bundle.
rsync -aL --delete --exclude '.DS_Store' "${src}/" "${dest}/"
if [[ ! -f "${dest}/bundle.json" ]]; then
  # A bundle without an identity sorts below every published version.
  printf '{"version":"00000000.000000-embedded","createdAt":"1970-01-01T00:00:00Z","minShellBuild":1}\n' > "${dest}/bundle.json"
fi
echo "Embedded web bundle from ${src}: $(/usr/bin/plutil -extract version raw -o - "${dest}/bundle.json" 2>/dev/null || head -c 200 "${dest}/bundle.json")"
