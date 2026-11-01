#!/bin/bash
# Installs and launches the built shell on the user's iPhone (cable or Wi-Fi).
#
#   scripts/install-ios.sh [path/to/Exocortex.app]
#   DEVICE=<CoreDevice id> scripts/install-ios.sh
#
# Same bundle id and Keychain item as the previous app, so it installs over it
# and keeps the SSH key already authorised on whale.
set -euo pipefail
repo="$(cd "$(dirname "$0")/.." && pwd)"
device="${DEVICE:-C35579AB-41FF-5D07-ADA3-1C169DD99CC4}"
app="${1:-${repo}/ios/build/DerivedData/Build/Products/Release-iphoneos/Exocortex.app}"
[[ -d "${app}" ]] || { echo "no app at ${app}; run scripts/build-ios.sh first" >&2; exit 1; }

echo "==> installing ${app} on ${device}"
xcrun devicectl device install app --device "${device}" "${app}"
echo "==> launching"
xcrun devicectl device process launch --device "${device}" dev.yeyito.exocortex-phone
echo "Check what it booted: bun scripts/publish.ts --status"
