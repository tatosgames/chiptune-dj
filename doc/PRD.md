# Lucatronico Chiptune DJ — Product requirements and technology stack

Original draft v0.1 by Luca, 7 December 2026

English revision v0.2, 7 December 2026 · Reviewed against repository commit `2cb23d4` and the GitHub Pages deployment.

## 1. Product summary

Lucatronico Chiptune DJ is a mobile-first web DJ player for music from the 8-bit and 16-bit era. Users can listen to tracker modules and perform with them by muting or soloing individual channels, jumping between patterns, looping a pattern, and mixing into the next track. The app is designed to work offline with files stored on the device and has no backend. MIDI and selected console formats are part of the MVP roadmap.

The first spike delivers tracker playback in a public PWA. Reliable playback while the phone is locked remains a device validation question. The original draft treated it as the primary technical risk, and the 7 December decision made it desirable without making it a blocker for the first version.

## 2. Users and use cases

The primary user is Luca, a chiptune musician with a collection of his own and others’ tracker modules and MIDI files.

- Import one or more files from the phone and play them immediately.
- Reopen the app and find the local library intact.
- Listen in sequence, on repeat, or in shuffle, including with the phone in a pocket.
- Inspect track title, file format, tracker, channel activity, sample and instrument names, and subsongs where available. Sample and instrument names often contain greetings or notes from the author.
- Quickly listen to a newly exported module.

## 3. Scope and delivery status

| Stage | Scope |
| --- | --- |
| First spike, implemented | MOD, XM, S3M and IT playback through libxmp, plus other formats the bundled build can decode. Multi-file import, persistent IndexedDB library with removal, ordered playback, transport controls, basic metadata, channel strips, mute and solo, quantized pattern jumps and loops, a master oscilloscope, Auto DJ, Media Session integration, and a PWA build on GitHub Pages. |
| Remaining MVP | MIDI playback with a small SoundFont, NSF/SPC/VGM/GBS playback, shuffle and explicit track repeat, seek and volume controls, fuller metadata and subsong handling where supported, and device validation. A preloaded set can ship once the tracks are cleared for redistribution. |
| Phase 2 | Manual deck controls and crossfader, per-deck effects, per-channel scopes, tracker pattern view, cue points, WAV export, SoundFont selection, SID support, and a broader console catalogue such as NSFE, VGZ, AY, HES, KSS, SAP and GYM. |
| Out of scope | General-purpose audio files such as MP3 or WAV as playback inputs, backend services, login, catalogue streaming, analytics, device sync, and editing tracker modules. WAV export remains a separate Phase 2 feature. |

The initial draft listed console playback in Phase 2 and placed some manual DJ functions in the MVP. The 7 December decisions brought NSF, SPC, VGM and GBS into the MVP and deferred manual mixing, effects and individual oscilloscopes. Built-in tracker samples remain part of module playback.

### DJ features

The player exposes one active track while two internal decks make automated mixing possible. Tracker patterns expose channel and timing data during playback, allowing a performer to isolate parts and move to musical boundaries.

| Feature | Current design and future work |
| --- | --- |
| Channel mute and solo | Implemented through libxmp. Tapping the active solo control restores the previous mute mask. |
| Channel view | The strips show channel activity and the current note. Instrument names are read by the engine binding, and the interface can expose them later. |
| Oscilloscopes | A lightweight scope draws the master output. Separate channel waveforms remain a Phase 2 feature. Rendering isolated voices in parallel was one approach in the draft and would need profiling on phones with high channel counts. |
| Effects | Phase 2 proposes low-pass and high-pass sweeps, three-band EQ, delay, bitcrusher and reverb. Candidate Web Audio building blocks include `BiquadFilterNode`, `DelayNode`, `ConvolverNode` and a small processor for bitcrushing or downsampling. |
| Tempo and pitch | Tracker tempo matching uses libxmp’s relative tempo factor. Independent pitch control and performance effects remain proposals. |
| Jumps and loops | The interface exposes previous/next order jumps and current-pattern looping. The worklet can quantize commands to a row, beat or pattern. Cue points remain planned. |
| Transitions | Auto DJ applies equal-power fades. Manual cuts, echo-out and filter fades remain future controls. |
| BPM and sync | Tracker BPM is derived from the module’s tempo and speed using four rows per beat. MIDI tempo events and manual tap tempo for console formats are proposed inputs for future engines. |

