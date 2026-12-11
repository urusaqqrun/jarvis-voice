#!/usr/bin/env bash
# 編收音小幫手：bin/mic-capture.swift 加上回音消除（bin/echo）。listen.mjs 第一次用、app/package.sh 打包都用這一份。
# 用法：bin/build-mic-capture.sh <輸出路徑> [給 swiftc、clang 的參數…，例如 -target arm64-apple-macos14]
set -euo pipefail
OUT="$1"
shift
DIR="$(cd "$(dirname "$0")" && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
CC=/usr/bin/clang CXX=/usr/bin/clang++ "$DIR/echo/build.sh" "$TMP/echo.a" "$@"
/usr/bin/swiftc -O "$@" -import-objc-header "$DIR/echo/echo.h" "$DIR/mic-capture.swift" "$TMP/echo.a" -lc++ -o "$OUT"
