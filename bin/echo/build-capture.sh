#!/usr/bin/env bash
# 編濾掉電腦播的聲音的收音小幫手：bin/echo/capture.swift 加上回音消除（echo.cc＋WebRTC）。listen.mjs 第一次用、app/package.sh 打包都用這一份。
# 用法：bin/echo/build-capture.sh <輸出路徑> [給 swiftc、clang 的參數…，例如 -target arm64-apple-macos14]
set -euo pipefail
OUT="$1"
shift
DIR="$(cd "$(dirname "$0")" && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
CC=/usr/bin/clang CXX=/usr/bin/clang++ "$DIR/build.sh" "$TMP/echo.a" "$@"
/usr/bin/swiftc -O "$@" -import-objc-header "$DIR/echo.h" "$DIR/capture.swift" "$TMP/echo.a" -lc++ -o "$OUT"
