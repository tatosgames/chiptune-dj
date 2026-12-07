/* Thin WASM wrapper around libxmp for the Chiptune DJ AudioWorklet. */
#include <stdlib.h>
#include <string.h>
#include "xmp.h"

#define EXPORT(name) __attribute__((export_name(#name)))

#define MAX_FRAMES 4096
#define INFO_HEAD 13
#define INFO_PER_CH 6

typedef struct {
  xmp_context ctx;
  int loaded;
  int playing;
  short pcm[MAX_FRAMES * 2];
  float left[MAX_FRAMES];
  float right[MAX_FRAMES];
  int info[INFO_HEAD + XMP_MAX_CHANNELS * INFO_PER_CH];
  int channels;
  int ended;
  int rate;
} Deck;

EXPORT(dj_malloc) void *dj_malloc(int n) { return malloc(n); }
EXPORT(dj_free) void dj_free(void *p) { free(p); }

EXPORT(dj_create) Deck *dj_create(void) {
  Deck *d = calloc(1, sizeof(Deck));
  if (!d) return 0;
  d->ctx = xmp_create_context();
  return d;
}

EXPORT(dj_destroy) void dj_destroy(Deck *d) {
  if (!d) return;
  if (d->playing) xmp_end_player(d->ctx);
  if (d->loaded) xmp_release_module(d->ctx);
  xmp_free_context(d->ctx);
  free(d);
}

/* Returns 0 on success, negative libxmp error otherwise. */
EXPORT(dj_load) int dj_load(Deck *d, const void *data, int len, int rate) {
  if (d->playing) { xmp_end_player(d->ctx); d->playing = 0; }
  if (d->loaded) { xmp_release_module(d->ctx); d->loaded = 0; }
  int r = xmp_load_module_from_memory(d->ctx, data, len);
  if (r < 0) return r;
  d->loaded = 1;
  r = xmp_start_player(d->ctx, rate, 0);
  if (r < 0) return r;
  d->rate = rate;
  d->playing = 1;
  d->ended = 0;
  xmp_set_player(d->ctx, XMP_PLAYER_INTERP, XMP_INTERP_SPLINE);
  struct xmp_module_info mi;
  xmp_get_module_info(d->ctx, &mi);
  d->channels = mi.mod->chn;
  return 0;
}

/* Back to the very start with fresh player state (no ringing channels, effects or tempo changes left over), as if
 * just loaded. Used after the loudness meter rendered part of the song ahead. Returns 0 or a negative libxmp error. */
EXPORT(dj_restart) int dj_restart(Deck *d) {
  if (!d->loaded) return -1;
  if (d->playing) xmp_end_player(d->ctx);
  int r = xmp_start_player(d->ctx, d->rate, 0);
  d->playing = r == 0;
  d->ended = 0;
  if (r == 0) xmp_set_player(d->ctx, XMP_PLAYER_INTERP, XMP_INTERP_SPLINE);
  return r;
}

/* Renders n frames into left/right. Returns 1 while playing, 0 once the song looped back (end reached). */
EXPORT(dj_render) int dj_render(Deck *d, int n) {
  if (!d->playing) {
    memset(d->left, 0, n * sizeof(float));
    memset(d->right, 0, n * sizeof(float));
    return 0;
  }
  if (n > MAX_FRAMES) n = MAX_FRAMES;
  xmp_play_buffer(d->ctx, d->pcm, n * 4, 0);
  for (int i = 0; i < n; i++) {
    d->left[i] = d->pcm[i * 2] / 32768.0f;
    d->right[i] = d->pcm[i * 2 + 1] / 32768.0f;
  }
  return 1;
}

EXPORT(dj_left) float *dj_left(Deck *d) { return d->left; }
EXPORT(dj_right) float *dj_right(Deck *d) { return d->right; }

/* Fills and returns a flat int array:
   [pos, pattern, row, num_rows, speed, bpm, time_ms, total_ms, loop_count, channels, mod_len, restart, frame]
   then per channel [volume, key, instrument, period_hi, event_note, event_ins]
   (event_note: note written in the current row, 1..120, 0 = none, >120 = key off/cut/fade). */
EXPORT(dj_info) int *dj_info(Deck *d) {
  struct xmp_frame_info fi;
  xmp_get_frame_info(d->ctx, &fi);
  struct xmp_module_info mi;
  xmp_get_module_info(d->ctx, &mi);
  int *o = d->info;
  o[0] = fi.pos; o[1] = fi.pattern; o[2] = fi.row; o[3] = fi.num_rows;
  o[4] = fi.speed; o[5] = fi.bpm; o[6] = fi.time; o[7] = fi.total_time;
  o[8] = fi.loop_count; o[9] = d->channels; o[10] = mi.mod->len; o[11] = mi.mod->rst; o[12] = fi.frame;
  for (int c = 0; c < d->channels && c < XMP_MAX_CHANNELS; c++) {
    struct xmp_channel_info *ci = &fi.channel_info[c];
    int *p = o + INFO_HEAD + c * INFO_PER_CH;
    p[0] = ci->volume; p[1] = ci->note; p[2] = ci->instrument; p[3] = (int)(ci->period >> 12);
    p[4] = ci->event.note; p[5] = ci->event.ins;
  }
  return o;
}