The following capabilities for future engines were identified in the draft and need validation against the chosen integrations.

| Engine | Mute | Tempo | Seek or musical position | BPM input |
| --- | --- | --- | --- | --- |
| libxmp, in use | Tracker channels | Relative tick factor | Order and row available through the binding | Tracker tempo and speed |
| SpessaSynth, candidate | MIDI channels | Playback speed | Time or bar handling to evaluate | MIDI tempo events |
| Game Music Emu, candidate | Chip voices | Playback tempo | Time-based | Manual tempo or fade-only transition |
| libsidplayfp, candidate | SID voices | Limited | Time-based in the proposed adapter | Manual tempo or fade-only transition |

### Auto DJ

1. While the active deck plays, the idle deck preloads the next track silently.
2. The exit marker defaults to four order positions before the end, with a clamp for short tracks. On reaching the exit, the player arms the incoming deck for the next pattern boundary. The end-of-song fallback and the **Next** control can arm it for the next beat when the deck is ready.
3. Matching uses the effective outgoing row rate and tries half, same and double time. The base row rate is `bpm / (2.5 × speed)`. The incoming libxmp factor multiplies tick duration and defaults to 1 if matching would require more than a 12% change in that factor.
4. The equal-power crossfade duration is calculated from twice the current outgoing pattern’s row count at its current tempo. It is an estimate when later patterns differ in length or tempo.
5. The incoming deck becomes active after the fade and glides back to its original tempo over eight seconds.

The four defaults live in [`src/dj/player.ts`](../src/dj/player.ts), under `DEFAULT_AUTODJ`. The current interface exposes the Auto DJ toggle. Adjustment controls for fade length, exit point and maximum stretch are planned. Selectable curves and a high-pass exit sweep were proposed in the original draft. Tempo changes within a mix and unusual beat groupings can cause drift.

## 4. Functional requirements

| ID | Requirement | Priority and status |
| --- | --- | --- |
| F1 | Import one or more device files and identify the format. | MVP. Implemented for trackers. The extension is displayed as a tag, and libxmp identifies or rejects the file contents when loaded. Format routing across engines is planned. |
| F2 | Play MOD, XM, S3M and IT. | MVP. Implemented with libxmp. |
| F3 | Play MIDI through a SoundFont synthesizer. | MVP. Planned. |
| F4 | Persist the library in IndexedDB and allow removal. | MVP. Implemented. |
| F5 | Play in order with automatic advance, repeat and shuffle. | MVP. Ordered playback and automatic advance implemented. Track repeat and shuffle remain open. |
| F6 | Provide seek, duration, current position and transport controls. | MVP. Play/pause, previous/next, elapsed time, duration and pattern position are implemented. The engine exposes seek and the mixer exposes master gain. Timeline seeking and a volume slider remain open. |
| F7 | Display metadata and support subsongs. | MVP. Title, format, channel count, tempo and position are shown. Sample/instrument browsing and subsong selection remain open. |
| F8 | Expose Media Session metadata and play, pause, next and previous actions. | MVP. Browser integration implemented. Lock-screen behaviour requires device testing. |
| F9 | Provide a lightweight visualizer. | MVP. Master oscilloscope implemented. |
| F10 | Play console formats and SID. | NSF/SPC/VGM/GBS moved into the MVP. Additional formats and SID remain Phase 2. Planned. |
| F11 | Let users switch or supply a SoundFont. | Phase 2. Planned. |
| F12 | Show a tracker-style pattern view and export WAV. | Phase 2. Planned. |
| F13 | Use two decks with equal-power mixing. | MVP. Internal decks and Auto DJ implemented. Manual deck controls remain Phase 2. |
| F14 | Provide channel mute, solo and level strips. | MVP. Implemented. Instrument display on each strip remains open. |
| F15 | Add filter sweeps and delay, followed by EQ, bitcrusher and reverb. | Phase 2 under the final scope decision. Planned. |
| F16 | Provide quantized pattern jumps, loops and cue points. | MVP jumps and loops implemented. Cue points remain Phase 2. |
| F17 | Show BPM and sync the decks. | Tracker BPM and automated matching already implemented. Manual sync remains future work. |
| F18 | Show per-channel waveforms and pattern detail. | Phase 2. Planned. |

## 5. Non-functional requirements

