/* Nintendo 64 USF/miniUSF decoder built from LazyUSF2 and PSFLib. GPL-2.0-or-later. */
#include <limits.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>

#include "psflib.h"
#include "usf/usf.h"

typedef struct {
    const char *name;
    const uint8_t *bytes;
    size_t size;
} source_file;

typedef struct {
    const source_file *file;
    size_t offset;
} source_reader;

typedef struct {
    source_file main;
    const source_file *files;
    size_t count;
} source_set;

typedef struct {
    void *state;
    int rate;
    int length;
    int fade;
    int compare;
    int fifo_full;
    int64_t frame;
} usf_deck;

/* The caller owns staging memory through the next synchronous dj_open call. */
static source_file staged[128];
static size_t staged_count;

static uint32_t little_u32(const uint8_t *bytes) {
    return (uint32_t)bytes[0] | (uint32_t)bytes[1] << 8 |
        (uint32_t)bytes[2] << 16 | (uint32_t)bytes[3] << 24;
}

int dj_file(const char *name, const uint8_t *bytes, int size) {
    if (!name || !*name || !bytes || size <= 0 ||
        staged_count >= sizeof(staged) / sizeof(*staged)) return 0;
    staged[staged_count++] = (source_file){ name, bytes, (size_t)size };
    return 1;
}

void dj_clear_files(void) {
    staged_count = 0;
}

static void *source_open(void *context, const char *name) {
    const source_set *src = context;
    const source_file *file = NULL;
    if (!strcmp(src->main.name, name)) {
        file = &src->main;
    } else {
        for (size_t i = 0; i < src->count; i++) {
            if (!strcmp(src->files[i].name, name)) {
                file = &src->files[i];
                break;
            }
        }
    }
    if (!file || file->size < 16 || memcmp(file->bytes, "PSF\x21", 4) ||
        little_u32(file->bytes + 4) > file->size - 16 || little_u32(file->bytes + 8)) return NULL;
    source_reader *reader = malloc(sizeof(*reader));
    if (reader) *reader = (source_reader){ file, 0 };
    return reader;
}

static size_t source_read(void *dest, size_t size, size_t count, void *context) {
    source_reader *reader = context;
    if (!size) return 0;
    size_t available = (reader->file->size - reader->offset) / size;
    if (count > available) count = available;
    memcpy(dest, reader->file->bytes + reader->offset, size * count);
    reader->offset += size * count;
    return count;
}

static int source_seek(void *context, int64_t offset, int mode) {
    source_reader *reader = context;
    int64_t base = 0;
    if (mode == SEEK_CUR) base = (int64_t)reader->offset;
    else if (mode == SEEK_END) base = (int64_t)reader->file->size;
    else if (mode != SEEK_SET) return -1;
    if (offset < -base || offset > (int64_t)reader->file->size - base) return -1;
    reader->offset = (size_t)(base + offset);
    return 0;
}

static int source_close(void *context) {
    free(context);
    return 0;
}

static long source_tell(void *context) {
    return (long)((source_reader *)context)->offset;
}

/* PSF lengths use seconds, mm:ss or hh:mm:ss with an optional fraction. */
static int time_ms(const char *value, int fallback) {
    char *end;
    int64_t seconds = 0;
    for (int fields = 0; fields < 3; fields++) {
        if (*value < '0' || *value > '9') return fallback;
        const unsigned long part = strtoul(value, &end, 10);
        if (part > INT_MAX / 1000) return fallback;
        seconds = seconds * 60 + part;
        if (seconds > INT_MAX / 1000) return fallback;
        if (*end != ':') break;
        value = end + 1;
    }
    int64_t ms = seconds * 1000;
    if (*end == '.' || *end == ',') {
        end++;
        if (*end < '0' || *end > '9') return fallback;
        int scale = 100;
        while (*end >= '0' && *end <= '9') {
            ms += (*end++ - '0') * scale;
            scale /= 10;
        }
    }
    return *end || ms > INT_MAX ? fallback : (int)ms;
}

static int track_info(void *context, const char *name, const char *value) {
    usf_deck *deck = context;
    if (!strcasecmp(name, "length")) deck->length = time_ms(value, deck->length);
    else if (!strcasecmp(name, "fade")) deck->fade = time_ms(value, deck->fade);
    return 0;
}

static int emulator_info(void *context, const char *name, const char *value) {
    usf_deck *deck = context;
    if (!strcasecmp(name, "_enablecompare") && *value) deck->compare = 1;
    else if (!strcasecmp(name, "_enablefifofull") && *value) deck->fifo_full = 1;
    return 0;
}

