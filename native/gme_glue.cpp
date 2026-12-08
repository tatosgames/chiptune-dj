/* Thin WASM wrapper around Game_Music_Emu for the Chiptune DJ AudioWorklet. */
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <math.h>
#include "gme.h"

#define EXPORT(name) extern "C" __attribute__((export_name(#name)))

/* A song with no sound for this long has ended (the same limit as Game Music Emu's own detection). */
#define SILENCE_SECONDS 6
/* Samples this close to zero count as silence (Game Music Emu's threshold). */
#define SILENCE_LEVEL 0x10
/* Fade for a song with no stated length (it loops for ever, or the file says nothing): what players use. */
#define DEFAULT_FADE_MS 8000

struct Deck {
  Music_Emu* emu;
  /* The whole track: its length, then its fade. */
  int duration_ms;
  /* Where the fade starts and how long it lasts, in the song's own time (0: the song ends by itself). */
  int fade_start_ms;
  int fade_ms;
  /* Song time at the end of the last render, for the fade. */
  int position_ms;
  /* Game Music Emu's tempo (above one is faster); 1 when the deck plays the song as written. */
  double tempo;
  int tracks;
  int track;
  int sample_rate;
  unsigned muted;
  long silent_frames;
  int ended;
  char title[256];
};

static void read_track_info(Deck* deck, int track) {
  deck->duration_ms = deck->fade_start_ms = deck->fade_ms = deck->position_ms = 0;
  deck->title[0] = '\0';
  gme_info_t* info = NULL;
  if (gme_track_info(deck->emu, &info, track) != NULL || info == NULL) return;
  deck->duration_ms = info->play_length > 0 ? info->play_length : 0;
  /*
   * The fade the file states (SPC tags, NSFE), played after the length. A song without a stated length is cut
   * where Game Music Emu's rule says (two loops, or two and a half minutes): it fades there instead of stopping dead.
   */
  deck->fade_ms = info->fade_length > 0 ? (info->fade_length < 60000 ? info->fade_length : 60000)
    : info->length <= 0 && deck->duration_ms > 0 ? DEFAULT_FADE_MS : 0;
  deck->fade_start_ms = deck->duration_ms;
  if (deck->fade_ms > 0) deck->duration_ms += deck->fade_ms;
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
  deck->sample_rate = sample_rate;
  deck->tempo = 1.0;
  deck->tracks = gme_track_count(deck->emu);
  /*
   * Game Music Emu's own silence detection is off: it ended a song after a second with every voice muted (it looks
   * ahead at several times real speed, which also cost CPU in bursts) and delayed an unmute by seconds. dj_render
   * ends a silent song instead, and only while no voice is muted.
   */
  gme_ignore_silence(deck->emu, 1);
  /* NSF and GBS files name the song to start with (counted from 1). */
  int first = 0;
  if (size > 7 && memcmp(data, "NESM\x1a", 5) == 0) first = data[7] - 1;
  else if (size > 5 && memcmp(data, "GBS", 3) == 0) first = data[5] - 1;
  if (first < 0 || first >= deck->tracks) first = 0;
  if (deck->tracks < 1 || gme_start_track(deck->emu, first) != NULL) {
    gme_delete(deck->emu);
    free(deck);
    return NULL;
  }
  read_track_info(deck, first);
  deck->track = first;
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
  if (deck->ended || gme_track_ended(deck->emu)) {
    memset(output, 0, (size_t)frames * 2 * sizeof(*output));
    return 0;
  }
  if (gme_play(deck->emu, frames * 2, output) != NULL) {
    memset(output, 0, (size_t)frames * 2 * sizeof(*output));
    return -1;
  }
  /* The fade follows the song's own time, so it stays in place when the deck's tempo changes. */
  const int from = deck->position_ms;
  const int to = deck->position_ms = gme_tell_scaled(deck->emu);
  if (deck->fade_ms > 0 && to > deck->fade_start_ms) {
    for (int i = 0; i < frames; i++) {
      double at = from + (double)(to - from) * i / frames;
      double level = at <= deck->fade_start_ms ? 1.0 : 1.0 - (at - deck->fade_start_ms) / deck->fade_ms;
      if (level < 0.0) level = 0.0;
      output[i * 2] = (int16_t)(output[i * 2] * level);
      output[i * 2 + 1] = (int16_t)(output[i * 2 + 1] * level);
    }
  }
  int silent = deck->muted == 0;
  for (int i = 0; silent && i < frames * 2; i++) {
    if (output[i] > SILENCE_LEVEL || output[i] < -SILENCE_LEVEL) silent = 0;
  }
  deck->silent_frames = silent ? deck->silent_frames + frames : 0;
  if (deck->silent_frames >= (long)SILENCE_SECONDS * deck->sample_rate) deck->ended = 1;
  return frames;
}

