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

### Update 17:10 · visualizer replaces technical text
- Removed format, channel count, BPM, order/pattern/row and time lines and the progress bar; the same data now drives the visualizer (see README). "Scream Tracker M.K." was the format detected by libxmp, not the artist.
- Engine change: `xmp_glue.c` exports per-channel row events (note and instrument written in the row); the worklet emits a `row` event per deck, which the visualizer plays back at the audio output time.
- Tested: 19/19 unit tests; headless Chrome mobile emulation run of play, mute/solo, jump, Auto DJ mix, screenshots checked. Not tested on a real phone.

### Update 17:20 · MIDI support
- MIDI files failed with "Formato non riconosciuto (libxmp -3)" because only the tracker engine existed. Added `MidiEngine` (spessasynth_core 4.4.15 + GXSCC SoundFont) behind a common `DeckEngine` interface; the worklet picks the engine from the file header (MThd or RIFF RMID).
- Mapping: bars = orders, 16ths = rows, used MIDI channels = lanes. Jumps and loops apply right after the bar boundary (the MIDI sequencer jumps instantly). Mute also stops sounding notes; the SoundFont reverb tail fades in about 1.5 s.
- Tests: 27/27 (8 new MIDI tests on a generated 3-channel file with a tempo change). Headless Chrome: a .mid added from disk plays (3 lanes, 120 BPM, square lead audible in the scope), mute, bar jump, Auto DJ mix from a MOD into the MIDI with tempo change to 150 BPM. Luca's own files (Quake II Rage, Scattle Knock Knock) were not available here: retry them on the device.
- Worklet bundle grows to about 860 KB because spessasynth_core is included.

### Update 17:30 · Icon pack
- Replaced the Unicode glyphs (play, pause, prev/next, pattern jumps, loop, solo, remove, add, start gate, Auto DJ) with Tabler Icons 3.55.0 (MIT): 11 icons vendored as inline SVG in `src/ui/icons.ts`, licence in `public/licenses/tabler-icons.txt`. Icon-only buttons keep an Italian `aria-label`.
- Pixel-style packs (pixelarticons, HackerNoon pixel icons) were checked first: neither has previous/next track icons.
- Tested: tsc, 34/34 tests, headless Chrome 390x844 with two MIDI files and an IT file from `public/song/`, screenshots checked.

### Update 17:55 · Unified error handling
- Why Luca saw "Formato non riconosciuto (libxmp -3)" on a MIDI file: that text only exists in builds before MIDI support (17:20); the page he used was an older build (GitHub Pages before the 17:42 commit, or a PWA cache). In the current code MIDI goes to the MIDI engine.
- New `src/errors.ts` (shared with the worklet) and `src/error-center.ts`: every failure becomes an `ErrorInfo` with a code (UNSUPPORTED_FORMAT, CORRUPT_FILE, SOUNDFONT_MISSING, SOUNDFONT_INVALID, ENGINE_INIT_FAILED, AUDIO_INIT_FAILED, AUDIO_PROCESSOR_CRASHED, STORAGE_FAILED, NETWORK_FAILED, UNEXPECTED), a short English UI message, the place it happened and technical details. `reportError` prints a collapsible console group (code, place, time, details table, cause and stack), keeps the last 50 errors in `window.__djErrors` and updates the UI error line. Global `error` and `unhandledrejection` handlers and the worklet `processorerror` go through it too.
- File load errors include file name, deck, detected format, size, first 16 bytes (hex and ASCII), engine and libxmp error code. A render error stops only the failing deck.
- MIDI detection now finds "MThd" in the first 512 bytes (MacBinary and other wrappers).
- Tested: tsc, 39/39 tests (5 new), headless Chrome: wrapped MIDI plays, a fake .mid shows the English message and the full console group.

