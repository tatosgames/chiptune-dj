# Game Music Emu notice

`gme.wasm` is built from Game Music Emu 0.6.6 at revision
`579fc3b64ae20fe3c1adbd4561c44c9f222136b9` and `native/gme_glue.cpp`.

Game Music Emu is licensed under GNU Lesser General Public License version 2.1.
The complete license is in `gme.LICENSE.txt`. `gme-source.tar.gz` contains the
exact Game Music Emu source checkout, wrapper and build script for this WASM.

Rebuild after extracting that archive:

```bash
WASI_SDK=/path/to/wasi-sdk-25 GME="$PWD/game-music-emu" bash native/build-gme.sh
```

The result is `public/console/gme.wasm`.

This build enables AY, GBS, GYM, HES, KSS, NSF, NSFE, SAP, SPC, SP2 and raw
VGM. The application expands VGZ before passing it to this decoder. Compressed
SP2 input is unavailable in this build.
