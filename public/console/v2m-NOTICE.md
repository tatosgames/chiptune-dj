# V2M decoder

`v2m.wasm` plays Farbrausch V2 modules (`.v2m`). It is built with `native/v2m-build.sh` from the V2 synth and
player sources of [webV2M](https://bitbucket.org/wothke/webV2M/) by Juergen Wothke (2018-2023), a port of
[jgilje/v2m-player](https://github.com/jgilje/v2m-player), which is the portable version of the V2 synth by
Tammo "kb" Hinrichs and Farbrausch (2000-2008). The sources are under the Artistic License 2.0
([licence text](v2m.LICENSE.txt)).

webV2M's `src` folder was used as published on 2026-12-08 (every source file checked against webV2M by SHA-256);
its `emscripten` adapter is replaced by `native/v2m_glue.cpp`, which exposes the same player through the dj_*
interface of this app's other decoders.

Changes in this Modified Version (2026-12-08): `synth_core.cpp` gains one block in the channel loop that records
each channel's output peak (for the channel strips) and silences channels the player mutes. `v2mplayer.cpp` gets
three fixes: a time signature with a zero or oversized denominator no longer divides by zero or loops forever,
`Play(ms)` clears the sample delta at each step so a seek lands where asked, and the speech table stops at its 256
slots. For beat matching, the time to the next event follows a tempo scale set by the player (`UpdateSampleDelta` in
`v2mplayer.cpp`); pitch is not affected. Playback of a song at its own tempo is unchanged. The complete corresponding source, with the build script, the glue and the licence, is in
[`v2m-source.tar.gz`](v2m-source.tar.gz). This build is not the Standard Version and is named "Chiptune DJ V2M
decoder"; the Standard Version is available from the links above.