### Update 18:00 · Why GitHub Pages looked slow, PWA update flow
- GitHub Actions is fast: the run for 307e22d took 38 s (build job 20 s: npm ci 3 s, tests 2 s, build 3 s; deploy job 10 s) and succeeded at 17:43. The two failed runs at 17:01 and 17:02 were earlier commits.
- The real delay was the service worker: it precached the whole `public/song` collection (about 16 MB) and a new version only activated after downloading all of it, then still needed a reload. Until then the phone kept serving the old build.
- Fixes: `song/**` left out of the precache (precache now 14 files, 1.6 MB) and cached at first play instead (`songs` cache, CacheFirst; catalog StaleWhileRevalidate). Updates use `virtual:pwa-register` in prompt mode: the new version is applied with a reload as soon as nothing is playing, never mid-track. The console prints `[Chiptune DJ] build <commit> (<time>)` at startup and every error report carries the build id.
- Tested in headless Chrome: service worker active and controlling, a song lands in the `songs` cache only when fetched, a new build found during playback waits, reload happens right after pause with the new build time.

### Next
1. Test on Luca's Android (Chrome), including screen lock and Media Session controls.
2. MIDI engine (spessasynth_lib, GXSCC-FM GM 0.33 as default SoundFont) behind the same deck interface.
3. game-music-emu in WASM (same wasi-sdk approach) for NSF/SPC/VGM/GBS.
4. Auto DJ settings in the UI (fade length, exit point, max stretch).

## 2026-12-08: console channels and loop

