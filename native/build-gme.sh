#!/usr/bin/env bash
# Builds public/console/gme.wasm from Game_Music_Emu and the local wrapper.
# Usage: WASI_SDK=/path/to/wasi-sdk-25.0 GME=/path/to/game-music-emu ./native/build-gme.sh
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
: "${WASI_SDK:?set WASI_SDK to the wasi-sdk folder}"
: "${GME:?set GME to a game-music-emu source checkout}"
BUILD="$GME/build-wasi"
OBJ="$BUILD/obj"
CC="$WASI_SDK/bin/clang"
CXX="$WASI_SDK/bin/clang++"
FLAGS=(--target=wasm32-wasip1 -O3 -flto -fwrapv -fno-exceptions -fno-rtti -DGEN_TYPES_H -DBLARGG_LITTLE_ENDIAN=1 -DVGM_YM2612_NUKED)

mkdir -p "$OBJ/gme"
cp "$GME/gme/gme_types.h" "$OBJ/gen_types.h"
"$CC" --target=wasm32-wasip1 -O3 -flto -I"$GME/gme" -c "$GME/gme/ext/emu2413.c" -o "$OBJ/emu2413.o"
for source in "$GME"/gme/*.cpp; do
  case "$source" in
    *Ym2612_MAME.cpp|*Ym2612_GENS.cpp) continue ;;
  esac
  "$CXX" "${FLAGS[@]}" -I"$OBJ" -I"$GME/gme" -c "$source" -o "$OBJ/gme/$(basename "${source%.cpp}").o"
done

mkdir -p "$HERE/../public/console"
"$CXX" "${FLAGS[@]}" -mexec-model=reactor -I"$OBJ" -I"$GME/gme" \
  "$HERE/gme_glue.cpp" "$OBJ/gme"/*.o "$OBJ/emu2413.o" \
  -Wl,--strip-all -Wl,--export-memory -Wl,--export=malloc -Wl,--export=free \
  -o "$HERE/../public/console/gme.wasm"
ls -lh "$HERE/../public/console/gme.wasm"
