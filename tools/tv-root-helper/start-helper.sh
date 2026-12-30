#!/usr/bin/env bash
# Deploy & start friday-tv-helper on the TV over ADB.
# Usage: start-helper.sh <tv-adb-target> [path-to-binary]
#
# - One-time per cold boot: runs `/data/local/tmp/rootnow chgrp shell /dev/uinput`
#   ONLY if /dev/uinput is not yet writable by shell.
# - Syncs X-TV-Token from local.friday.tvagent into /data/local/tmp/friday-tv-helper.token (0600).
# - Runs friday-tv-helper as unprivileged `shell` (uid 2000, u:r:shell:s0) under SELinux Enforcing.
set -euo pipefail

TARGET="${1:-}"
BIN_PATH="${2:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/build/friday-tv-helper}"

if [ -z "$TARGET" ]; then
  echo "Usage: $0 <host:5555> [binary_path]" >&2
  exit 1
fi

ADB_BIN="${ADB_BIN:-$(command -v adb || echo "$HOME/Android/Sdk/platform-tools/adb")}"
"$ADB_BIN" connect "$TARGET" >/dev/null

if [ -f "$BIN_PATH" ]; then
  "$ADB_BIN" -s "$TARGET" push "$BIN_PATH" /data/local/tmp/friday-tv-helper.new >/dev/null
  "$ADB_BIN" -s "$TARGET" shell 'chmod 0755 /data/local/tmp/friday-tv-helper.new'
fi

"$ADB_BIN" -s "$TARGET" shell '
set -e
# 1. Grant shell group access to /dev/uinput once per cold boot (zero persistent root)
if [ ! -w /dev/uinput ] && [ -x /data/local/tmp/rootnow ]; then
  /data/local/tmp/rootnow chgrp shell /dev/uinput >/dev/null 2>&1 || true
fi

# 2. Stop previous helper cleanly if running
if [ -f /data/local/tmp/friday-tv-helper.pid ]; then
  OLD_PID="$(cat /data/local/tmp/friday-tv-helper.pid 2>/dev/null || true)"
  if [ -n "$OLD_PID" ]; then
    kill "$OLD_PID" 2>/dev/null || true
    sleep 0.2
  fi
fi

if [ -f /data/local/tmp/friday-tv-helper.new ]; then
  mv -f /data/local/tmp/friday-tv-helper.new /data/local/tmp/friday-tv-helper
  chmod 0755 /data/local/tmp/friday-tv-helper
fi

# 3. Sync shared X-TV-Token from local.friday.tvagent without leaking to argv
TOK="$(am broadcast -a local.friday.tvagent.GET_TOKEN -n local.friday.tvagent/.TvAgentBootReceiver 2>/dev/null | sed -n "s/.*data=\"\([^\"]*\)\".*/\1/p" | head -n 1)"
if [ -n "$TOK" ]; then
  umask 077
  printf "%s\n" "$TOK" > /data/local/tmp/friday-tv-helper.token
  chmod 0600 /data/local/tmp/friday-tv-helper.token
fi

# 4. Launch resident helper in background as unprivileged shell under SELinux Enforcing
/data/local/tmp/friday-tv-helper --daemon
sleep 0.4
if [ -f /data/local/tmp/friday-tv-helper.pid ]; then
  PID="$(cat /data/local/tmp/friday-tv-helper.pid)"
  # Move helper out of adbd service cgroup if rootnow is available so even manual adbd restarts keep helper alive
  if [ -x /data/local/tmp/rootnow ] && [ -f /sys/fs/cgroup/cgroup.procs ]; then
    /data/local/tmp/rootnow sh -c "echo $PID > /sys/fs/cgroup/cgroup.procs" >/dev/null 2>&1 || true
  fi
  echo "helper_pid=$PID enforce=$(getenforce) uinput_writable=$(test -w /dev/uinput && echo yes || echo no)"
else
  echo "ERROR: helper pid file missing" >&2
  exit 1
fi
'
