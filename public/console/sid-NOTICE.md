# SID decoder

The standalone `sid.wasm` reactor contains libsidplayfp 3.1.1 and its SIDLite emulation. The engine and the native adapter are available under the GNU GPL version 2 or later. No original Commodore ROMs are included. The decoder accepts PSID files that can play with the emulated machine alone. RSID and ROM-dependent BASIC tunes require a separate ROM configuration.

The deck can restart a tune and provides continuous output above SIDLite's 48 kHz native limit with a stereo resampler. SID files do not declare a duration. Individual voice muting and random-access seeking are unavailable through this engine.

The source bundle includes the upstream copyright and license notices, the complete patched libsidplayfp source, and the adapter and build script used to produce this binary. The four SIDLite buffer changes are marked in their source files. They come from the buffer guard script published by Chris Gleissner with libsidplayfp-wasm 1.1.1. [Corresponding source](./sid-source.tar.gz) · [libsidplayfp 3.1.1](https://github.com/libsidplayfp/libsidplayfp/releases/tag/v3.1.1) · [libsidplayfp-wasm 1.1.1](https://github.com/chrisgleissner/libsidplayfp-wasm/tree/v1.1.1)

To rebuild, extract the corresponding source archive with its directory structure intact and load Emscripten 4.0.23 in the shell. Run this from the extracted directory.

```bash
LIBSIDPLAYFP="$PWD/libsidplayfp-3.1.1" bash build/sid-build.sh "$PWD/sid.wasm"
```
