# MDX decoder

`mdx.wasm` plays Sharp X68000 MDX songs and their PDX sample banks. It is built from
[mdxmini](https://github.com/mistydemeo/mdxmini) at revision
`003531a471c1955f4ed4357d0e2a6cba809c34a0` and `native/mdx_glue.c` with `native/mdx-build.sh`.

mdxmini is by milk.K, K.MAEKAWA and Missy.M (original MXDRV), Daisuke Nagano (mdxplay), BouKiCHi (mdxmini)
and Misty De Meo; its YM2151 emulator comes from MAME (Jarek Burczynski). It is licensed under the GNU General
Public License version 2 ([licence text](mdx.LICENSE.txt)), so `mdx.wasm` is distributed under the same licence.

This is the same MDX engine [webMDX](https://bitbucket.org/wothke/webmdx/) uses: 13 of its 16 mdxmini source
files are byte-identical to this revision, and the other three hold webMDX's own Emscripten interface.

Changes made by this build (2026-12-08): stdio file access is redirected to in-memory files, `nlg.c` is left out,
and `mdxmml_ym2151.c` skips key-on for tracks the player mutes. Three safety fixes are applied by the build
script: the samples per tick are computed in 64 bits (`mdxmini.c`; they overflowed at slow tempos and high sample
rates), a track whose loop has no duration ends instead of never returning (`mdxmml_ym2151.c`), and a PDX entry
that points past the file is refused before its declared size is allocated (`pdxfile.c`).

Further changes by the build script for the DJ decks (same date; a song at its own tempo sounds exactly as
before): the samples per sequencer tick follow a tempo scale set by the player (`mdxmini.c`), so a deck can be
beat matched without changing pitch; the length scan also leaves the song length in milliseconds
(`mdxmml_ym2151.c`; the player only returned whole seconds); and a decoded PDX bank can be kept when a song is
closed and handed to the next open (`mdxmini.c`), so a backward seek no longer decodes the bank again.

The complete corresponding source, with the build script and glue, is in [`mdx-source.tar.gz`](mdx-source.tar.gz).
