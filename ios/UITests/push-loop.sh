#!/bin/sh
# Host side of ShellUITests.testNotificationTapFromBackground: a remote
# notification (body "Tap me", thread "harness") to the app every few seconds
# until killed. Usage: UITests/push-loop.sh <simulator udid> [interval]
udid=${1:?simulator udid}
interval=${2:-5}
payload=$(mktemp -t exo-push).json
cat > "$payload" <<'JSON'
{"aps":{"alert":{"title":"Harness","body":"Tap me"},"thread-id":"harness","sound":"default"},"exoData":"{\"from\":\"push-loop\"}"}
JSON
trap 'rm -f "$payload"' EXIT
while :; do
  xcrun simctl push "$udid" dev.yeyito.exocortex-phone "$payload" >/dev/null 2>&1
  sleep "$interval"
done