EXPORT(dj_duration) int dj_duration(const Deck* deck) { return deck == NULL ? 0 : deck->duration_ms; }
EXPORT(dj_position) int dj_position(const Deck* deck) { return deck == NULL || deck->emu == NULL ? 0 : gme_tell_scaled(deck->emu); }
EXPORT(dj_seek) int dj_seek(Deck* deck, int milliseconds) {
  if (deck == NULL || deck->emu == NULL || milliseconds < 0) return 0;
  /*
   * Seek at the song's own tempo: a backward seek restarts the track, some emulators then run at their own tempo
   * again, and the distance to skip was counted with the deck's (an SPC landed at twice the position at half speed).
   */
  if (deck->tempo != 1.0) gme_set_tempo(deck->emu, 1.0);
  gme_err_t failed = gme_seek_scaled(deck->emu, milliseconds);
  if (deck->tempo != 1.0) gme_set_tempo(deck->emu, deck->tempo);
  if (failed != NULL) return 0;
  /* Seeking backwards restarts the track, and a VGM then sets its chips up again without the mutes. */
  gme_mute_voices(deck->emu, (int)deck->muted);
  deck->position_ms = gme_tell_scaled(deck->emu);
  deck->silent_frames = 0;
  deck->ended = 0;
  return 1;
}
EXPORT(dj_track) int dj_track(const Deck* deck) { return deck == NULL ? 0 : deck->track; }
EXPORT(dj_tracks) int dj_tracks(const Deck* deck) { return deck == NULL ? 0 : deck->tracks; }
EXPORT(dj_set_track) int dj_set_track(Deck* deck, int track) {
  if (deck == NULL || deck->emu == NULL || track < 0 || track >= deck->tracks) return 0;
  if (gme_start_track(deck->emu, track) != NULL) return 0;
  read_track_info(deck, track);
  if (deck->tempo != 1.0) gme_set_tempo(deck->emu, deck->tempo);
  gme_mute_voices(deck->emu, (int)deck->muted);
  deck->track = track;
  deck->silent_frames = 0;
  deck->ended = 0;
  return 1;
}
EXPORT(dj_voices) int dj_voices(const Deck* deck) { return deck == NULL || deck->emu == NULL ? 0 : gme_voice_count(deck->emu); }
EXPORT(dj_mute) void dj_mute(Deck* deck, int channel, int muted) {
  if (deck == NULL || deck->emu == NULL || channel < 0 || channel >= gme_voice_count(deck->emu)) return;
  gme_mute_voice(deck->emu, channel, muted != 0);
  if (muted) deck->muted |= 1u << channel;
  else deck->muted &= ~(1u << channel);
  deck->silent_frames = 0;
}
/* The DJ API expresses values above one as slower. GME expresses values above one as faster. */
EXPORT(dj_tempo) void dj_tempo(Deck* deck, double duration_multiplier) {
  if (deck == NULL || deck->emu == NULL || !(duration_multiplier > 0.0)) return;
  deck->tempo = 1.0 / duration_multiplier;
  gme_set_tempo(deck->emu, deck->tempo);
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
