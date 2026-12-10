# Third-party code, tools and music

| Item | Use | Licence |
|---|---|---|
| [libxmp](https://github.com/libxmp/libxmp) 4.7.4 | Tracker engine, compiled into `public/xmp.wasm` | MIT |
| [wasi-sdk](https://github.com/WebAssembly/wasi-sdk) 25 (wasi-libc) | Build toolchain; wasi-libc is linked into the WASM | Apache-2.0 WITH LLVM-exception / MIT / CC0 (wasi-libc parts) |
| [spessasynth_core](https://github.com/spessasus/spessasynth_core) 4.4.15 | MIDI synthesizer and sequencer, bundled in the worklet | Apache-2.0 |
| [Game Music Emu](https://github.com/libgme/game-music-emu) with the MAME YM2612 emulator | Console decoder in `public/console/gme.wasm` | GPL-2.0-or-later as built (LGPL-2.1 library, GPL-2.0+ YM2612 core): [notices and corresponding source](public/console/gme.NOTICE.md) |
| [ymfm](https://github.com/aaronsgiles/ymfm) and MAME-derived PCM cores | YM2151, MultiPCM and OKIM6295 in the standalone arcade VGM decoder | [BSD-3-Clause notices](public/console/arcade.LICENSE.txt) |
| LazyUSF2, PSFLib and zlib | USF/MiniUSF decoder in `public/console/usf.wasm` | [Licenses](public/console/usf.LICENSE.txt) · [Corresponding source](public/console/usf-source.tar.gz) |
| ViOGSF, PSFLib and zlib | GSF/MiniGSF decoder in `public/console/gsf.wasm` | [Notices and rebuild instructions](native/gsf-NOTICES.md) |
| [libsidplayfp](https://github.com/libsidplayfp/libsidplayfp) and SIDLite | Standalone PSID decoder in `public/console/sid.wasm` | [Notices and corresponding source](public/console/sid-NOTICE.md) |
| [mdxmini](https://github.com/mistydemeo/mdxmini) (MXDRV re-player, MAME YM2151) | MDX decoder in `public/console/mdx.wasm` | [Notices and corresponding source](public/console/mdx-NOTICE.md) (GPL-2.0) |
| [webV2M](https://bitbucket.org/wothke/webV2M/) (Farbrausch V2 synth, via jgilje/v2m-player) | V2M decoder in `public/console/v2m.wasm` | [Notices and corresponding source](public/console/v2m-NOTICE.md) (Artistic-2.0) |
| [Tabler Icons](https://tabler.io/icons) 3.55.0 | UI icons, 35 icons vendored in `src/ui/icons.ts` (licence in `public/licenses/tabler-icons.txt`) | MIT |
| [Lucide](https://lucide.dev) 1.89.0 | Channel icons for drums and guitar, vendored in `src/ui/icons.ts` (licence in `public/licenses/lucide-icons.txt`) | ISC |
| [Material Design Icons](https://pictogrammers.com/library/mdi/) 7.4.47 | Channel icons for bass, strings, brass, reed, choir and percussion, vendored in `src/ui/icons.ts` (licence in `public/licenses/material-design-icons.txt`) | Pictogrammers Free License (Apache 2.0 icons) |
| Vite, vite-plugin-pwa, Workbox, TypeScript, Vitest | Build and test tooling | MIT |

## Original local demo music

`sundance.mod`, `dragonf.mod`, `lepeltheme.mod`, `ponylips.mod` come from the libxmp test data (`test-dev/data/m`). They are placeholders to exercise the prototype for personal use only; their authors' rights are not cleared for redistribution. The original local copy keeps these files in `local-demo/`. Only bundle tracks cleared for redistribution.

## SoundFont

`public/soundfont/GXSCC_gm_033.sf2`: GXSCC-FM GM 0.33 by Zandro Reveille, based on GASHISOFT GXSCC Beta 236 (Apr 2006). Provided by Luca and included in the owner-authorized Cloudflare deployment.

The original placeholder MOD files are kept in `local-demo/`. The bundled catalog and set are built from `public/song/` and `public/set/`. The license texts for the bundled WASM are in `public/licenses/`.
