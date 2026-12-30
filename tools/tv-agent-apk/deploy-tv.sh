#!/usr/bin/env bash
# Deploy friday-tv-agent.apk v3.1.0 and friday-tv-helper v1.1.0 to the TV over ADB.
# Usage: deploy-tv.sh <host:5555>
set -euo pipefail

TARGET="${1:-}"
if [ -z "$TARGET" ]; then
  echo "Usage: $0 <host:5555>" >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
APK_PATH="$SCRIPT_DIR/build/friday-tv-agent.apk"
HELPER_SCRIPT="$REPO_ROOT/tools/tv-root-helper/start-helper.sh"
HELPER_BIN="$REPO_ROOT/tools/tv-root-helper/build/friday-tv-helper"
ADB_BIN="${ADB_BIN:-$(command -v adb || echo "$HOME/.local/bin/adb")}"

if [ ! -f "$APK_PATH" ]; then
  echo "ERROR: APK not found at $APK_PATH (run tools/tv-agent-apk/build.sh first)" >&2
  exit 1
fi

"$ADB_BIN" connect "$TARGET"
"$ADB_BIN" -s "$TARGET" install -r "$APK_PATH"
"$ADB_BIN" -s "$TARGET" shell 'pm grant local.friday.tvagent android.permission.WRITE_SECURE_SETTINGS 2>/dev/null || true'
"$ADB_BIN" -s "$TARGET" shell 'am broadcast -a local.friday.tvagent.ENSURE_READY -n local.friday.tvagent/.TvAgentBootReceiver'

if [ -x "$HELPER_SCRIPT" ] && [ -f "$HELPER_BIN" ]; then
  ADB_BIN="$ADB_BIN" bash "$HELPER_SCRIPT" "$TARGET" "$HELPER_BIN"
fi
echo "TV deploy complete for $TARGET"
