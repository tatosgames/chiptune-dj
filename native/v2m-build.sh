#!/usr/bin/env bash
# Farbrausch V2M decoder for Web Audio. See public/console/v2m-NOTICE.md for the source revision.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
: "${WASI_SDK:?set WASI_SDK to wasi-sdk 25}"
: "${WEBV2M:?set WEBV2M to the webV2M checkout}"
tmp="$(mktemp -d)"
trap 'rm -rf -- "$tmp"' EXIT
cp "$WEBV2M"/src/*.cpp "$WEBV2M"/src/*.h "$tmp/"

# Two additions to the synth's channel loop: a peak per channel for the strips, and silencing muted channels.
python3 - "$tmp/synth_core.cpp" <<'PY'
from pathlib import Path
import sys
path = Path(sys.argv[1])
source = path.read_text()
before = "            chansw[chan].process(nsamples);\n"
if source.count(before) != 1:
    raise SystemExit("Unexpected webV2M revision")
source = source.replace(before, """            {
                extern unsigned int v2_mute_mask;
                extern float v2_chan_level[16];
                float peak = 0.0f;
                for (int i = 0; i < nsamples; i++)
                {
                    float a = fabsf(instance.chanbuf[i].l) + fabsf(instance.chanbuf[i].r);
                    if (a > peak) peak = a;
                }
                if (peak > v2_chan_level[chan]) v2_chan_level[chan] = peak;
                if (v2_mute_mask & (1u << chan)) memset(instance.chanbuf, 0, nsamples * sizeof(StereoSample));
            }
""" + before)
path.write_text(source)
PY

flags=(--target=wasm32-wasip1 -O3 -flto -fno-strict-aliasing -DNDEBUG -DEMSCRIPTEN -DRONAN -DNO_DEBUG_LOGS -w -I"$tmp")
mkdir -p "$HERE/../public/console"
"$WASI_SDK/bin/clang++" "${flags[@]}" -std=c++14 -fno-exceptions -mexec-model=reactor \
  "$tmp"/{scope,ronan,v2mplayer,v2mconv,synth_core,sounddef}.cpp "$HERE/v2m_glue.cpp" \
  -Wl,--export=malloc -Wl,--export=free -Wl,--max-memory=268435456 -Wl,--strip-all \
  -o "$HERE/../public/console/v2m.wasm"
