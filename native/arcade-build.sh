#!/usr/bin/env bash
# Builds three arcade sound cores and the VGM reader as a WASI reactor.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
: "${WASI_SDK:?set WASI_SDK to wasi-sdk 25}"
: "${LIBVGM:?set LIBVGM to the pinned libvgm checkout}"
: "${YMFM:?set YMFM to the pinned ymfm checkout}"
tmp="$(mktemp -d)"
trap 'rm -rf -- "$tmp"' EXIT
flags=(--target=wasm32-wasip1 -O3 -flto -DNDEBUG)
objects=()
for core in multipcm okiadpcm okim6295; do
  object="$tmp/$core.o"
  "$WASI_SDK/bin/clang" "${flags[@]}" -c "$LIBVGM/emu/cores/$core.c" -o "$object"
  objects+=("$object")
done
exports=()
for symbol in malloc free dj_open dj_render dj_duration dj_close dj_seek dj_tempo dj_voices dj_mute dj_meters dj_voice_name; do
  exports+=("-Wl,--export=$symbol")
done
mkdir -p "$HERE/../public/console"
"$WASI_SDK/bin/clang++" "${flags[@]}" -std=c++17 -fno-exceptions -mexec-model=reactor \
  -I"$LIBVGM" -I"$YMFM/src" "$HERE/arcade_glue.cpp" "$YMFM/src/ymfm_opm.cpp" "${objects[@]}" \
  "${exports[@]}" -Wl,--max-memory=134217728 -Wl,--strip-all -o "$HERE/../public/console/arcade.wasm"
