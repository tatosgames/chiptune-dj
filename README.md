# Lucatronico Chiptune DJ (spike)

[Open Chiptune DJ on Cloudflare](https://chiptune-dj.risingpixel.workers.dev/)

Mobile-first web player for 8/16-bit tracker music, with DJ controls: per-channel mute and solo, quantized pattern jumps and loops, and an **Auto DJ** that mixes from one track to the next with beat-matched tempo, like Apple Music AutoMix.

PRD and stack: Claude Doc "Lucatronico Chiptune DJ: PRD e stack tecnologico".

[Song collection and reusable download prompt](doc/SONG-COLLECTION.md)

## Run

```bash
npm install
npm run dev        # http://localhost:5173, also reachable from the phone on the same Wi-Fi (--host)
npm test           # unit + engine tests (Node, no browser)
npm run build      # type-check + production build in dist/ (PWA, offline after first load)
npm run preview    # serve dist/ (add ?debug to expose window.__dj for automated tests)
```

AudioWorklet and the service worker need a secure context: `localhost` works; from the phone use `npm run build && npm run preview` behind HTTPS (for example a tunnel) or install the PWA from a deployed HTTPS URL.

### Output sample rate

The app renders audio at **32 kHz** by default. That keeps about 16 kHz of bandwidth, above the output filters of most original consoles, with a third less work than 48 kHz. The browser resamples to the output device. Choose another rate with `?rate=`:

| URL | Rate |
|---|---|
| `?rate=48000` or `?rate=48k` | 48 kHz |
| `?rate=22.05k` | 22.05 kHz, for very slow devices: duller treble and possible aliasing on high tracker notes |
| `?rate=device` | The output device's own rate |

The rate accepts 8–96 kHz. Invalid values fall back to 32 kHz. If the browser rejects the chosen rate, the app tries 32, 44.1 and 48 kHz in that order, then the device rate. It keeps the first one that works and shows which rate it used. The rate affects the whole session, including the library preview. The tracker and MIDI engines save the most work at lower rates. N64, GBA and Mega Drive VGM spend most of their time emulating the console, so they save less. The benchmark report and the `?debug` overlay show the rate in use.

## Playback benchmark

`npm run benchmark` builds the app, opens a dedicated Chrome or Edge session, starts audio automatically, and saves the results under `local-demo/benchmarks/`. The browser plays the samples and transitions out loud. Add `-- --headless` for unattended runs or `-- --android` for Chrome on an ADB-authorized Android phone connected by USB. Run `npm run benchmark -- --help` for browser, output directory, and timeout options.

On a phone, open the deployed app with `?benchmark` and tap **Start audio** to unlock Web Audio. The same suite runs on the phone and leaves links to save the results. Chrome and Safari can record in different formats. The report names the format used by the browser.

The progress bar shows completed checks and estimates time remaining from the checks already run. The report timestamps frame gaps of 50 ms or more, page visibility changes, audio context changes, deck loads, seeks, browser output dropouts, and render-ahead buffer underruns. Chromium can also report JavaScript heap estimates at case boundaries. Add `&benchmarkLibrary=1` to time the read of imported track metadata, or `&benchmarkRecord=0` to compare a run without the recorder. A/B reports heap estimates before opening and after closing each audio context. These samples do not measure total Android process memory.

The suite uses fixed samples to check format coverage, playback, available transport controls, Auto DJ transitions, and whether the visualizer stops drawing offscreen. Each report identifies the actual render-ahead or worklet path, time to first audio, seek times, dry shared buffers, browser dropouts, and canvas draws. **`report.txt`** is for reading, **`report.json`** is for comparisons, and **`playback.*`** is the recorded mixer output. The report lists any missing samples and browser metrics that were unavailable.

The runner exits with code 1 on a failed check or artifact export, and code 2 when the runnable checks pass with incomplete coverage. The JSON still includes the check results if the recording or TXT export failed. Format metrics describe steady playback, with load and seek times listed separately. A functional pass can include performance warnings such as reported dropouts.

To include the network lookup and download check on the deployed app, use `?benchmark&benchmarkOnline=1`. Its timings appear separately from the local format checks.

Open `?benchmark=ab` on your phone and tap **Start audio** to compare the `playback` and `interactive` latency hints. Keep the same audio output for the run. The suite alternates their order across three pairs, creates a fresh audio context for every trial, and exports TXT and JSON. It reports browser latency, audio deadline misses, and dropouts. The first PCM timing measures the player output before the physical device. Add `&pairs=1` for a quick check.

Open `?benchmark=arcade` to profile **The King of Speed** on its first read and an immediate replay. The report separates asset read, gzip expansion, WASM readiness, worker open, worklet readiness, and time to first audio. A first read may come from the browser or PWA cache. The immediate replay can also use the app audio cache.

Use `npm run benchmark -- --android --ab` or `npm run benchmark -- --android --arcade` to run either suite with automatic export from an ADB-connected Android phone. Omit `--android` for a local Chrome or Edge run.

Open `?benchmark=magic` and tap **Start audio**, or run `npm run benchmark -- --android --magic` to start it automatically on Android. The suite saves a 64-track fixture mix while Auto DJ prepares the next deck and crossfades. A repeatable simulated network measures retry timing, deck readiness, and shared companion requests. The report includes audio diagnostics and a recording from the device. Fixture downloads stay in memory during the test.

## Cloudflare deployment

Cloudflare Workers serves the PWA and the Online library API on the same origin. GitHub Actions only runs tests and checks the build.

**Automatic deploys.** Cloudflare Workers Builds deploys every push to `main` (set up once in the dashboard: Workers & Pages → `chiptune-dj` → Settings → Builds → Connect → `tatosgames/chiptune-dj`, branch `main`, build command `npm run build:auto`, deploy command `npx wrangler deploy`; Node.js comes from `.node-version`). Git does not hold the Chiptune.app snapshot, so `build:auto` copies the Browse archive that is already published (`scripts/fetch-published-archive.mjs`) and the deploy keeps it unchanged; if the copy is incomplete the build fails and the live site stays as it is (a site that never had an archive is deployed without Browse until the first local deploy). The installed PWA then offers the new version on its own (top-bar button).

**New catalog snapshot.** Publish it with a local deploy, as below; the automatic deploys carry it on from then.

Deploy from the checkout that holds the verified Chiptune.app snapshot, using Node.js 24:

```sh
npm ci
npm run catalog:import -- --status
npx wrangler@4 whoami
npm run deploy
```

Set the Worker's `AUDIO_TICKET_SECRET` once for Online downloads. `npm run deploy` uses `npm run build:release` to package tracks up to 4 MB from the verified full snapshot in `work/chiptune-app-catalog/`. The regular local and CI builds work while an import is still running. A local deploy works from a private checkout. Workers Builds uses `npm run build:auto` to reuse the published snapshot. The app also applies the 4 MB track limit when reading an older snapshot. [Worker setup](worker/README.md) · [Catalog import](doc/SONG-COLLECTION.md#full-chiptuneapp-metadata-snapshot)

The project owner has authorized the internal and licensed audio assets for this deployment. Vite copies `public/song/`, `public/set/` and the SoundFont into `dist/` with no licensing or network check during compilation. The bundled catalog is available online and individual tracks are cached on demand. A new install starts with four random playable tracks in the queue; the full catalog remains in **Library**. Keep any local-only fixtures in `local-demo/`; put tracks intended for this deployment in `public/song/` or `public/set/` and update their manifest. Repository visibility and access to the Cloudflare URL are configured independently.

## Library

Search **Tracks** or **Favorites** as you type. Scroll the filter chips to narrow by platform, or by format when a track has no known platform. The metronome filters by BPM relative to the playing track and prioritizes harmonically compatible keys. The heart toggles a favorite, the check button selects a track, and the play button starts an isolated preview. On touch, swipe left to toggle a favorite or right to select a track. Stop the preview to resume the main set.

In **Browse**, open a folder or search titles and original paths in the published Chiptune.app snapshot. A partial last word such as `green hil` finds `Green Hill`. Browse removes decorative frames and confirmed numbering from display titles, and turns underscore-separated words into spaces where they read as a title. Explicit disc and track numbers are retained as metadata. Search results use natural alphabetical order within each relevance group, and folders retain their original track order. Alternate matches for the same song can be expanded from its row. Use the format chips to narrow the results. Returning to a folder restores its previous page and scroll position. When a Browse search finds nothing, **Search Chiptune.app** runs the same words on the live site, for songs added after the published snapshot; **Back to Browse** returns. The desktop layout shows a **source** link to each track’s Chiptune.app page when available.

Generic titles such as `Track03` and `BGM #01` include the nearest named game or collection in Browse. Folders used only for grouping, such as `Disc 2` and `Original Game Rip`, are skipped when finding that name.

The Browse home groups collections into six sections. Related releases, VGM Rips and VGMusic MIDI arrangements share folders by console or computer. VGMusic medleys and piano arrangements have their own folders under **MIDI**. Merged folders group tracks with the same song ID and retain alternate paths. Use the eye beside a collection to move it to **View hidden** at the bottom, or **Undo** to put it back. Visibility is saved on the device and applies only to the Browse home.

Use the selection bar to append tracks or replace upcoming tracks in the queue. On a Chiptune.app result not yet on the device, the blue + saves it locally and adds it to the end of the queue in one step. The **Favorites** menu imports and exports a text file with one track per line. Existing JSON backups can also be imported. Imported files, favorites, and the queue are stored on the device.

In **Library → Magic Mix**, tap **New Mix** to generate 64 preselected tracks. The list scrolls to the queue controls. Adjust the selection, then choose **Add to queue** or **Replace** to return to the player. Playback and Auto DJ settings stay unchanged. Queued online tracks download in the background for offline playback, subject to your storage limit. Use **Download for offline** to save a selection without changing the queue, or the whole draft when nothing is selected.

Choose **Magic Mix → … → Manage downloads** to see saved audio sizes, including companion files, and remove individual tracks or all downloads across mixes. Imported library files and the queue stay intact. The optional download limit blocks additional saves that exceed it. Lowering the limit keeps existing downloads. By default only the browser’s storage quota applies.

The in-memory audio caches share a 48 MiB budget, reduced to 24 MiB when the browser reports 4 GiB of RAM or less. This counts logical cache entries, including shared buffers in multiple caches. Files held for the session after an import exceeds the storage quota have a separate 16 MiB allowance. Decoder memory and active playback buffers are outside these budgets.

The Library, preview and decks play MIDI, tracker modules, AY, GBS, GYM, HES, KSS, NSF, NSFE, SAP, SPC, VGM/VGZ, USF/MiniUSF, GSF/MiniGSF, Sharp X68000 MDX (with its PDX sample bank), Farbrausch V2 modules (V2M), Doom MUS scores (played as MIDI), and ROM-independent PSID files. Chiptune.app search results from The Mod Archive (MOD, XM, S3M, IT and the other tracker formats) play and import like the rest. VGM support depends on the chips used. The bundled arcade tracks use a separate decoder for YM2151, OKIM6295 and MultiPCM. Bundled MiniUSF tracks load their cataloged companion automatically. N64 (USF/MiniUSF) is hidden from the online catalog because its decoder is the heaviest: Browse, search and Magic Mix leave it out, and bundled or imported N64 files still play. For a local MiniUSF or MiniGSF import, add the corresponding `.usflib` or `.gsflib` with its original name. From Browse and Chiptune.app results, MiniGSF and MDX tracks bring their companion files along: the Worker fetches the `.usflib`/`.gsflib` libraries their `_lib` tags name, or the `.pdx` bank an MDX song names (matched in any case), from the track's own folder, and an import stores them with the track. An MDX song whose PDX is missing plays its FM part. For a local MDX import, add its `.pdx` file too.

Console tracks show position by elapsed time. The first time one loads, its beat grid, intro, outro and key are measured from its audio in the background and remembered, so the header shows its BPM and key and Auto DJ mixes it at the measured outro into the next intro. Two tracks with known tempos are beat matched on the next bar when the incoming one can change speed (Game Music Emu formats, arcade VGM, MDX, V2M, trackers, MIDI); other console tracks (USF, GSF, SID) crossfade. On console tracks the loop button repeats two bars of audio (one when two would pass 16 s), timed from the known BPM or from the beat heard so far. Files with several songs (NSF, NSFE, GBS, HES, KSS, AY, SAP, SID) show a song picker beside the key, remembered per file. Titles, games and artists written in console files name the playing song and fill the header line, and name local imports. Channel strips with level, note and mute cover SPC, NSF/NSFE (base APU), GBS, Mega Drive VGM, MDX, V2M, SID (three voices per chip) and GSF (two pulse channels, wave, noise and the two sample channels); arcade VGM shows each YM2151 channel, each OKIM6295 voice and MultiPCM as one strip. USF has no channel control. Every console track can be seeked: where the decoder has to emulate its way to the target (everything but MDX and V2M), a Web Worker does it and the deck keeps playing until the jump is ready, at once for most formats and after a few seconds for a far jump in a Mega Drive, N64 or GBA song. A song with no stated length (most NSF, GBS and looping VGM files) fades over its last eight seconds instead of stopping dead, and a stated fade (SPC, NSFE, GSF, USF) is played after the length. NSF and GBS files start with the song their header names. RSID and ROM-dependent SID tunes need the C64 ROMs. Files too large for a phone are refused (MIDI data over 1.5 MB, trackers over 48 MB, console files over 64 MB).

## Controls

| Control | Action |
|---|---|
| ▶ (gate) | Unlocks audio and starts the first queued track, if any |
| ? | Start the 16-step interactive tutorial. Try the live controls at your own pace. Back and Continue navigate the guide. × or Escape exits without undoing your changes. |
| BPM | Tap the tempo to adjust playback speed by up to ±20% with the slider or ±1 BPM buttons. Reset restores the original speed. The next song returns to its own tempo after an Auto DJ mix. |
| ⏮ ▶ ⏭ | Previous (restart if past 3 s), play/pause, next (with Auto DJ: mix in on the next beat). Previous is disabled on the first track and Next on the last. |
| Now playing | Drag horizontally anywhere on the card to preview a position, then release to seek. A tap on the bottom strip jumps directly. Swipe up to speed up or down to slow down (80–120% of original tempo). Tap Reset to return to the original speed. With the timeline focused, use Left/Right for position, Up/Down for tempo and 0 to reset. |
| ◀ Pat / Pat ▶ | Jump one order position back or forward, landing at the end of the current pattern |
| ⟲ Loop | Repeat the current pattern until turned off (switches seamlessly at pattern end). On console tracks: repeat two bars from now; mutes changed while it repeats apply when it is released |
| Channel icon | What the channel plays, fixed for the song and shown only when the file says so: drums, percussion, bass, piano, bells, organ, guitar, strings, choir, brass, reeds, flutes, synth lead, synth pad, effects or world instruments. MIDI uses channel 10 and the General MIDI program family, and calls any part that stays below C3 bass; trackers use instrument names; console chips mark a noise voice as drums. Console strips also show the chip voice type (square, triangle, saw, noise, wavetable, FM, samples). The level bar takes the instrument colour |
| Channel strip | Tap the meter for Mute or the headphones for Solo. Swipe horizontally across either row to apply the first channel's new state to every channel crossed. Multiple solos can play together. Removing the last solo restores previous mutes. |
| Unmute all (speaker) | Clear all mutes and solos in one tap. |
| Auto DJ | Preloads the next track and mixes it in at the end of the current one's music (analysed intro and outro). Hold the button, or right-click it, to pick the transition: automatic (chosen from the energy of both ends, the tempo match and the key), fade, filter, echo out, cut on the beat or channel swap |
| Fader | Moves to the next track by hand; it only goes right. Released halfway, it stays there, or completes by itself with Auto DJ on. At the end only the new track plays and the fader returns to the start. The button next to it picks the transition (shared with Auto DJ). **SYNC** starts the new track on the beat at the current BPM; off, it starts at once at its own BPM. |
| Speaker (header) | Volume matching on/off: every track is brought to the same loudness (measured on the notes' audio while the next track waits, or during the first minute of playback), remembered per track |
| Key chip (Camelot code, e.g. 8A) | Key of the playing track, read from its notes; in the library, Matching songs sorts by BPM and harmonic key |
| + File | Adds files from the phone to the library |
| Library | Opens your tracks, favorites, and the Chiptune.app catalog (Browse) |
| 🗑 Clear | Empties the queue after a second tap ("Clear all?" stays for 3 s). The playing track keeps playing; the queue stays empty after a restart until you add tracks |

## Visualizer

No technical text on screen: the tracker data is drawn instead (`src/ui/visualizer.ts`).

| What you see | Data behind it |
|---|---|
| One vertical lane per channel, same order as the strips | Channel count |
| Note glyphs (C#5) falling in their lane, with a faint hex trail | Notes written in each row, instrument and volume (hex), timed to the audio output latency |
| Glyph colour | Instrument number |
| Horizontal position inside the lane | Pitch |
| Fall speed (two beats top to bottom) | Song tempo: BPM, speed and current tempo factor |
| Background pulse, stronger with a new hue on row 0 | Beats (every 4 rows) and pattern starts |
| Grey lane, grey glyphs | Muted channel (or not soloed) |
| Amber glyphs over the live ones | Incoming track during an Auto DJ mix |
| Bottom strip of segments, white playhead, amber tick | Order list, position inside the pattern, Auto DJ exit point |
| Line behind the glyphs | Master output waveform |

## How it works

```
main thread                         audio thread (AudioWorklet "dj-mixer")
Player (single owner of decisions)  ──commands──▶  deck A: libxmp WASM instance ──▶ output 0
  playlist, mute/solo, Auto DJ      ◀──events───   deck B: libxmp WASM instance ──▶ output 1
Mixer: gains, crossfade, limiter
  output 0 ─▶ gain A ─┐
  output 1 ─▶ gain B ─┴▶ master ─▶ limiter ─▶ analyser (scope) ─▶ speakers
```

- **MIDI engine:** [spessasynth_core](https://github.com/spessasus/spessasynth_core) 4.4.15 running inside the same worklet, with the GXSCC-FM GM 0.33 SoundFont (`public/soundfont/`). A MIDI file is shown like a module: bars are orders, 16th notes are rows (16 per bar, 4/4 assumed), used MIDI channels are lanes and strips. Mute, solo, bar jumps, bar loop, tempo match and Auto DJ work the same way.
- **Tracker engine:** [libxmp](https://github.com/libxmp/libxmp) 4.7.4 compiled to WebAssembly with wasi-sdk 25 (`native/build.sh`, wrapper in `native/xmp_glue.c`). Plays MOD, XM, S3M, IT and about 90 other tracker formats; ProWizard-packed Amiga formats included, archive depackers disabled.
- **Console engines:** Game Music Emu, an arcade VGM adapter, LazyUSF2, ViOGSF, libsidplayfp, mdxmini and the V2 synthesizer run as separate WebAssembly modules within the same AudioWorklet. The app compiles each decoder when first needed, keeps one playback context per deck, and expands VGZ before handing it to the worklet.
- **Loading off the audio thread:** a track is opened in a Web Worker (`src/audio/engine-worker.ts`), not in the worklet. For trackers and console decoders the worker's WebAssembly memory is sent over as an image and the deck's own instance of the same module continues from it, copied in over a few audio quanta (`src/audio/engine-image.ts`); the result is bit for bit what opening the file in the worklet gives. Console seeks work the same way. A MIDI file is parsed and analysed in the worker and rebuilt in the worklet a slice per quantum; each deck keeps one synthesizer, reset between songs. See [Third-party code](LICENSES.md) for source and rebuild instructions.
- **Both decks in one worklet:** sync between decks is sample-accurate. The worklet renders in 32-frame slices and checks the tracker position between slices.
- **Quantized actions:** jumps and loops are applied on the *last tick* of the row, beat or pattern, so the next row heard is already the new one (verified in `tests/engine.test.ts`).
- **Auto DJ** (`src/dj/player.ts`):
  1. while track A plays, track B is loaded on the idle deck;
  2. when A reaches its exit point (4 patterns before the end of the order list, yellow mark on the progress bar) or wraps around, B gets a tempo factor that matches A's row rate (also at half or double time) and waits;
  3. B starts exactly when A begins its next pattern; an equal-power crossfade lasts 2 patterns of A;
  4. B then glides back to its own tempo over 8 s and becomes the reference for the next mix.
  Auto DJ can adjust the incoming beat duration by up to ±25% for MIDI, ±20% for trackers, and ±16% for console tracks. It uses the decoder's tempo control to preserve pitch. The incoming track plays at its original tempo when the decoder lacks tempo control, either BPM is unknown, or the required adjustment exceeds its limit.
- **Tempo:** tracker tempo is rows per second = `bpm / (2.5 × speed)`; displayed BPM assumes 4 rows per beat.

Settings live in `DEFAULT_AUTODJ` (`src/dj/player.ts`): `exitPatterns`, `fadePatterns`, `maxDeviation`, `settleSeconds`.

## Rebuild the WASM engine

```bash
# wasi-sdk 25: https://github.com/WebAssembly/wasi-sdk/releases (x86_64 or arm64 Linux/macOS)
git clone --depth 1 https://github.com/libxmp/libxmp.git ../libxmp
WASI_SDK=/path/to/wasi-sdk-25.0-x86_64-linux LIBXMP=../libxmp npm run build:wasm
```

## Files

```
native/xmp_glue.c     C wrapper exported to JS (dj_* functions)
native/build.sh       wasi-sdk build of public/xmp.wasm
public/xmp.wasm       prebuilt engine (626 KB)
public/set/           bundled set manifest and any redistributable modules
src/audio/            WASI shim, libxmp binding, MIDI engine, deck interface, AudioWorklet, mixer, protocol
public/soundfont/     GXSCC-FM GM 0.33 SoundFont used for MIDI
src/dj/               tempo math, Player (playlist, mute/solo, jumps, Auto DJ)
src/library/          bundled set + local files in IndexedDB
src/ui/view.ts        plain DOM UI (no framework)
tests/                Vitest: tempo math, engine on real modules, Player/Auto DJ with a fake mixer
```

See `NOTES.md` for status, tests performed and known limitations, `LICENSES.md` for third-party code and music.
