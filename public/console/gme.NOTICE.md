# Game Music Emu notice

`gme.wasm` is built from Game Music Emu 0.6.6 at revision
`579fc3b64ae20fe3c1adbd4561c44c9f222136b9` and `native/gme_glue.cpp`, with the
MAME YM2612 emulator (`VGM_YM2612_MAME`) for Mega Drive VGM. It needs about a
tenth of the CPU time of the Nuked OPN2 emulator, the library's default.

The Game Music Emu source in this build is modified: it adds `gme_voice_meter`,
which reports the current level and pitch of each voice from the emulated chip
registers (SPC, NSF/NSFE base APU, GBS, VGM with YM2612 or SN76489; the
YM2612 DAC from the PCM samples the player sends to the output), and the
SPC resampler is refilled 256 samples at a time instead of a twentieth of a
second (same output, no long single call). Every modified file starts with a
notice line, and `native/gme-voice-meter.patch` holds the complete change
against the revision above. The wrapper turns the library's silence detection
off and ends a silent song itself. It also plays the fade a file states after
its length (eight seconds for a song with no stated length), starts NSF and GBS
files with the song their header names, and seeks at the song's own tempo.

Game Music Emu is licensed under GNU Lesser General Public License version 2.1
(complete text in `gme.LICENSE.txt`). The MAME YM2612 emulator is licensed under
GNU General Public License version 2 or later, so `gme.wasm` as a whole is
distributed under GNU General Public License version 2 or later (complete text in
`gme.GPL.txt`). `gme-source.tar.gz` contains the
exact Game Music Emu source checkout, wrapper and build script for this WASM.

Rebuild after extracting that archive:

```bash
WASI_SDK=/path/to/wasi-sdk-25 GME="$PWD/game-music-emu" bash native/build-gme.sh
```

The result is `public/console/gme.wasm`.

This build enables AY, GBS, GYM, HES, KSS, NSF, NSFE, SAP, SPC, SP2 and raw
VGM. The application expands VGZ before passing it to this decoder. Compressed
SP2 input is unavailable in this build.