static int upload_section(void *context, const uint8_t *exe, size_t exe_size,
                          const uint8_t *reserved, size_t reserved_size) {
    (void)exe;
    usf_deck *deck = context;
    if (exe_size) return -1;
    if (!reserved_size) return 0;
    /* LazyUSF expects ROM and save-state patches; check bounds before uploading. */
    const uint32_t limits[] = { 64 * 1024 * 1024, 0x80275c };
    const uint8_t *patch = reserved;
    size_t left = reserved_size;
    for (size_t section = 0; section < sizeof(limits) / sizeof(*limits); section++) {
        if (left < 4) return -1;
        const uint32_t marker = little_u32(patch);
        patch += 4;
        left -= 4;
        if (marker != 0x34365253) continue;
        for (;;) {
            if (left < 4) return -1;
            const uint32_t length = little_u32(patch);
            patch += 4;
            left -= 4;
            if (!length) break;
            if (left < 4 || length > left - 4 || length > limits[section] ||
                little_u32(patch) > limits[section] - length) return -1;
            patch += 4 + length;
            left -= 4 + length;
        }
    }
    return usf_upload_section(deck->state, reserved, reserved_size);
}

void dj_close(usf_deck *deck) {
    if (!deck) return;
    if (deck->state) {
        usf_shutdown(deck->state);
        free(deck->state);
    }
    free(deck);
}

usf_deck *dj_open(int rate, const uint8_t *data, int size) {
    const source_set src = { { "track.usf", data, size > 0 ? (size_t)size : 0 }, staged, staged_count };
    dj_clear_files();
    if (!data || size < 16 || rate < 8000 || rate > 192000) return NULL;
    const psf_file_callbacks files = { "/\\", (void *)&src, source_open, source_read, source_seek, source_close, source_tell };
    usf_deck *deck = calloc(1, sizeof(*deck));
    if (!deck) return NULL;
    deck->rate = rate;
    deck->length = 170000;
    deck->fade = 1000;
    if (psf_load(src.main.name, &files, 0x21, NULL, NULL, track_info, deck, 0, NULL, NULL) < 0) goto fail;
    if (deck->length <= 0) deck->length = 170000;
    if (deck->fade > INT_MAX - deck->length) deck->fade = 0;
    deck->state = malloc(usf_get_state_size());
    if (!deck->state) goto fail;
    usf_clear(deck->state);
    usf_set_hle_audio(deck->state, 1);
    if (psf_load(src.main.name, &files, 0x21, upload_section, deck, emulator_info, deck, 1, NULL, NULL) < 0) goto fail;
    usf_set_compare(deck->state, deck->compare);
    usf_set_fifo_full(deck->state, deck->fifo_full);
    return deck;

fail:
    dj_close(deck);
    return NULL;
}

int dj_duration(const usf_deck *deck) {
    return deck ? deck->length + deck->fade : 0;
}

int dj_render(usf_deck *deck, int frames, int16_t *out) {
    if (!deck || frames < 0 || !out) return -1;
    const int64_t end = (int64_t)dj_duration(deck) * deck->rate / 1000;
    const int64_t fade_start = (int64_t)deck->length * deck->rate / 1000;
    if (frames > end - deck->frame) frames = (int)(end - deck->frame);
    if (frames <= 0) return 0;
    if (usf_render_resampled(deck->state, out, (size_t)frames, deck->rate)) return -1;
    if (deck->frame + frames > fade_start && end > fade_start) {
        int i = deck->frame < fade_start ? (int)(fade_start - deck->frame) : 0;
        for (; i < frames; i++) {
            const double level = (double)(end - deck->frame - i) / (double)(end - fade_start);
            out[2 * i] = (int16_t)(out[2 * i] * level);
            out[2 * i + 1] = (int16_t)(out[2 * i + 1] * level);
        }
    }
    deck->frame += frames;
    return frames;
}

int dj_seek(usf_deck *deck, int ms) {
    if (!deck || ms < 0 || ms > dj_duration(deck)) return 0;
    const int64_t target = (int64_t)ms * deck->rate / 1000;
    if (target < deck->frame) {
        usf_restart(deck->state);
        deck->frame = 0;
    }
    int16_t scratch[2048];
    while (deck->frame < target) {
        const int64_t left = target - deck->frame;
        const int count = left < 1024 ? (int)left : 1024;
        if (dj_render(deck, count, scratch) != count) return 0;
    }
    return 1;
}
