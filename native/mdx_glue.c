/*
 * Sharp X68000 MDX decoder for Web Audio: mdxmini (MXDRV re-player with the MAME YM2151 core and PCM8 for the
 * OKI ADPCM samples of a PDX bank) behind the same dj_* API as the other console decoders. The MDX core is the one
 * webMDX uses. Files are read from memory: mdxmini's fopen calls go to the small file table below (see mdx-build.sh).
 */
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include "mdxmini.h"
#include "mdx2151.h"

#define EXPORT(name) __attribute__((export_name(#name)))
#define MAX_FILES 8
#define MAX_NAME 256

/* Tracks muted by the mixer: bit n silences track n (FM 0-7, then ADPCM/PCM8). Read by the patched note_on. */
unsigned int dj_mdx_mute_mask = 0;
/* Length of a sequencer tick against the song's own, in 1/65536 (see mdx-build.sh). 65536 is the song as written. */
int dj_mdx_tick_scale = 65536;
/* Song length in milliseconds, left by the patched length scan. */
int dj_mdx_length_ms = 0;
/* The decoded PDX bank outlives a reopen: decoding its ADPCM again on every backward seek took most of the time. */
extern PDX_DATA *dj_pdx_cache;
extern int dj_pdx_keep;

typedef struct {
  char name[MAX_NAME];
  uint8_t *data;
  int size;
} File;

static File staged[MAX_FILES];
static int staged_count = 0;

typedef struct {
  const File *file;
  long pos;
} Handle;

static const char *base_name(const char *path) {
  const char *slash = strrchr(path, '/');
  const char *back = strrchr(path, '\\');
  if (back && (!slash || back > slash)) slash = back;
  return slash ? slash + 1 : path;
}

/* PDX names in MDX headers rarely match the file's case, so names match case-insensitively by base name. */
FILE *mem_fopen(const char *path, const char *mode) {
  if (!path || !mode || mode[0] != 'r') return NULL;
  const char *wanted = base_name(path);
  for (int i = 0; i < staged_count; i++) {
    if (strcasecmp(base_name(staged[i].name), wanted) != 0) continue;
    Handle *h = malloc(sizeof(Handle));
    if (!h) return NULL;
    h->file = &staged[i];
    h->pos = 0;
    return (FILE *)h;
  }
  return NULL;
}

size_t mem_fread(void *out, size_t size, size_t count, FILE *stream) {
  Handle *h = (Handle *)stream;
  if (!h || !size) return 0;
  long left = h->file->size - h->pos;
  size_t items = left > 0 ? (size_t)left / size : 0;
  if (items > count) items = count;
  memcpy(out, h->file->data + h->pos, items * size);
  h->pos += (long)(items * size);
  return items;
}

int mem_fseek(FILE *stream, long offset, int whence) {
  Handle *h = (Handle *)stream;
  if (!h) return -1;
  long pos = whence == SEEK_SET ? offset : whence == SEEK_CUR ? h->pos + offset : h->file->size + offset;
  if (pos < 0 || pos > h->file->size) return -1;
  h->pos = pos;
  return 0;
}

long mem_ftell(FILE *stream) { return stream ? ((Handle *)stream)->pos : -1; }

int mem_fclose(FILE *stream) {
  free(stream);
  return 0;
}

typedef struct {
  t_mdxmini mdx;
  int open;
  int rate;
  int duration_ms;
  int ended;
  /* Position in output frames of the song at its own tempo. */
  double frame;
  PDX_DATA *pdx;
  /* Copies of the song and its PDX: seeking backwards reopens the song from them. */
  File files[MAX_FILES];
  int file_count;
  short pcm[2 * 1024];
} Deck;

static int stage_copy(const char *name, const uint8_t *data, int size) {
  if (!name || !*name || !data || size <= 0 || staged_count >= MAX_FILES) return 0;
  File *f = &staged[staged_count];
  f->data = malloc((size_t)size);
  if (!f->data) return 0;
  memcpy(f->data, data, (size_t)size);
  strncpy(f->name, name, MAX_NAME - 1);
  f->name[MAX_NAME - 1] = 0;
  f->size = size;
  staged_count++;
  return 1;
}

EXPORT(dj_file) int dj_file(const char *name, const uint8_t *data, int size) { return stage_copy(name, data, size); }

EXPORT(dj_clear_files) void dj_clear_files(void) {
  /* Ownership moves to a deck in dj_open; anything left over is released here. */
  for (int i = 0; i < staged_count; i++) free(staged[i].data);
  staged_count = 0;
}

static int reopen(Deck *d) {
  if (d->open) {
    d->pdx = d->mdx.pdx;
    dj_pdx_keep = 1;
    mdx_close(&d->mdx);
    dj_pdx_keep = 0;
    d->open = 0;
  }
  memset(&d->mdx, 0, sizeof(d->mdx));
  for (int i = 0; i < d->file_count; i++) staged[i] = d->files[i];
  staged_count = d->file_count;
  mdx_set_rate(d->rate);
  dj_pdx_cache = d->pdx;
  int ok = mdx_open(&d->mdx, "/track.mdx", "/") == 0;
  dj_pdx_cache = NULL;
  staged_count = 0; /* the deck still owns the copies */
  if (!ok) {
    /* Released or not by the failed open, the bank is not used again. */
    d->pdx = NULL;
    return 0;
  }
  d->open = 1;
  mdx_set_max_loop(&d->mdx, 2);
  d->frame = 0;
  d->ended = 0;
  return 1;
}

EXPORT(dj_close) void dj_close(Deck *d) {
  if (!d) return;
  if (d->open) mdx_close(&d->mdx);
  for (int i = 0; i < d->file_count; i++) free(d->files[i].data);
  free(d);
}

