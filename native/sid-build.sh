#!/usr/bin/env bash
# Rebuild the isolated SIDLite reactor with wasi-sdk (34 or later, for C++ exceptions), without Commodore ROMs.
# The two -mllvm options keep the catch handlers through LTO: without them every C++ exception left the module.
# Usage: WASI_SDK=/path/to/wasi-sdk-34.0 LIBSIDPLAYFP=/path/to/patched/libsidplayfp-3.1.1 bash sid-build.sh [output.wasm]
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
: "${WASI_SDK:?set WASI_SDK to a wasi-sdk 34 folder}"
: "${LIBSIDPLAYFP:?point this at the patched libsidplayfp-3.1.1 directory from sid-source.tar.gz}"
output="$(realpath -m "${1:-$here/../public/console/sid.wasm}")"

cd "$LIBSIDPLAYFP"
test -r src/psiddrv.bin
test -r src/sidtune/sidplayer1.bin
grep -q 'SIDLite buffer capacity guards' src/builders/sidlite-builder/sidlite-emu.cpp

generated="$(mktemp -d)"
trap 'find "$generated" -depth -delete' EXIT
mkdir -p "$generated/sidplayfp"
sed 's/@LIB_MAJOR@/3/g; s/@LIB_MINOR@/1/g; s/@LIB_LEVEL@/1/g' src/sidplayfp/sidversion.h.in >"$generated/sidplayfp/sidversion.h"
sed 's/@HAVE_BUILTIN_EXPECT@/1/g' src/builders/sidlite-builder/sidlite/sl_defs.h.in >"$generated/sl_defs.h"

mapfile -t sources < <(awk '
    /^(src_libsidplayfp_la|src_builders_sidlite_builder_sidlite_libsidlite_la|src_builders_sidlite_builder_libsidplayfp_sidlite_la)_SOURCES =/ { active=1; next }
    active && /\.cpp[[:space:]]*(\\)?$/ { print $1 }
    active && !/\\$/ { active=0 }
' Makefile.am)

exports=(malloc free dj_open dj_render dj_duration dj_close dj_seek dj_seekable dj_title dj_tracks dj_track dj_set_track
  dj_voices dj_mute dj_voice_name dj_meters)
"$WASI_SDK/bin/clang++" --target=wasm32-wasip1 --sysroot="$WASI_SDK/share/wasi-sysroot" -std=c++23 -O3 -flto \
    -fwasm-exceptions -mexec-model=reactor \
    -DNDEBUG -DHAVE_CXX23 '-DPACKAGE_NAME="libsidplayfp"' '-DPACKAGE_VERSION="3.1.1"' '-DVERSION="3.1.1"' \
    '-DPACKAGE_URL="https://github.com/libsidplayfp/libsidplayfp"' \
    -DHAVE_STRCASECMP=1 -DHAVE_STRNCASECMP=1 -DHAVE_BUILTIN_EXPECT=1 \
    -I"$generated" -I"$generated/sidplayfp" -Isrc -Isrc/sidtune \
    "${sources[@]}" "$here/sid_glue.cpp" -o "$output" -lunwind "${exports[@]/#/-Wl,--export=}" -Wl,--strip-all \
    -Wl,-mllvm,-wasm-enable-eh -Wl,-mllvm,-exception-model=wasm
ls -l "$output"