- **Mobile first** — target a one-handed portrait layout, 48 px touch targets, and safe-area insets. The stylesheet defines the base touch size and applies safe-area padding. Validate the full layout on a phone.
- **Fast audio startup** — aim for first sound within about one second after the user taps an existing library item with the engine already loaded. Timing on a real phone remains open.
- **On-demand engines** — load future engines only when their formats are needed. The current build fetches and compiles its single tracker WASM at startup.
- **Audio outside the main thread** — the AudioWorklet renders audio while the main thread handles UI, playback decisions and gain automation.
- **Offline** — the service worker precaches the app and bundled tracker WASM. Imported files are stored in IndexedDB. Verify installation and offline relaunch on the target device.
- **Battery** — the master scope stops drawing while the page is hidden. Measure actual playback power use on the device.
- **Network** — core playback uses static assets from the app’s origin and files on the device. Online archives remain a future topic.

## 6. Technology research

The original research compared C/C++ audio libraries compiled to WebAssembly, browser audio adapters, and native TypeScript synthesizers. The library candidates below are retained for design context. The current tracker engine and toolchain are documented in section 7.

| Area | Candidates and notes from the draft |
| --- | --- |
| Tracker | `chiptune3` wraps libopenmpt in an AudioWorklet and exposes metadata, looping, volume, position and pattern data. A custom Emscripten build offers access to libopenmpt’s interactive interface with more integration work. libxmp offers standard APIs for channel mute, order changes and relative tempo. Revisit libopenmpt if broader format coverage or higher IT/MPTM fidelity becomes important. |
| MIDI | `spessasynth_lib` and `spessasynth_core` were the preferred TypeScript candidates, with SoundFont support, browser synthesis and WAV rendering to evaluate. The FluidSynth-based `js-synthesizer` was the alternative. |
| Console | Game Music Emu can be evaluated for NSF/NSFE, GBS, SPC, VGM/VGZ, AY, HES, KSS, SAP and GYM. The draft identified Web-GME-Player and nsf-player as integration examples and libvgm as a candidate for wider VGM chip coverage. |
| SID | `libsidplayfp-wasm` with optional reSIDfp was the preferred candidate. jsSID was considered as a lighter implementation. |

### Reference players

**chiptune.app / chip-player-js.** The original source review identified a React/Webpack app that links multiple decoders into `chip-core.wasm` and uses adapters derived from a common player class.

| Decoder or synth | Formats and controls noted in the draft |
| --- | --- |
| libxmp-lite | MOD, XM, S3M, IT. Channel mute, tempo, seek and frame data. |
| Game Music Emu | NSF, SPC, GBS, VGM, AY, HES, KSS, SAP. Voice mute, tempo, fades and voice names. |
| libvgm | VGM/VGZ. Seek and chip parameters. |
| FluidLite and libADLMIDI | SoundFont and FM MIDI. MIDI channel mute, synth switching, polyphony and reverb. |
| libsidplayfp | C64 SID playback and subsongs. |
| mdxmini, psflib/lazyusf2, libgsf and V2M | MDX, N64, Game Boy Advance and V2M playback. |

