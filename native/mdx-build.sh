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
      "data->samples = dj_tick_samples(data->mdx->dsp_speed, frame);", 2)
patch("mdxmml_ym2151.c", "count=set_new_event( i, data );",
      "count=set_new_event( i, data ); if ( ++dj_guard > 65536 ) { count = -1; break; }", 2)
patch("mdxmml_ym2151.c", "count--;\n", "count--; int dj_guard = 0;\n", 2)
patch("pdxfile.c", "      if ( size<=0 || address<0) {",
      "      if ( size>0 && address>=0 && ( address>buflen || size>buflen-address+2 ) ) goto error_end;\n      if ( size<=0 || address<0) {", 1)
PY

# For the DJ decks (the output of a song at its own tempo is unchanged):
# - the samples per tick follow dj_mdx_tick_scale, so a deck can be beatmatched;
# - the length scan also leaves the length in milliseconds (the player only returned whole seconds);
# - a decoded PDX bank can be kept when the song is closed and given to the next open (backward seeks reopen).
python3 - "$tmp" <<'PY'
from pathlib import Path
import sys
root = Path(sys.argv[1])
def patch(name, before, after, count=1):
    path = root / name
    source = path.read_text(errors="surrogateescape")
    if source.count(before) != count:
        raise SystemExit(f"Unexpected mdxmini revision ({name})")
    path.write_text(source.replace(before, after), errors="surrogateescape")
patch("mdxmini.c", "static PDX_DATA* _get_pdx(MDX_DATA* mdx, char* mdxpath);",
      """static PDX_DATA* _get_pdx(MDX_DATA* mdx, char* mdxpath);
PDX_DATA *dj_pdx_cache = NULL;
int dj_pdx_keep = 0;
extern int dj_mdx_tick_scale;
static int dj_tick_samples(int rate, int frame) {
  long long samples = (long long)rate * frame;
  if (dj_mdx_tick_scale != 65536) samples = samples * dj_mdx_tick_scale >> 16;
  samples /= 1000000;
  return samples < 1 && dj_mdx_tick_scale != 65536 ? 1 : (int)samples;
}""")
patch("mdxmini.c", "    mdx_close_pdx( data->pdx );", "    if (!dj_pdx_keep) mdx_close_pdx( data->pdx );")
patch("mdxmini.c", "  if ( mdx->haspdx == FLAG_FALSE ) goto no_pdx_file;",
      "  if ( mdx->haspdx == FLAG_FALSE ) goto no_pdx_file;\n  if ( dj_pdx_cache ) { pdx = dj_pdx_cache; goto get_pdx_file; }")
patch("mdxmml_ym2151.c", "  sec = (int)self->mdx->elapsed_time / 1000000;",
      "  sec = (int)self->mdx->elapsed_time / 1000000;\n  { extern int dj_mdx_length_ms; dj_mdx_length_ms = (int)(self->mdx->elapsed_time / 1000); }")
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
