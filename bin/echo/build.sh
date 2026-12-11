#!/usr/bin/env bash
# 把回音消除（echo.c＋SpeexDSP）編成靜態函式庫：收音小幫手（bin/build-mic-capture.sh）和測試都用這一份。
# 用法：bin/echo/build.sh <輸出的 .a> [給編譯器的參數…，例如 -target arm64-apple-macos14]；編譯器用 $CC（預設 cc）
set -euo pipefail
OUT="$1"
shift
DIR="$(cd "$(dirname "$0")" && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
for src in "$DIR/echo.c" "$DIR"/speexdsp/*.c; do
  "${CC:-cc}" -O2 -DHAVE_CONFIG_H -I"$DIR" -I"$DIR/speexdsp" "$@" -c "$src" -o "$TMP/$(basename "${src%.c}").o"
done
rm -f "$OUT"
ar rcs "$OUT" "$TMP"/*.o
