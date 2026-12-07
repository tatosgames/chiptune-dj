# Progress notes

## 2026-12-07 · Spike 1: tracker engine, two decks, mute/solo, quantized jumps, Auto DJ

### Decisions
- **Tracker engine is libxmp, not libopenmpt (change from the PRD).** Emscripten could not be downloaded in the build environment, and the prebuilt libopenmpt in `chiptune3` does not export the `interactive` extension needed for per-channel mute (its `toggleMute` is a TODO). libxmp exposes mute, position jumps, relative tempo and per-channel state in its standard C API and builds with plain clang + wasi-sdk, so the build is reproducible without Emscripten. libopenmpt remains an option if higher fidelity on IT/MPTM is needed later.
- Both decks run inside one AudioWorkletProcessor for sample-accurate sync.
- UI is plain DOM, minimal and functional (style decided later).

### Tests performed
| What | How | Result |
|---|---|---|
| Tempo math, crossfade curve, exit point | Vitest (`tests/tempo.test.ts`) | 7/7 pass |
| Engine on real modules: load, render, mute all/unmute, jump on last tick lands on row 0, tempo factor, two independent instances, rejects garbage | Vitest in Node with the real `xmp.wasm` (`tests/engine.test.ts`) | 7/7 pass |
| Player: preload, exit-point mix, tempo match factor, crossfade length, deck swap, tempo settle to 1, fade-only fallback, end-of-song cut without Auto DJ, solo restore, cancel mix by tapping a track | Vitest with a fake mixer (`tests/player.test.ts`) | 5/5 pass |
| Full app in a browser | Headless Google Chrome via Playwright on the production build, 390×844 mobile emulation with touch and 1280×800 desktop | AudioContext running, non-silent output (RMS ≈ 0.12), mute and solo, pattern jump lands on next order, loop held order 0 for 25 s, Auto DJ mixed Sundance → Dragonf (matched at double time, +4%), decks swapped, tempo settled to 1.0, XM and IT files added from disk play and survive reload, a random-bytes file shows an error, no page errors |

**Not yet tested:** a real Android phone, real audio output quality by ear, battery use, playback with the screen locked, installation as PWA on a device. Headless Chrome uses emulation and a virtual audio sink.

### Known limitations
- MIDI (spessasynth + GXSCC SoundFont) and console formats (game-music-emu: NSF, SPC, VGM, GBS) are in the MVP scope but not in this spike yet.
- Auto DJ mixes in on pattern boundaries using the module's own tempo data; modules with tempo changes inside the mix window or unusual rows-per-beat can drift.
- Archive depackers (zip, lha, xz) are disabled; ProWizard formats that need a temporary file fail with an error.
- Bundled set contains placeholder modules from the libxmp test suite; replace with Lucatronico's tracks.
- Library stores whole files in IndexedDB; no size limit or storage-pressure handling yet.

### Next
1. Test on Luca's Android (Chrome), including screen lock and Media Session controls.
2. MIDI engine (spessasynth_lib, GXSCC-FM GM 0.33 as default SoundFont) behind the same deck interface.
3. game-music-emu in WASM (same wasi-sdk approach) for NSF/SPC/VGM/GBS.
4. Auto DJ settings in the UI (fade length, exit point, max stretch).
