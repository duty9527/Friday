#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUILD_DIR="$SCRIPT_DIR/build"
SDK_ROOT="${ANDROID_SDK_ROOT:-${ANDROID_HOME:-$HOME/Android/Sdk}}"

NDK_BIN=""
if [ -d "$SDK_ROOT/ndk" ]; then
  LATEST_NDK="$(find "$SDK_ROOT/ndk" -mindepth 1 -maxdepth 1 -type d | sort -V | tail -n 1)"
  if [ -n "$LATEST_NDK" ]; then
    CAND="$LATEST_NDK/toolchains/llvm/prebuilt/linux-x86_64/bin/armv7a-linux-androideabi23-clang"
    if [ -x "$CAND" ]; then
      NDK_BIN="$CAND"
    fi
  fi
fi

if [ -z "$NDK_BIN" ]; then
  echo "ERROR: Android NDK armv7a-linux-androideabi23-clang not found under $SDK_ROOT/ndk" >&2
  exit 1
fi

mkdir -p "$BUILD_DIR"
echo "Compiling friday-tv-helper with $NDK_BIN..."
"$NDK_BIN" \
  -static \
  -O2 \
  -Wall -Wextra -Werror \
  -o "$BUILD_DIR/friday-tv-helper" \
  "$SCRIPT_DIR/friday-tv-helper.c"

if command -v llvm-strip >/dev/null 2>&1; then
  llvm-strip "$BUILD_DIR/friday-tv-helper" || true
elif [ -x "$(dirname "$NDK_BIN")/llvm-strip" ]; then
  "$(dirname "$NDK_BIN")/llvm-strip" "$BUILD_DIR/friday-tv-helper" || true
fi

ls -lh "$BUILD_DIR/friday-tv-helper"
file "$BUILD_DIR/friday-tv-helper"
