#!/usr/bin/env bash
# Game Boy Advance decoder for Web Audio. See gsf-NOTICES.md for source revisions.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
: "${WASI_SDK:?set WASI_SDK to wasi-sdk 25}"
: "${VIOGSF:?set VIOGSF to the pinned ViOGSF checkout}"
: "${PSFLIB:?set PSFLIB to the pinned PSFLib source folder}"
: "${ZLIB:?set ZLIB to the pinned zlib checkout}"
tmp="$(mktemp -d)"
trap 'rm -rf -- "$tmp"' EXIT
cp -R "$VIOGSF/vbam" "$tmp/"
# ViOGSF's register calling convention attribute is specific to x86.
sed -i 's/__attribute__((regparm(2)))//' "$tmp/vbam/gba/GBAcpu.h"

# Cap PSF executable expansion to a 32 MiB GBA ROM plus its 12-byte header.
python3 - "$PSFLIB/psflib.c" "$tmp/psflib.c" <<'PY'
from pathlib import Path
import sys

source = Path(sys.argv[1]).read_text()
def replace(before, after):
    global source
    if source.count(before) != 1:
        raise SystemExit("Unexpected PSFLib revision")
    source = source.replace(before, after)
replace("exe_decompressed_size = try_exe_decompressed_size = exe_compressed_size * 3;",
        """try_exe_decompressed_size = exe_compressed_size * 3;
        if (try_exe_decompressed_size > 32 * 1024 * 1024 + 12)
            try_exe_decompressed_size = 32 * 1024 * 1024 + 12;
        exe_decompressed_size = try_exe_decompressed_size;""")
replace("if (try_exe_decompressed_size < 1 * 1024 * 1024)",
        """if (try_exe_decompressed_size >= 32 * 1024 * 1024 + 12)
            goto error_free_tags;
        if (try_exe_decompressed_size < 1 * 1024 * 1024)""")
replace("else\n\t\t\t\ttry_exe_decompressed_size += try_exe_decompressed_size;",
        """else
            try_exe_decompressed_size += try_exe_decompressed_size;
        if (try_exe_decompressed_size > 32 * 1024 * 1024 + 12)
            try_exe_decompressed_size = 32 * 1024 * 1024 + 12;""")
Path(sys.argv[2]).write_text(source)
PY

flags=(--target=wasm32-wasip1 -O3 -flto -fno-strict-aliasing -DNDEBUG)
objects=()
for source in "$tmp/psflib.c" "$ZLIB"/{adler32,crc32,inffast,inflate,inftrees,uncompr,zutil}.c; do
  object="$tmp/$(basename "$source" .c).o"
  "$WASI_SDK/bin/clang" "${flags[@]}" -I"$PSFLIB" -I"$ZLIB" -c "$source" -o "$object"
  objects+=("$object")
done
exports=()
for symbol in malloc free dj_file dj_clear_files dj_open dj_render dj_duration dj_close dj_seek dj_voices dj_voice_name dj_mute dj_meters; do
  exports+=("-Wl,--export=$symbol")
done
mkdir -p "$HERE/../public/console"
"$WASI_SDK/bin/clang++" "${flags[@]}" -std=c++17 -fno-exceptions -mexec-model=reactor \
  -I"$tmp" -I"$PSFLIB" "$tmp"/vbam/{apu,gba}/*.cpp "${objects[@]}" "$HERE/gsf_glue.cpp" \
  "${exports[@]}" -Wl,--max-memory=268435456 -Wl,--strip-all -o "$HERE/../public/console/gsf.wasm"
