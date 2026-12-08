/*
 * Farbrausch V2 (.v2m) decoder for Web Audio: webV2M's V2 synth and player sources (Juergen Wothke's port of
 * jgilje's portable v2m-player) behind the same dj_* API as the other console decoders. See v2m-build.sh for the
 * two lines added to the synth (per-channel level and mute).
 */
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <new>
#include "sounddef.h"
#include "v2mconv.h"
// The player keeps each channel's last note private; the strips read it.
#define private public
#include "v2mplayer.h"
#undef private

#define EXPORT(name) extern "C" __attribute__((export_name(#name)))
#define MAX_FRAMES 1024
#define MAX_SONG_MS 3600000u
#define TAIL_MS 3000

/* Read by the patched synth: channels to silence, and each channel's recent peak (decayed here). */
unsigned int v2_mute_mask = 0;
float v2_chan_level[16];
/* Read by the patched player: the time between events against the song's own, in 1/65536. */
unsigned int v2_tick_scale = 65536;

struct Deck {
  V2MPlayer player;
  unsigned char *song = nullptr;
  int rate = 0;
  int duration_ms = 0;
  /* Position in output frames of the song at its own tempo. */
  double frame = 0;
  float pcm[MAX_FRAMES * 2];
};

static bool sound_defs = false;

EXPORT(dj_open) Deck *dj_open(int rate, const uint8_t *data, int size) {
  if (!data || size < 64 || rate < 8000 || rate > 192000) return nullptr;
  if (!sound_defs) {
    sdInit();
    sound_defs = true;
  }
  // A time division of 0 would divide by zero on the first tick.
  if (!(data[0] | data[1] | data[2] | data[3])) return nullptr;
  if (CheckV2MVersion(data, size) < 0) return nullptr;
  Deck *deck = new (std::nothrow) Deck;
  if (!deck) return nullptr;
  int length = 0;
  ConvertV2M(data, size, &deck->song, &length);
  deck->rate = rate;
  v2_tick_scale = 65536;
  deck->player.Init();
  if (!deck->song || length <= 0 || !deck->player.Open(deck->song, rate)) {
    delete[] deck->song;
    delete deck;
    return nullptr;
  }
  // The player's own Length() depends on the sample rate and stops short of the end. Walk the events to the end of
  // the song instead (no audio is rendered) and leave time for the last notes to ring out.
  deck->player.Play(MAX_SONG_MS);
  uint64_t frames = deck->player.m_timeoffset;
  uint64_t ms = frames * 1000 / uint64_t(rate) + TAIL_MS;
  deck->duration_ms = frames > 0 && ms < MAX_SONG_MS ? int(ms) : 0;
  v2_mute_mask = 0;
  memset(v2_chan_level, 0, sizeof v2_chan_level);
  deck->player.Play(0);
  return deck;
}

EXPORT(dj_close) void dj_close(Deck *deck) {
  if (!deck) return;
  deck->player.Close();
  delete[] deck->song;
  delete deck;
}

EXPORT(dj_duration) int dj_duration(const Deck *deck) { return deck ? deck->duration_ms : 0; }

/* Stereo 16-bit frames; fewer than asked once the song is over. */
EXPORT(dj_render) int dj_render(Deck *deck, int frames, int16_t *out) {
  if (!deck || !out || frames <= 0 || frames > MAX_FRAMES) return 0;
  if (deck->duration_ms && deck->frame * 1000.0 / deck->rate >= deck->duration_ms) return 0;
  // The strips fall at the same speed whatever the call size (0.85 per 128 frames).
  const float decay = powf(0.85f, float(frames) / 128.0f);
  for (float &level : v2_chan_level) level *= decay;
  deck->player.Render(deck->pcm, uint32_t(frames));
  for (int i = 0; i < frames * 2; i++) {
    float v = deck->pcm[i] * 32768.0f;
    out[i] = int16_t(v < -32767.0f ? -32767.0f : v > 32767.0f ? 32767.0f : v);
  }
  deck->frame += frames * 65536.0 / v2_tick_scale;
  return frames;
}

EXPORT(dj_seek) int dj_seek(Deck *deck, int ms) {
  if (!deck || ms < 0) return 0;
  // Positions are in the song's own time: walk there at its own tempo.
  const unsigned int scale = v2_tick_scale;
  v2_tick_scale = 65536;
  deck->player.Play(uint32_t(ms));
  v2_tick_scale = scale;
  // The wait for the next event was counted at the song's own tempo.
  auto &state = deck->player.m_state;
  if (scale != 65536 && state.state == V2MPlayer::PlayerState::PLAYING) {
    state.smpldelta = uint32_t(uint64_t(state.smpldelta) * scale >> 16);
  }
  deck->frame = double(ms) * deck->rate / 1000.0;
  return 1;
}

/* Speed for beatmatching: above one is slower. Only the time between events changes, so pitch stays. */
EXPORT(dj_tempo) void dj_tempo(Deck *deck, double duration_multiplier) {
  if (!deck || !(duration_multiplier >= 0.25 && duration_multiplier <= 4.0)) return;
  v2_tick_scale = (unsigned int)(duration_multiplier * 65536.0 + 0.5);
}

/* The sixteen MIDI channels of the song. */
EXPORT(dj_voices) int dj_voices(const Deck *deck) { return deck ? 16 : 0; }

EXPORT(dj_mute) void dj_mute(Deck *, int voice, int muted) {
  if (voice < 0 || voice >= 16) return;
  if (muted) v2_mute_mask |= 1u << voice;
  else v2_mute_mask &= ~(1u << voice);
}

EXPORT(dj_voice_name) const char *dj_voice_name(const Deck *, int voice) {
  static char name[16];
  if (voice < 0 || voice >= 16) return "";
  snprintf(name, sizeof name, "V2 %d", voice + 1);
  return name;
}

/* [level 0..255, MIDI note or 0] per channel, from the channel's output peak and its last note. */
EXPORT(dj_meters) int dj_meters(const Deck *deck, int32_t *out, int max) {
  if (!deck || !out) return 0;
  int count = max < 16 ? max : 16;
  for (int i = 0; i < count; i++) {
    float peak = (v2_mute_mask & (1u << i)) ? 0.0f : v2_chan_level[i] * 0.5f;
    int level = peak < 0.002f ? 0 : int(255.0f * (peak > 1.0f ? 1.0f : peak < 0.0f ? 0.0f : __builtin_sqrtf(peak)));
    out[i * 2] = level;
    int note = deck->player.m_state.chan[i].lastnte;
    out[i * 2 + 1] = level > 0 && note > 0 && note < 128 ? note : 0;
  }
  return count;
}
