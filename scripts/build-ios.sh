#!/bin/bash
# Builds the native shell (Release, signed for a physical device) with the
# current web UI embedded as its fallback bundle. Prints the .app path.
#
#   scripts/build-ios.sh            # builds web/ (if present), then the shell
#   SKIP_WEB=1 scripts/build-ios.sh # embed whatever web/dist already holds
#   EXO_EMBED_HARNESS=1 ...         # embed the bridge harness instead of web/dist
set -euo pipefail
repo="$(cd "$(dirname "$0")/.." && pwd)"
derived="${repo}/ios/build/DerivedData"

if [[ "${SKIP_WEB:-0}" != "1" && -f "${repo}/web/package.json" ]]; then
  echo "==> building web/"
  (cd "${repo}/web" && { [[ -d node_modules ]] || bun install; } && bun run build)
fi

echo "==> generating Xcode project"
(cd "${repo}/ios" && xcodegen generate --quiet)

echo "==> building Release for iOS devices"
log="$(mktemp -t exocortex-ios-build)"
if ! xcodebuild -project "${repo}/ios/Exocortex.xcodeproj" -scheme Exocortex -configuration Release \
    -destination 'generic/platform=iOS' -derivedDataPath "${derived}" -allowProvisioningUpdates \
    ${EXO_EMBED_HARNESS:+EXO_EMBED_HARNESS=${EXO_EMBED_HARNESS}} build >"${log}" 2>&1; then
  grep -E "error:|\*\* BUILD" "${log}" || tail -40 "${log}"
  echo "build failed; full log: ${log}" >&2
  exit 1
fi
grep -E "Embedded web bundle" "${log}" || true
rm -f "${log}"
echo "${derived}/Build/Products/Release-iphoneos/Exocortex.app"