EXPORT(dj_open) Deck *dj_open(int rate, const uint8_t *data, int size) {
  if (rate < 8000 || rate > 192000 || !data || size < 16) {
    dj_clear_files();
    return NULL;
  }
  Deck *d = calloc(1, sizeof(Deck));
  if (!d) {
    dj_clear_files();
    return NULL;
  }
  d->rate = rate;
  dj_mdx_mute_mask = 0;
  dj_mdx_tick_scale = 65536;
  /* The song first, then the companions staged with dj_file (the PDX bank). */
  if (staged_count >= MAX_FILES) dj_clear_files();
  for (int i = staged_count; i > 0; i--) staged[i] = staged[i - 1];
  staged_count++;
  staged[0].size = 0;
  staged[0].data = malloc((size_t)size);
  if (!staged[0].data) {
    staged_count--;
    for (int i = 0; i < staged_count; i++) staged[i] = staged[i + 1];
    dj_clear_files();
    free(d);
    return NULL;
  }
  memcpy(staged[0].data, data, (size_t)size);
  staged[0].size = size;
  strcpy(staged[0].name, "track.mdx");
  for (int i = 0; i < staged_count; i++) d->files[i] = staged[i];
  d->file_count = staged_count;
  staged_count = 0;
  if (!reopen(d)) {
    dj_close(d);
    return NULL;
  }
  /* The scan runs the sequence through with the chip silent, then sets the player up again from the top. */
  int seconds = mdx_get_length(&d->mdx);
  d->duration_ms = seconds > 0 && seconds < 3600 ? dj_mdx_length_ms : 0;
  d->mdx.samples = 0;
  return d;
}

EXPORT(dj_duration) int dj_duration(const Deck *d) { return d ? d->duration_ms : 0; }

/* Stereo 16-bit frames; fewer than asked when the song has ended. */
EXPORT(dj_render) int dj_render(Deck *d, int frames, short *out) {
  if (!d || !d->open || frames <= 0 || frames > 1024 || !out) return 0;
  if (d->ended) return 0;
  int channels = d->mdx.channels > 0 ? d->mdx.channels : 2;
  int next = mdx_calc_sample(&d->mdx, channels == 2 ? out : d->pcm, frames);
  if (channels == 1) {
    for (int i = frames - 1; i >= 0; i--) out[i * 2] = out[i * 2 + 1] = d->pcm[i];
  }
  d->frame += frames * 65536.0 / dj_mdx_tick_scale;
  if (!next) d->ended = 1;
  return frames;
}

/* Seeks by running the song's sequence without synthesising sound; backwards seeks start over. */
EXPORT(dj_seek) int dj_seek(Deck *d, int ms) {
  if (!d || ms < 0) return 0;
  int64_t target = (int64_t)ms * d->rate / 1000;
  if (target < d->frame && !reopen(d)) return 0;
  int64_t pending = 0;
  while (d->frame + pending < target) {
    if (!mdx_next_frame(&d->mdx)) {
      d->ended = 1;
      break;
    }
    pending += (int64_t)d->rate * mdx_frame_length(&d->mdx) / 1000000;
  }
  d->frame += pending;
  d->mdx.samples = 0;
  return 1;
}

/* Speed for beatmatching: above one is slower. Only the sequencer's tick changes length, so pitch stays. */
EXPORT(dj_tempo) void dj_tempo(Deck *d, double duration_multiplier) {
  if (!d || !(duration_multiplier >= 0.25 && duration_multiplier <= 4.0)) return;
  dj_mdx_tick_scale = (int)(duration_multiplier * 65536.0 + 0.5);
}

EXPORT(dj_voices) int dj_voices(const Deck *d) {
  return d && d->open && d->mdx.mdx ? (d->mdx.mdx->tracks > 16 ? 16 : d->mdx.mdx->tracks) : 0;
}

EXPORT(dj_mute) void dj_mute(Deck *d, int voice, int muted) {
  if (!d || !d->open || voice < 0 || voice >= dj_voices(d)) return;
  if (muted) {
    dj_mdx_mute_mask |= 1u << voice;
    if (voice < 8) ym2151_note_off(voice, d->mdx.songdata);
    else pcm8_note_off(voice - 8, d->mdx.songdata);
  } else {
    dj_mdx_mute_mask &= ~(1u << voice);
  }
}

/* Track names for the strips: the eight YM2151 channels, then the ADPCM (PCM8) tracks. */
EXPORT(dj_voice_name) const char *dj_voice_name(const Deck *d, int voice) {
  static char name[16];
  if (!d || voice < 0 || voice >= dj_voices(d)) return "";
  if (voice < 8) snprintf(name, sizeof name, "FM %d", voice + 1);
  else snprintf(name, sizeof name, "ADPCM %d", voice - 7);
  return name;
}

/* [level 0..255, MIDI note or 0] per track: sounding while its note is held, at the track's volume. */
EXPORT(dj_meters) int dj_meters(const Deck *d, int32_t *out, int max) {
  int count = dj_voices(d);
  if (!out || count <= 0) return 0;
  if (count > max) count = max;
  for (int i = 0; i < count; i++) {
    const TRACK_WORK *t = &d->mdx.mdx->track[i];
    int keyed = t->note >= 0 && !(dj_mdx_mute_mask & (1u << i));
    int volume = t->volume < 0 ? 0 : t->volume > 127 ? 127 : t->volume;
    out[i * 2] = keyed ? 40 + volume * 215 / 127 : 0;
    /* MDX note 0 is o0 D#; ADPCM tracks pick samples, not pitches. */
    out[i * 2 + 1] = keyed && i < 8 && t->note + 15 < 128 ? t->note + 15 : 0;
  }
  return count;
}