- Channel strips on console tracks now show level and note. Game Music Emu was extended with `gme_voice_meter` (patch in `native/gme-voice-meter.patch`), reading the chip state: SPC DSP envelope and volume (level only, the pitch depends on the sample), NES base APU, Game Boy APU, YM2612 carriers' envelope with F-number/block, SN76489. NSF expansion chips and YM2413 VGM report no level.
- Mute already worked on every Game Music Emu format (measured offline: muting a voice removes its share of the output within 0.1 s); it only lacked visible feedback. Arcade VGZ, USF, GSF and SID have no channels yet. SID voice mute needs Emscripten 4.0.23, which could not be installed here (download blocked).
- The loop button now works on console tracks: `src/audio/time-loop.ts` records two bars of output and replays them from memory, with 256-frame crossfades at the wrap and on release. Length from the track BPM when known, otherwise from an onset autocorrelation of the last 12 s (70 to 160 BPM).
- Tested: tsc, all Vitest suites (6 new loop tests), headless Chromium on the production build with DK Country "Aquatic Ambiance" (SPC): strips show activity, mute marks the strip, the loop estimated about 6.4 s (75 BPM, two bars), time stopped advancing while it repeated and resumed after release, no page errors. Not tested by ear or on a phone.
- Arcade VGM (`native/arcade_glue.cpp`) now has channels: the 8 YM2151 channels (mute through the ymfm output channel mask, meter from the carriers' envelope and total level, note from the key code), MultiPCM as one strip (the 28 slots are assigned on the fly, so one mute for the chip) and the 4 OKIM6295 voices (libvgm mute mask, activity from the status register). Offline: AP Batrider "Zero Cop" shows 12 channels, muting each removes its share of the output (FM 1 31%, OKI voices 68%, 58%, 29%); Daytona USA shows its MultiPCM strip. The arcade build from the pinned libvgm and ymfm revisions reproduced the previous `arcade.wasm` byte for byte before the change.
- Channel roles (`src/dj/roles.ts`): a fixed icon per strip for drums, bass, lead or pad, only where the file is clear (70% of a channel's notes agree, at least 8 notes). MIDI: channel 10, General MIDI program families (basses, synth leads, synth pads, ensembles and choir), or 85% of notes below C3. Trackers: instrument names only, because tracker pitch depends on each sample's recording. Console: chip voice names give the voice type, and a noise voice is drums. On the bundled catalog most MIDI files get bass and drums; most tracker names are greetings and get nothing. Arcade decoder exports `dj_voice_name`.
- Channel icons now name the instrument family (16: drums, percussion, bass, piano, bells, organ, guitar, strings, choir, brass, reed, flute, lead, pad, fx, ethnic). Before, MIDI showed only four roles, so about 6 channels in 10 had nothing although the program was in the file. Now 369 of the 410 MIDI channels in the catalog get an icon; the rest mix programs or have under 8 notes. A pitched part below C3 is bass whatever program plays it. Icons: Tabler, plus Lucide (drum, guitar), Material Design Icons (bass clef, violin, trumpet, saxophone, voice, triangle) and two drawn here (organ pipes, flute).

## 2026-12-08: MiniUSF, MiniGSF and MDX from the catalog

- MiniUSF and MiniGSF already played as local files with their libraries, but Browse and Chiptune.app results were greyed out: the Worker only served single files. It now serves MINIUSF, MINIGSF and MDX, plus a `/companion` route that fetches a `.usflib`, `.gsflib` or `.pdx` named by a ticketed track from that track's folder (spelling taken from the folder listing, so `BANK.PDX` finds `bank.pdx`). The client follows `_lib` tags recursively (`resolveCompanions`), and an import stores the companions with the track. The audio rate limit went from 12 to 30 requests a minute because a track can now need two or three files.
- MDX: new decoder `public/console/mdx.wasm` from mdxmini (MAME YM2151 and PCM8), the same MDX engine as webMDX (bitbucket.org/wothke/webmdx; that host is blocked from this build environment, so the source came from mdxmini on GitHub, which matches webMDX in 13 of 16 files, the other three being webMDX's Emscripten interface). 8 FM channels plus the ADPCM tracks as strips with mute, level and note; seeking runs the sequence without rendering. GPL-2.0, source in `public/console/mdx-source.tar.gz`.
- The Browse "Playable" filter uses a list computed when the archive is packaged, so MiniUSF, MiniGSF and MDX rows play but only join that filter after the next local `npm run deploy`.
- Tested: Vitest with a synthetic MDX song and PDX bank (FM and ADPCM output, mute, seek, missing PDX), companion resolution, Worker route tests. Real catalog files only through the deployed site.
- V2M: decoder `public/console/v2m.wasm` from webV2M's sources. Bitbucket is blocked here, so the sources are jgilje/v2m-player at 8a09be0 plus webV2M's diff, fetched through the browser and checked against webV2M by SHA-256 (14 of 14 files). Sixteen MIDI-channel strips with mute (one block added to the synth's channel loop), level from each channel's peak, note from the player. Artistic-2.0, source in `public/console/v2m-source.tar.gz`.
- Format registry: `src/formats/registry.ts` lists every format once (engine, extensions, signature, online check, companion files); the library, mixer, Worker and catalog scripts derive their lists from it. Engines declare `capabilities` (row grid, mute, meters, notes between rows, tempo, seek), which player, Auto DJ, worklet and UI read instead of the engine kind. `tests/format-contract.test.ts` checks each declared capability on one sample per format. Game Music Emu renders ahead to the first sound when a track restarts, so a mute set right after a seek lands about 0.25 s late.
- Console audio analysis (`src/dj/audio-analysis.ts`, run in a Web Worker at 22.05 kHz, cached per track): onset strength per 10 ms from loudness rises, high-frequency rises and the chip meters' note starts; tempo from its autocorrelation, leaning to 125 BPM and penalising lags whose triple correlates (dotted 2/3 errors); period and beat phase refined together by a comb search; intro and outro from loudness per bar; key from the meters. On the 15 catalog console tracks with a reference tempo: 11 within 4%, 3 at half or double, 1 at 2/3 (Chrono Trigger). Takes about 1 s for an SPC, 5 to 12 s for a 3-minute Mega Drive VGZ. The Auto DJ then mixes console tracks at the measured outro (end of the music for a cut) into the next intro, beat matched when both tempos are known and the incoming decoder has tempo control (Game Music Emu); the worklet starts it on the next bar (`play.grid`).
- Multi-song files: Game Music Emu formats and SID expose their songs (`dj_tracks`, `dj_track`, `dj_set_track`); the load command takes `subsong`, a song chip beside the key switches songs, and the choice, loudness and analysis are kept per file and song. The SID decoder is now built with wasi-sdk 34 (exception libraries) and gained voice mute and meters from the SID registers. libsidplayfp 3.1.1's `mute(sid, voice, enable)` mutes when `enable` is true, despite its header comment; a mute applies at the voice's next control register write.
- Embedded tags (`src/formats/tags.ts`): PSF, SPC ID666 (text and binary), VGM GD3, PSID, NSF, NSFE (song names in `plst` order, as Game Music Emu numbers them), GBS, MDX. Soundtrack files name the game. The deck title becomes the song's name, the header adds game and artist, local console imports take their names from the tags (not VGZ, which the library keeps compressed).
- Doom MUS plays as MIDI (`src/formats/mus.ts`, the mus2mid mapping, converted by `src/formats/convert.ts` before loading). It was the only format of the Browse catalog the app did not play; the "Playable" filter picks it up at the next `catalog:pack`.
- The Mod Archive: Chiptune.app links its modules as `api.modarchive.org/downloads.php?moduleid=N#file.ext`, which the Worker refused, so most tracker search results had no "+". `archivePlayableSource` accepts that form for tracker formats and the Worker follows redirects that stay on modarchive.org. The other libxmp formats are offered online too.
- Fixed: the note analysis crashed on a song of one step (the default outro pointed past the last step).
- Measured tempos reach every library list: a preview reports the tempo and key (trackers and MIDI from their first state, console tracks from the audio analysis, now cached in `src/dj/analysis-cache.ts` and shared with the decks), and so does a track played on a deck. Browse and search rows show them when the catalog has none; rows without a tempo no longer say "BPM unknown".
- Stability pass after a per-format audit (nine sub-agents measured each decoder; scripts were throwaway). Fixed, with PCM hashes of 18 tracks unchanged except a 1024-sample shift on two NSFE files (Game Music Emu no longer trims leading silence):
  - MDX: 32-bit overflow of the samples per tick (crashed at slow tempos, at any tempo below Timer-B 150 on 96 kHz devices), a zero-length loop that never returned, a PDX size field that allocated up to 115 MB.
  - V2M: a time signature byte that hung the audio thread, `Play(ms)` seeking far too early (the loudness measurement read the intro), a length that depended on the sample rate and cut the last 22 s; the duration now comes from walking the events, plus 3 s of tail.
  - SID: `-flto` dropped every C++ catch handler, so a broken tune threw a raw WebAssembly exception; two `-mllvm` link options keep them.
  - Game Music Emu: its silence detection ended a deck after 1 s with every voice muted (channel swap, solo on a resting voice) and delayed unmutes by seconds; it is off, and the wrapper ends a song after 6 s of silence while nothing is muted. A backward seek on a Mega Drive VGM dropped the mutes; they are applied again. The SPC resampler refills 256 samples at a time (p99 call 215 to 27 µs, same output).
  - Arcade VGM: ROM sizes declared by the file are bounded (24 MiB in total) and allocations checked; 128 MiB memory cap.
- One decoder instance per deck is reused across tracks (`ConsoleEngine.retarget`, verified bit-identical to a fresh instance for every decoder), instead of one per load: a USF instance is 47 MB, a GSF 33 to 97 MB. The analysis worker keeps its instance for 30 s.
- `render()` of all three engines returns the same views every call (no garbage on the audio thread).
- Seeking cost is declared per format (`seek` in the registry: instant, render, slow) and per engine (`instantSeek`). Slow formats (Mega Drive and arcade VGM, USF, GSF, VRC7 NSF) cannot be seeked; the Auto DJ skips an incoming track's opening only when the jump is instant, or rendered and under 2 s.
- `meters` is declared only when the decoder reports a level for some voice (HES, KSS, AY, SAP report none yet).
- Files past a size a phone can load are refused before they reach the worklet (`tooLargeToPlay`).
- Still open from the audit: load and analysis of trackers and MIDI run on the audio thread (up to about 1 s of dropout on a phone during a preload); USF, GSF, Mega Drive VGM and VRC7 emulate in bursts of several milliseconds and will crackle on slow phones until they render ahead in a worker; MIDI garbage inside spessasynth; int16 clipping in libxmp and V2M output; SID above 48 kHz is interpolated.

