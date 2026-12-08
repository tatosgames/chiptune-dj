# SID decoder

The standalone `sid.wasm` reactor contains libsidplayfp 3.1.1 and its SIDLite emulation. The engine and the native adapter are available under the GNU GPL version 2 or later. No original Commodore ROMs are included. The decoder accepts PSID files that can play with the emulated machine alone. RSID and ROM-dependent BASIC tunes require a separate ROM configuration.

The deck can restart a tune and provides continuous output above SIDLite's 48 kHz native limit with a stereo resampler. SID files do not declare a duration. The adapter lists the songs of a file and plays any of them, mutes each voice (from its next control register write, as libsidplayfp does) and reports a level and note per voice from the last values written to the SID registers. Random-access seeking is unavailable through this engine.

The source bundle includes the upstream copyright and license notices, the complete patched libsidplayfp source, and the adapter and build script used to produce this binary. The four SIDLite buffer changes are marked in their source files. They come from the buffer guard script published by Chris Gleissner with libsidplayfp-wasm 1.1.1. [Corresponding source](./sid-source.tar.gz) · [libsidplayfp 3.1.1](https://github.com/libsidplayfp/libsidplayfp/releases/tag/v3.1.1) · [libsidplayfp-wasm 1.1.1](https://github.com/chrisgleissner/libsidplayfp-wasm/tree/v1.1.1)

To rebuild, extract the corresponding source archive with its directory structure intact and install wasi-sdk 34 (C++ exceptions need its `eh` libraries). Run this from the extracted directory.

```bash
WASI_SDK=/path/to/wasi-sdk-34.0 LIBSIDPLAYFP="$PWD/libsidplayfp-3.1.1" bash build/sid-build.sh "$PWD/sid.wasm"
```

Changes on 2026-12-08: the binary is now built with wasi-sdk 34 instead of Emscripten, and the adapter adds songs, voice muting and voice meters. The link step keeps the C++ catch handlers through LTO, so a broken tune is refused cleanly. The adapter also seeks: it runs the tune up to the position asked for (forwards from where it is, or from the start), which the app does in a Web Worker.
