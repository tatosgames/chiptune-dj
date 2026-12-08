/* Thin WASM wrapper around Game_Music_Emu for the Chiptune DJ AudioWorklet. */
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <math.h>
#include "gme.h"

#define EXPORT(name) extern "C" __attribute__((export_name(#name)))

struct Deck {
  Music_Emu* emu;
  int duration_ms;
  int tracks;
  char title[256];
};

static void read_track_info(Deck* deck, int track) {
  deck->duration_ms = 0;
  deck->title[0] = '\0';
  gme_info_t* info = NULL;
  if (gme_track_info(deck->emu, &info, track) != NULL || info == NULL) return;
  deck->duration_ms = info->play_length > 0 ? info->play_length : 0;
  const char* title = info->song[0] ? info->song : info->game;
  if (title) {
    strncpy(deck->title, title, sizeof(deck->title) - 1);
    deck->title[sizeof(deck->title) - 1] = '\0';
  }
  gme_free_info(info);
}

/* Returns a context pointer, or zero when the input is unsupported or corrupt. */
EXPORT(dj_open) Deck* dj_open(int sample_rate, const uint8_t* data, int size) {
  if (sample_rate <= 0 || data == NULL || size <= 0) return NULL;
  Deck* deck = (Deck*)calloc(1, sizeof(Deck));
  if (deck == NULL) return NULL;
  if (gme_open_data(data, size, &deck->emu, sample_rate) != NULL || deck->emu == NULL) {
    free(deck);
    return NULL;
  }
  deck->tracks = gme_track_count(deck->emu);
  if (deck->tracks < 1 || gme_start_track(deck->emu, 0) != NULL) {
    gme_delete(deck->emu);
    free(deck);
    return NULL;
  }
  gme_ignore_silence(deck->emu, 0);
  read_track_info(deck, 0);
  return deck;
}

EXPORT(dj_close) void dj_close(Deck* deck) {
  if (deck == NULL) return;
  if (deck->emu != NULL) gme_delete(deck->emu);
  free(deck);
}

/* Writes interleaved signed 16-bit stereo PCM. Returns frames written, zero on end, or -1 on decoder failure. */
EXPORT(dj_render) int dj_render(Deck* deck, int frames, int16_t* output) {
  if (deck == NULL || deck->emu == NULL || output == NULL || frames <= 0) return 0;
  if (gme_track_ended(deck->emu)) {
    memset(output, 0, (size_t)frames * 2 * sizeof(*output));
    return 0;
  }
  if (gme_play(deck->emu, frames * 2, output) != NULL) {
    memset(output, 0, (size_t)frames * 2 * sizeof(*output));
    return -1;
  }
  return frames;
}

EXPORT(dj_duration) int dj_duration(const Deck* deck) { return deck == NULL ? 0 : deck->duration_ms; }
EXPORT(dj_position) int dj_position(const Deck* deck) { return deck == NULL || deck->emu == NULL ? 0 : gme_tell_scaled(deck->emu); }
EXPORT(dj_seek) int dj_seek(Deck* deck, int milliseconds) {
  return deck != NULL && deck->emu != NULL && milliseconds >= 0 && gme_seek_scaled(deck->emu, milliseconds) == NULL;
}
EXPORT(dj_tracks) int dj_tracks(const Deck* deck) { return deck == NULL ? 0 : deck->tracks; }
EXPORT(dj_set_track) int dj_set_track(Deck* deck, int track) {
  if (deck == NULL || deck->emu == NULL || track < 0 || track >= deck->tracks) return 0;
  if (gme_start_track(deck->emu, track) != NULL) return 0;
  read_track_info(deck, track);
  return 1;
}
EXPORT(dj_voices) int dj_voices(const Deck* deck) { return deck == NULL || deck->emu == NULL ? 0 : gme_voice_count(deck->emu); }
EXPORT(dj_mute) void dj_mute(Deck* deck, int channel, int muted) {
  if (deck != NULL && deck->emu != NULL && channel >= 0 && channel < gme_voice_count(deck->emu)) gme_mute_voice(deck->emu, channel, muted != 0);
}
/* The DJ API expresses values above one as slower. GME expresses values above one as faster. */
EXPORT(dj_tempo) void dj_tempo(Deck* deck, double duration_multiplier) {
  if (deck != NULL && deck->emu != NULL && duration_multiplier > 0.0) gme_set_tempo(deck->emu, 1.0 / duration_multiplier);
}
/* Writes [level 0..255 or -1 if unknown, MIDI note or 0] per voice; returns the voice count written. */
EXPORT(dj_meters) int dj_meters(const Deck* deck, int32_t* out, int max) {
  if (deck == NULL || deck->emu == NULL || out == NULL) return 0;
  int count = gme_voice_count(deck->emu);
  if (count > max) count = max;
  for (int i = 0; i < count; i++) {
    int level;
    double hz;
    gme_voice_meter(deck->emu, i, &level, &hz);
    int note = 0;
    if (level > 0 && hz > 8.0 && hz < 20000.0) {
      note = (int)lround(69.0 + 12.0 * log2(hz / 440.0));
      if (note < 1 || note > 127) note = 0;
    }
    out[i * 2] = level;
    out[i * 2 + 1] = note;
  }
  return count;
}
EXPORT(dj_title) const char* dj_title(const Deck* deck) { return deck == NULL ? "" : deck->title; }
EXPORT(dj_voice_name) const char* dj_voice_name(const Deck* deck, int channel) {
  if (deck == NULL || deck->emu == NULL || channel < 0 || channel >= gme_voice_count(deck->emu)) return "";
  const char* name = gme_voice_name(deck->emu, channel);
  return name == NULL ? "" : name;
}
