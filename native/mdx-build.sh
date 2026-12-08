#!/usr/bin/env bash
# Sharp X68000 MDX decoder for Web Audio. See mdx-NOTICES.md for the source revision.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
: "${WASI_SDK:?set WASI_SDK to wasi-sdk 25}"
: "${MDXMINI:?set MDXMINI to the pinned mdxmini checkout}"
tmp="$(mktemp -d)"
trap 'rm -rf -- "$tmp"' EXIT
cp "$MDXMINI"/src/*.c "$MDXMINI"/src/*.h "$MDXMINI"/src/*.dat "$tmp/"
rm -f "$tmp/nlg.c"

# Muted tracks keep their note (for timing) but never key on.
python3 - "$tmp/mdxmml_ym2151.c" <<'PY'
from pathlib import Path
import sys
path = Path(sys.argv[1])
source = path.read_text()
before = "  if ( mdx->track[track].phase != MDX_PAN_N ) {\n    if ( track<8 ){"
if source.count(before) != 1:
    raise SystemExit("Unexpected mdxmini revision")
source = source.replace(before, "  if ( dj_mdx_mute_mask & (1u << track) ) return;\n" + before)
source = source.replace("static void note_off( int, songdata * );",
                        "extern unsigned int dj_mdx_mute_mask;\nstatic void note_off( int, songdata * );", 1)
path.write_text(source)
PY

# Safety fixes for files the player cannot survive (the output of every song it could already play is unchanged):
# - the samples per tick overflowed 32 bits at slow tempos and high sample rates, then wrote out of bounds;
# - a loop with no duration never returned;
# - a PDX entry pointing past the file allocated its declared size before failing.
python3 - "$tmp" <<'PY'
from pathlib import Path
import sys
root = Path(sys.argv[1])
def patch(name, before, after, count):
    path = root / name
    source = path.read_text(errors="surrogateescape")
    if source.count(before) != count:
        raise SystemExit(f"Unexpected mdxmini revision ({name})")
    path.write_text(source.replace(before, after), errors="surrogateescape")
patch("mdxmini.c", "data->samples = (data->mdx->dsp_speed * frame)/1000000;",
      "data->samples = (int)(((long long)data->mdx->dsp_speed * frame)/1000000);", 2)
patch("mdxmml_ym2151.c", "count=set_new_event( i, data );",
      "count=set_new_event( i, data ); if ( ++dj_guard > 65536 ) { count = -1; break; }", 2)
patch("mdxmml_ym2151.c", "count--;\n", "count--; int dj_guard = 0;\n", 2)
patch("pdxfile.c", "      if ( size<=0 || address<0) {",
      "      if ( size>0 && address>=0 && ( address>buflen || size>buflen-address+2 ) ) goto error_end;\n      if ( size<=0 || address<0) {", 1)
PY

# mdxmini reads the song and the PDX bank with stdio; route those calls to the in-memory files of mdx_glue.c.
cat > "$tmp/memfs.h" <<'H'
#include <stdio.h>
FILE *mem_fopen(const char *path, const char *mode);
size_t mem_fread(void *out, size_t size, size_t count, FILE *stream);
int mem_fseek(FILE *stream, long offset, int whence);
long mem_ftell(FILE *stream);
int mem_fclose(FILE *stream);
#define fopen mem_fopen
#define fread mem_fread
#define fseek mem_fseek
#define ftell mem_ftell
#define fclose mem_fclose
H

flags=(--target=wasm32-wasip1 -O3 -flto -fno-strict-aliasing -DNDEBUG -w -I"$tmp")
objects=()
for source in "$tmp"/*.c; do
  object="${source%.c}.o"
  extra=()
  case "$(basename "$source")" in mdxfile.c|mdxmini.c) extra=(-include "$tmp/memfs.h");; esac
  "$WASI_SDK/bin/clang" "${flags[@]}" "${extra[@]}" -c "$source" -o "$object"
  objects+=("$object")
done
mkdir -p "$HERE/../public/console"
"$WASI_SDK/bin/clang" "${flags[@]}" -mexec-model=reactor "${objects[@]}" "$HERE/mdx_glue.c" \
  -Wl,--export=malloc -Wl,--export=free -Wl,--max-memory=134217728 -Wl,--strip-all \
  -o "$HERE/../public/console/mdx.wasm"
