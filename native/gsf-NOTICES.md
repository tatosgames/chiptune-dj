# Game Boy Advance GSF decoder

The standalone WASI decoder embeds ViOGSF's VisualBoyAdvance-M audio emulator, PSFLib, and zlib. Its [licence notices](../public/console/gsf.LICENSE.txt) and [corresponding source archive](../public/console/gsf.source.tar.gz) accompany the WASM.

- [ViOGSF revision 68a1a1d](https://github.com/joshbarrass/viogsf/tree/68a1a1d5b153adb77c564d3762d3c719797a1e51) includes GPL-2.0-or-later VisualBoyAdvance-M and LGPL-2.1-or-later audio components.
- [PSFLib at Chip Player JS revision 5e25afd](https://github.com/mmontag/chip-player-js/tree/5e25afd6d50ecd5de1a52e01d36ac1e74feccb53/psflib) is under MIT.
- [zlib 1.3.1 revision 51b7f2a](https://github.com/madler/zlib/tree/51b7f2abdade71cd9bb0e7a373ef2610ec6f9daf) is under the zlib licence.
- The compiler is [wasi-sdk 25](https://github.com/WebAssembly/wasi-sdk/releases/tag/wasi-sdk-25).

Run the following command at the root of the extracted source archive:

```bash
WASI_SDK=/path/to/wasi-sdk-25 VIOGSF="$PWD/viogsf" PSFLIB="$PWD/psflib" ZLIB="$PWD/zlib" bash native/gsf-build.sh
```

The adapter (`native/gsf_glue.cpp`, changed 2026-12-08) reads the emulator's sound state for the six channel strips (the four Game Boy channels and the two Direct Sound channels) and mutes a channel by taking it out of the emulator's enabled set; the emulator sources are unmodified apart from what `gsf-build.sh` patches.

Run `node native/gsf-check.mjs` with Node.js 24 to verify GSF and MiniGSF playback from an original synthetic GBA pulse fixture.
