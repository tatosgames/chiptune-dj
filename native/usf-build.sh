#!/usr/bin/env bash
# Nintendo 64 decoder for Web Audio. See usf-NOTICES.md for source revisions.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
: "${WASI_SDK:?set WASI_SDK to wasi-sdk 25}"
: "${CHIP_PLAYER_JS:?set CHIP_PLAYER_JS to the pinned Chip Player JS checkout}"
: "${ZLIB:?set ZLIB to the pinned zlib checkout}"
USF="$CHIP_PLAYER_JS/lazyusf2"
PSF="$CHIP_PLAYER_JS/psflib"
mapfile -t sources < <(python3 - "$USF" <<'PY'
import pathlib
import re
import sys

root = pathlib.Path(sys.argv[1])
cmake = (root / "CMakeLists.txt").read_text()
sources = re.search(r"set\(SOURCES\s+([^)]*)\)", cmake).group(1).split()
for source in (*sources, "r4300/empty_dynarec.c"):
    print(root / source)
PY
)
zlib_sources=()
for name in adler32 crc32 inffast inflate inftrees uncompr zutil; do
  zlib_sources+=("$ZLIB/$name.c")
done
exports=()
for symbol in malloc free dj_file dj_clear_files dj_open dj_render dj_duration dj_close dj_seek; do
  exports+=("-Wl,--export=$symbol")
done
mkdir -p "$HERE/../public/console"
# WASM has fixed rounding; WASI fesetround rejects these unsupported modes.
# The interpreter includes the mmap header, but the JIT using mmap is disabled.
"$WASI_SDK/bin/clang" --target=wasm32-wasip1 -O3 -flto -fno-strict-aliasing -mexec-model=reactor \
  -DNDEBUG -D_WASI_EMULATED_MMAN -DFE_TOWARDZERO=1 -DFE_UPWARD=2 -DFE_DOWNWARD=3 \
  -I"$USF" -I"$PSF" -I"$ZLIB" \
  "${sources[@]}" "$PSF/psflib.c" "${zlib_sources[@]}" "$HERE/usf_glue.c" \
  "${exports[@]}" -Wl,--strip-all -o "$HERE/../public/console/usf.wasm"
