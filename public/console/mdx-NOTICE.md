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
and `mdxmml_ym2151.c` skips key-on for tracks the player mutes. The complete corresponding source, with the
build script and glue, is in [`mdx-source.tar.gz`](mdx-source.tar.gz).