Design ideas from the source review include a shared voice mask, tempo and effect parameters, a Constant-Q spectrum visualizer, a MIDI piano roll and IIR-based bass enhancement. Use the GPL-3.0 project as a design reference and review license obligations before reusing code. [chip-player-js source](https://github.com/mmontag/chip-player-js) · [chiptune.app](https://chiptune.app)

**Pixeltune.** The original draft reported observations from its public production bundle, including a lazy-loaded per-format architecture and naming that suggests a relationship to Tomás Pollak’s Muki. Treat that relationship as an inference. The bundle observations included libopenmpt, HivelyTracker, Furnace, FamiTracker, jsflod, SunVox and PxTone for tracker formats. It also referenced UADE, libsc68 and ASAP for Amiga and Atari, Game Music Emu and libvgm among its console engines, jsSID and AY/ZX Spectrum libraries, several FM and Japanese-computer players, and TiMidity with Freepats, Munt and libADLMIDI for MIDI. The bundle also referenced Three.js, p5.js and the Web Audio analyser for visualizations. [Pixeltune reference playlist](https://pixeltune.org/playlists/public/battleofthebits/top-tracks-by-plays)

The original review observed older ScriptProcessor-based audio paths in these references. The implementation uses AudioWorklet. The other ideas worth revisiting are loading engines on demand, defining common voice and playback controls, and considering niche trackers such as AHX/HVL, Furnace and FamiTracker after the initial roadmap.

## 7. Implemented stack

| Layer | Current implementation |
| --- | --- |
| Language and build | TypeScript strict mode and Vite. |
| UI | Plain DOM and CSS. Preact was considered if UI complexity grows. |
| Tracker engine | libxmp 4.7.4, as recorded in the project notes. Compiled with wasi-sdk 25 as a WASI reactor, using a C wrapper and a TypeScript WASI shim. The browser build uses the prebuilt `public/xmp.wasm`. |
| Audio | One `AudioContext` and one AudioWorklet housing both decks. Each deck uses its own WASM instance and stereo output. |
| Persistence | IndexedDB through a small native API wrapper. Imported files stay on the device. |
| PWA | `vite-plugin-pwa` and Workbox for the manifest, service worker and precache. |
| Visualization | Canvas 2D and a Web Audio `AnalyserNode` on the master output. |
| Tests | Vitest for tempo math, playback orchestration using a fake mixer, and the actual WASM using a generated MOD fixture. |
| Hosting | GitHub Pages over HTTPS, deployed by GitHub Actions on pushes to `main`. [Published app](https://tatosgames.github.io/chiptune-dj/) · [Deployment workflow](../.github/workflows/pages.yml) |

The draft proposed libopenmpt with Emscripten. During the spike, Emscripten could not be downloaded in the build environment, and the prebuilt `chiptune3` WASM lacked the interactive exports the prototype needed. libxmp already exposed the required controls. MIDI and console engines remain proposed. [Spike notes](../NOTES.md) · [Build and controls](../README.md)

## 8. Architecture

| Responsibility | Code |
| --- | --- |
| Startup and Media Session | `src/main.ts` wires the app, unlocks audio on a user gesture and attempts to resume the context on a later touch. |
| Playback decisions | `src/dj/player.ts` owns the current track, active deck, playlist progression, mute/solo and Auto DJ. `MixerPort` lets the tests exercise these decisions independently of Web Audio. |
| Audio graph | `src/audio/mixer.ts` owns the AudioContext and gain automation. Each deck output feeds its own gain, then both feed master gain → compressor/limiter → analyser → speakers. |
| Timing and rendering | `src/audio/dj-worklet.ts` checks boundaries in 32-frame slices. Jumps and loops are applied on the last tick. The waiting deck starts when the worklet detects the relevant row, beat or pattern boundary. `src/audio/protocol.ts` defines the message contract. |
| Native engine | `src/audio/xmp-engine.ts` and `src/audio/wasi-shim.ts` bind the WASM exports from `native/xmp_glue.c`. |
| Library and presentation | `src/library/library.ts` merges the bundled manifest with IndexedDB imports. `src/ui/view.ts` and `src/style.css` render the player. |

The original `ChipEngine` proposal covered format detection, async loading, metadata and subsongs, play/pause, seek, output routing, end events, and disposal. A lazy `EngineRegistry` would select an adapter from file name and header. This is a design input for adding MIDI and console engines. The spike uses a tracker-specific engine and routes both decks through the same worklet. A future adapter should preserve the current division between playback decisions, audio rendering and musical boundary timing.

Within the Git repository, project documentation lives in `doc/`. The root README covers operation, `NOTES.md` records spike history, and `LICENSES.md` tracks third-party attributions.

## 9. Mobile audio risk and validation

Android Chrome is the primary target. The current implementation takes the real-time Web Audio approach and exposes Media Session actions when supported. Real-device installation, lock-screen playback, resumption after an interruption, audio quality and battery impact remain unverified. iOS is a lower-priority compatibility target. WebKit has documented issues with resumed audio in installed web apps, while a separate historical background-suspension report was marked fixed. Neither issue establishes this app’s behaviour on a given phone. [WebKit issue 291892](https://bugs.webkit.org/show_bug.cgi?id=291892) · [WebKit issue 261554](https://bugs.webkit.org/show_bug.cgi?id=261554)

| Strategy | Trade-offs |
| --- | --- |
| A. Real-time Web Audio | Current approach. Keeps live performance controls, immediate position feedback and the oscilloscope. Background reliability depends on browser and OS behaviour. |
| B. Pre-render to WAV and play via `<audio>` | Candidate fallback to test if lock-screen listening matters. It adds render latency and memory use. Three minutes of stereo 16-bit PCM at 44.1 kHz is roughly 32 MB. Infinite loops need a duration limit, and live edits or visualization need a separate design. |
| C. Native shell with Capacitor | Candidate if a native audio session is needed. It adds packaging, distribution and lifecycle work. Validate audio behaviour before committing to this route. |

The spike notes record a previous headless Chrome run in mobile emulation and desktop mode, including non-silent output measured by RMS, tracker controls, Auto DJ, import persistence and an invalid-file error. The current Pages workflow passed all 19 automated tests and served the HTML, WASM and service worker. Emulation, HTTP checks and a virtual audio sink do not establish device audio quality or behaviour with the screen locked. [Spike test notes](../NOTES.md) · [Verified GitHub Actions run](https://github.com/tatosgames/chiptune-dj/actions/runs/47873977857)

## 10. Distribution and licensing

- The public Pages build starts with an empty set. Use **+ File** to import modules. The original placeholder modules and manifest are kept locally in `local-demo/`, outside Git and the build. Add authorized tracks to `public/set/` and list them in its manifest to ship a preloaded set.
- The repo includes the license notices associated with the bundled libxmp and WASI components. [Third-party inventory](../LICENSES.md) · [WASM license notices](../public/licenses/)
- GXSCC-FM GM 0.33 is the proposed default MIDI bank. The draft describes a 126 KB SF2 2.1 bank with a complete GM set, 31 variants, a drum kit and single-cycle chip-style samples. The copy is documented for personal use. Verify redistribution rights and credit Zandro Reveille and GASHISOFT before any public bundle.
- Review licensing for optional engines and assets before distribution. The draft flagged the LGPL terms for Game Music Emu and GPL considerations for libsidplayfp and libvgm. The earlier personal-use assumption does not establish distribution rights for the current public build.

## 11. Work plan

1. **Validate the tracker spike on Android Chrome.** Import authorized test modules, measure the first audio startup, test background and screen lock, confirm Media Session actions, return after an interruption, and check installed/offline launch and battery use. Compare a pre-render fallback if the device results justify it.
2. **Integrate MIDI.** Evaluate SpessaSynth’s mute, speed and rendering APIs, define the needed adapter contract and verify a redistributable default SoundFont.
3. **Integrate core console playback.** Build and test a Game Music Emu adapter for NSF, SPC, VGM and GBS. Define fallbacks when musical timing is unavailable.
4. **Complete the listening controls.** Add seek and volume controls, explicit track repeat, shuffle, and further metadata and subsong support where available. Expose relevant Auto DJ settings.
5. **Validate release readiness.** Record the real-device test matrix, known playback and storage limits, and authorized bundled music.
6. **Phase 2.** Explore manual DJ deck controls, effects, per-channel scopes, tracker pattern view, WAV export, SoundFont selection, SID, and additional formats.

## 12. Decisions and open items

| Area | Decision |
| --- | --- |
| Target | Android Chrome first. Start with real-time Web Audio. Test lock-screen behaviour without blocking the current tracker spike on it. |
| Formats | Trackers ship in the first spike. MIDI and NSF/SPC/VGM/GBS remain MVP targets. SID stays in Phase 2. |
| DJ controls | Channel mute and solo, quantized pattern jumps/loops and Auto DJ are the first DJ features. Manual performance controls, effects and individual scopes come later. |
| Interface | Keep the prototype minimal and functional. The initial focus is a working mobile player. |
| Sources | Include phone imports and an optional authorized preloaded set. The draft considered manually collecting files from online archives or using a local tool to prepare a filtered catalogue. The app has no archive integration. |
| MIDI sound | Use the small, chip-style GXSCC bank as the candidate default, subject to redistribution clearance. User-supplied SF2 selection is planned for Phase 2. |
| Open items | Authorized tracks for the preloaded set, a redistributable MIDI bank, and real-device validation. |

## References

- [libxmp](https://github.com/libxmp/libxmp) · [wasi-sdk](https://github.com/WebAssembly/wasi-sdk)
- [chiptune3 / DrSnuggles’ chiptune repository](https://github.com/DrSnuggles/chiptune) · [SpessaSynth library](https://github.com/spessasus/spessasynth_lib)
- [chip-player-js](https://github.com/mmontag/chip-player-js) · [chiptune.app](https://chiptune.app) · [Pixeltune](https://pixeltune.org/playlists/public/battleofthebits/top-tracks-by-plays)
- [Game Music Emu](https://github.com/libgme/game-music-emu) · [libsidplayfp-wasm](https://www.npmjs.com/package/libsidplayfp-wasm)
