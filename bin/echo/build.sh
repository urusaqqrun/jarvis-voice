#!/usr/bin/env bash
# 把回音消除（echo.cc＋WebRTC 的 AudioProcessing）編成靜態函式庫：濾掉電腦播的聲音的收音小幫手（bin/echo/build-capture.sh）和測試都用這一份。
# 用法：bin/echo/build.sh <輸出的 .a> [給編譯器的參數…，例如 -target arm64-apple-macos14]；用 $CC、$CXX（預設 cc、c++）
# 要編的檔案在 sources.txt：每個平台都編的，和只在 x86_64（SSE2、AVX2）、arm64（NEON）編的分開列。
# 原始碼取自 webrtc-audio-processing 2.1 與 abseil 20240722.0，只放用得到的檔案（見 webrtc-audio-processing/README.md）。
set -euo pipefail
OUT="$1"
shift
DIR="$(cd "$(dirname "$0")" && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

ARCH="$(uname -m)"
for arg in "$@"; do
  case "$arg" in arm64-*|aarch64-*) ARCH=arm64 ;; x86_64-*) ARCH=x86_64 ;; esac
done
case "$ARCH" in arm64|aarch64) ARCH=arm64; ARCH_DEFS="-DWEBRTC_ARCH_ARM64 -DWEBRTC_HAS_NEON" ;; *) ARCH_DEFS="-DWEBRTC_ENABLE_AVX2" ;; esac
# Linux 要 _GNU_SOURCE 才有 M_PI（pffft 用到）
case "$(uname -s)" in Darwin) OS_DEFS="-DWEBRTC_MAC" ;; *) OS_DEFS="-DWEBRTC_LINUX -D_GNU_SOURCE" ;; esac

# 這個平台要編的檔案：「檔案\0額外參數\0」一對一對
section="all"
flags=""
while IFS= read -r line; do
  case "$line" in
    ''|'#'*) continue ;;
    '['*']') read -r section flags <<<"${line//[\[\]]/}"; continue ;;
  esac
  # 沒有額外參數也給一個（xargs 會丟掉空的，對不起來）
  if [[ "$section" == all || "$section" == "$ARCH" ]]; then printf '%s\0%s\0' "$line" "${flags:--O2}"; fi
done < "$DIR/sources.txt" > "$TMP/list"

export DIR TMP CC="${CC:-cc}" CXX="${CXX:-c++}" EXTRA="$*"
export DEFS="-O2 -DNDEBUG -DWEBRTC_POSIX $OS_DEFS $ARCH_DEFS -DWEBRTC_APM_DEBUG_DUMP=0"
export INCLUDES="-I$DIR -I$DIR/webrtc-audio-processing -I$DIR/webrtc-audio-processing/webrtc -I$DIR/abseil"
JOBS="$(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 4)"
xargs -0 -n 2 -P "$JOBS" bash -c '
  set -e
  src="$1"; extra="$2"; obj="$TMP/$(echo "$src" | tr / _).o"
  case "$src" in
    *.c) "$CC" -std=c11 $DEFS $INCLUDES $extra $EXTRA -c "$DIR/$src" -o "$obj" ;;
    *) "$CXX" -std=c++17 $DEFS $INCLUDES $extra $EXTRA -c "$DIR/$src" -o "$obj" ;;
  esac
' _ < "$TMP/list"
rm -f "$OUT"
ar rcs "$OUT" "$TMP"/*.o
