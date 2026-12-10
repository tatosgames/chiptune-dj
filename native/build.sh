#!/usr/bin/env bash
# Builds public/xmp.wasm from libxmp + xmp_glue.c with wasi-sdk (no Emscripten needed).
# Usage: WASI_SDK=/path/to/wasi-sdk-25.0 LIBXMP=/path/to/libxmp ./native/build.sh
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
: "${WASI_SDK:?set WASI_SDK to the wasi-sdk folder}"
: "${LIBXMP:?set LIBXMP to a libxmp source checkout}"
cd "$LIBXMP"
SRCS=$(python3 - <<'PY'
import re
t = open('cmake/libxmp-sources.cmake').read()
out = []
for name, body in re.findall(r'set\((\w+)\s+(.*?)\)', t, re.S):
    if name in ('LIBXMP_SRC_LIST', 'LIBXMP_SRC_LIST_PROWIZARD'):
        out += [f for f in body.split() if f.endswith('.c')]
skip = ('win32.c', 'mkstemp.c', 'tempfile.c', 'depackers')
print(' '.join(f for f in out if not any(s in f for s in skip)))
PY
)
"$WASI_SDK/bin/clang" --target=wasm32-wasip1 -O3 -flto -mexec-model=reactor \
  -DLIBXMP_NO_DEPACKERS -D_REENTRANT -Iinclude -Isrc \
  $SRCS "$HERE/xmp_glue.c" -Wl,--strip-all -o "$HERE/../public/xmp.wasm"
ls -la "$HERE/../public/xmp.wasm"
