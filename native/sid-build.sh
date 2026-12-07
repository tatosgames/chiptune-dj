#!/usr/bin/env bash
# Rebuild the isolated SIDLite reactor without Embind or original Commodore ROMs.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
: "${LIBSIDPLAYFP:?point this at the patched libsidplayfp-3.1.1 directory from sid-source.tar.gz}"
compiler="${EMXX:-em++}"
output="${1:-$here/../public/console/sid.wasm}"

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

"$compiler" -std=c++23 -O3 -flto --no-entry -fwasm-exceptions \
    -DNDEBUG -DHAVE_CXX23 '-DPACKAGE_NAME="libsidplayfp"' '-DPACKAGE_VERSION="3.1.1"' '-DVERSION="3.1.1"' \
    '-DPACKAGE_URL="https://github.com/libsidplayfp/libsidplayfp"' \
    -DHAVE_STRCASECMP=1 -DHAVE_STRNCASECMP=1 -DHAVE_BUILTIN_EXPECT=1 \
    -I"$generated" -I"$generated/sidplayfp" -Isrc -Isrc/sidtune \
    -sSTANDALONE_WASM=1 -sALLOW_MEMORY_GROWTH=1 -sMAXIMUM_MEMORY=33554432 \
    -sEXPORTED_FUNCTIONS=_malloc,_free,_dj_open,_dj_render,_dj_duration,_dj_close,_dj_seek,_dj_seekable,_dj_title \
    "${sources[@]}" "$here/sid_glue.cpp" -o "$output"