/* val: 0 unmute, 1 mute, -1 query */
EXPORT(dj_mute) int dj_mute(Deck *d, int ch, int val) { return xmp_channel_mute(d->ctx, ch, val); }
EXPORT(dj_set_position) int dj_set_position(Deck *d, int pos) { return xmp_set_position(d->ctx, pos); }
EXPORT(dj_set_row) int dj_set_row(Deck *d, int row) { return xmp_set_row(d->ctx, row); }
EXPORT(dj_seek_ms) int dj_seek_ms(Deck *d, int ms) { return xmp_seek_time(d->ctx, ms); }
/* Multiplies tick duration: values > 1 slow down, < 1 speed up. */
EXPORT(dj_set_tempo_rel) int dj_set_tempo_rel(Deck *d, double f) { return xmp_set_tempo_factor_relative(d->ctx, f); }

EXPORT(dj_name) const char *dj_name(Deck *d) { struct xmp_module_info mi; xmp_get_module_info(d->ctx, &mi); return mi.mod->name; }
EXPORT(dj_type) const char *dj_type(Deck *d) { struct xmp_module_info mi; xmp_get_module_info(d->ctx, &mi); return mi.mod->type; }
EXPORT(dj_num_ins) int dj_num_ins(Deck *d) { struct xmp_module_info mi; xmp_get_module_info(d->ctx, &mi); return mi.mod->ins; }
EXPORT(dj_ins_name) const char *dj_ins_name(Deck *d, int i) { struct xmp_module_info mi; xmp_get_module_info(d->ctx, &mi); return mi.mod->xxi[i].name; }
/* Order list entry -> pattern index */
/* Pattern at order position i (S3M/IT marker values 254 "skip" and 255 "end" are returned as they are); -1 when out of range. */
EXPORT(dj_order) int dj_order(Deck *d, int i) {
  struct xmp_module_info mi; xmp_get_module_info(d->ctx, &mi);
  if (i < 0 || i >= mi.mod->len) return -1;
  return mi.mod->xxo[i];
}
/* Rows of a pattern; 0 for marker values or anything out of range (an S3M order list holds 254/255 markers). */
EXPORT(dj_pattern_rows) int dj_pattern_rows(Deck *d, int pat) {
  struct xmp_module_info mi; xmp_get_module_info(d->ctx, &mi);
  if (pat < 0 || pat >= mi.mod->pat || !mi.mod->xxp[pat]) return 0;
  return mi.mod->xxp[pat]->rows;
}

/* ---- Pattern data for the Auto DJ analysis (read once per load, see src/dj/analysis.ts) ---- */

/* Events of one channel of a pattern, read straight from wasm memory by src/audio/xmp-engine.ts: a struct xmp_event
 * array (8 bytes per row: note, ins, vol, fxt, fxp, f2t, f2p, flags) of dj_track_rows() rows. 0 when out of range. */
static struct xmp_track *track_of(Deck *d, int pat, int ch) {
  struct xmp_module_info mi; xmp_get_module_info(d->ctx, &mi);
  struct xmp_module *m = mi.mod;
  if (pat < 0 || pat >= m->pat || ch < 0 || ch >= m->chn || !m->xxp[pat]) return 0;
  return m->xxt[m->xxp[pat]->index[ch]];
}
EXPORT(dj_track_events) struct xmp_event *dj_track_events(Deck *d, int pat, int ch) {
  struct xmp_track *t = track_of(d, pat, ch);
  return t ? t->event : 0;
}
EXPORT(dj_track_rows) int dj_track_rows(Deck *d, int pat, int ch) {
  struct xmp_track *t = track_of(d, pat, ch);
  return t ? t->rows : 0;
}

/* Sounding pitch in semitones (0 = C-0) of note (1-based, as in pattern events) played by instrument ins (1-based):
 * the note plus the key map and sample transpose, finetune rounded. -1 for no note, no instrument or an empty key slot. */
EXPORT(dj_note_pitch) int dj_note_pitch(Deck *d, int ins, int note) {
  struct xmp_module_info mi; xmp_get_module_info(d->ctx, &mi);
  struct xmp_module *m = mi.mod;
  if (note < 1 || note > XMP_MAX_KEYS || ins < 1 || ins > m->ins) return -1;
  struct xmp_instrument *xi = &m->xxi[ins - 1];
  int key = note - 1;
  int sub = xi->map[key].ins;
  if (sub == 0xff || sub >= xi->nsm || !xi->sub) return -1;
  struct xmp_subinstrument *s = &xi->sub[sub];
  if (s->sid < 0 || s->sid >= m->smp || m->xxs[s->sid].len <= 2) return -1;
  int fin = s->fin >= 0 ? (s->fin + 64) / 128 : -((-s->fin + 64) / 128);
  return key + xi->map[key].xpo + s->xpo + fin;
}

/* Initial speed | initial bpm << 16, and the entry point of the first sequence. */
EXPORT(dj_initial_tempo) int dj_initial_tempo(Deck *d) {
  struct xmp_module_info mi; xmp_get_module_info(d->ctx, &mi);
  return mi.mod->spd | (mi.mod->bpm << 16);
}
EXPORT(dj_entry_point) int dj_entry_point(Deck *d) {
  struct xmp_module_info mi; xmp_get_module_info(d->ctx, &mi);
  return mi.num_sequences > 0 ? mi.seq_data[0].entry_point : 0;
}
EXPORT(dj_num_patterns) int dj_num_patterns(Deck *d) {
  struct xmp_module_info mi; xmp_get_module_info(d->ctx, &mi);
  return mi.mod->pat;
}

/* No filesystem in the AudioWorklet: ProWizard conversions that need a temp file simply fail. */
#include <stdio.h>
FILE *make_temp_file(char **name) { (void)name; return NULL; }
void unlink_temp_file(char *name) { (void)name; }
