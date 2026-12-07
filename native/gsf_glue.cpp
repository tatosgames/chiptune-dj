/* Game Boy Advance GSF/MiniGSF decoder using ViOGSF and PSFLib. GPL-2.0-or-later. */
#include <algorithm>
#include <array>
#include <cstdint>
#include <cstdlib>
#include <cstring>
#include <new>
#include <strings.h>
#include <vector>

#include "psflib.h"
#include "vbam/gba/GBA.h"

namespace {
constexpr size_t max_rom_size = 32 * 1024 * 1024;
constexpr int max_duration_ms = 60 * 60 * 1000;

struct File {
    const char *name = nullptr;
    const uint8_t *bytes = nullptr;
    size_t size = 0;
};

struct Reader {
    const File *file;
    size_t offset;
};

uint32_t little_u32(const uint8_t *p) {
    return uint32_t(p[0]) | uint32_t(p[1]) << 8 | uint32_t(p[2]) << 16 | uint32_t(p[3]) << 24;
}

std::array<File, 128> staged;
size_t staged_count = 0;

struct Sources {
    File main;
    size_t count;
};

void *file_open(void *context, const char *name) {
    auto &sources = *static_cast<Sources *>(context);
    const File *file = nullptr;
    if (!std::strcmp(sources.main.name, name)) {
        file = &sources.main;
    } else {
        for (size_t i = 0; i < sources.count; i++) {
            if (!std::strcmp(staged[i].name, name)) {
                file = &staged[i];
                break;
            }
        }
    }
    if (!file || file->size < 16 || file->size > max_rom_size + 1024 * 1024 ||
        std::memcmp(file->bytes, "PSF\x22", 4)) return nullptr;
    const auto reserved = little_u32(file->bytes + 4);
    const auto compressed = little_u32(file->bytes + 8);
    if (reserved > file->size - 16 || compressed > file->size - 16 - reserved) return nullptr;
    return new (std::nothrow) Reader{file, 0};
}

size_t file_read(void *out, size_t size, size_t count, void *handle) {
    auto &reader = *static_cast<Reader *>(handle);
    if (!size) return 0;
    count = std::min(count, (reader.file->size - reader.offset) / size);
    std::memcpy(out, reader.file->bytes + reader.offset, size * count);
    reader.offset += size * count;
    return count;
}

int file_seek(void *handle, int64_t offset, int mode) {
    auto &reader = *static_cast<Reader *>(handle);
    int64_t base = 0;
    if (mode == SEEK_CUR) base = int64_t(reader.offset);
    else if (mode == SEEK_END) base = int64_t(reader.file->size);
    else if (mode != SEEK_SET) return -1;
    if (offset < -base || offset > int64_t(reader.file->size) - base) return -1;
    reader.offset = size_t(base + offset);
    return 0;
}

int file_close(void *handle) {
    delete static_cast<Reader *>(handle);
    return 0;
}

long file_tell(void *handle) { return long(static_cast<Reader *>(handle)->offset); }

int time_ms(const char *text, int fallback) {
    char *end = nullptr;
    unsigned long seconds = 0;
    for (unsigned parts = 0; parts < 3; parts++) {
        if (*text < '0' || *text > '9') return fallback;
        const auto part = std::strtoul(text, &end, 10);
        if (part > max_duration_ms / 1000) return fallback;
        seconds = seconds * 60 + part;
        if (seconds > max_duration_ms / 1000) return fallback;
        if (*end != ':') break;
        text = end + 1;
    }
    auto result = int(seconds * 1000);
    if (*end == '.' || *end == ',') {
        end++;
        if (*end < '0' || *end > '9') return fallback;
        int scale = 100;
        while (*end >= '0' && *end <= '9') {
            result += (*end++ - '0') * scale;
            scale /= 10;
        }
    }
    return *end || result > max_duration_ms ? fallback : result;
}

struct PcmBuffer final : GBASoundOut {
    std::array<int16_t, 8192> samples{};
    size_t start = 0;
    size_t count = 0;

    void write(const void *pcm, unsigned long bytes) override {
        const auto *input = static_cast<const int16_t *>(pcm);
        const size_t available = std::min(bytes / sizeof(*input), samples.size() - count) & ~size_t(1);
        size_t tail = (start + count) % samples.size();
        const size_t first = std::min(available, samples.size() - tail);
        std::copy_n(input, first, samples.data() + tail);
        std::copy_n(input + first, available - first, samples.data());
        count += available;
    }

    int frames() const { return int(count / 2); }

    int16_t next() {
        const auto value = samples[start];
        start = (start + 1) % samples.size();
        count--;
        return value;
    }
};

struct GsfDeck {
    GBASystem *core = nullptr;
    PcmBuffer pcm;
    std::vector<uint8_t> rom;
    bool multiboot = false;
    bool entry_known = false;
    int rate = 0;
    int length = 170000;
    int fade = 10000;
    int64_t frame = 0;

    ~GsfDeck() { dispose(); }

    void dispose() {
        if (!core) return;
        // ViOGSF soundShutdown only deletes a null APU, so release the live APU here.
        delete core->gb_apu;
        core->gb_apu = nullptr;
        soundShutdown(core);
        CPUCleanUp(core);
        delete core;
        core = nullptr;
    }

    bool reset() {
        dispose();
        pcm.start = 0;
        pcm.count = 0;
        frame = 0;
        core = new (std::nothrow) GBASystem;
        if (!core) return false;
        core->cpuIsMultiBoot = multiboot;
        if (!CPULoadRom(core, rom.data(), u32(rom.size())) || !soundInit(core, &pcm)) return false;
        soundSetSampleRate(core, rate);
        CPUInit(core);
        CPUReset(core);
        soundSetEnable(core, 0x30f);
        return true;
    }

    int render(int requested, int16_t *out) {
        if (!core || requested < 0) return -1;
        const int64_t fade_begin = int64_t(length) * rate / 1000;
        const int64_t end = int64_t(length + fade) * rate / 1000;
        const auto frames = int(std::min<int64_t>(requested, end - frame));
        int done = 0;
        while (done < frames) {
            for (int attempts = 0; !pcm.frames() && attempts < 16; attempts++) CPULoop(core, 100000);
            if (!pcm.frames()) return -1;
            const auto segment = std::min(pcm.frames(), frames - done);
            for (int i = 0; i < segment; i++, frame++, done++) {
                const int16_t left = pcm.next();
                const int16_t right = pcm.next();
                if (!out) continue;
                const double level = frame < fade_begin ? 1 : double(end - frame) / double(end - fade_begin);
                out[2 * done] = int16_t(left * level);
                out[2 * done + 1] = int16_t(right * level);
            }
        }
        return frames;
    }
};

int tags(void *context, const char *key, const char *value) {
    auto &deck = *static_cast<GsfDeck *>(context);
    if (!strcasecmp(key, "length")) deck.length = time_ms(value, deck.length);
    if (!strcasecmp(key, "fade")) deck.fade = time_ms(value, deck.fade);
    return 0;
}

int add_rom(void *context, const uint8_t *bytes, size_t size, const uint8_t *, size_t) {
    auto &deck = *static_cast<GsfDeck *>(context);
    if (!size) return 0;
    if (size < 12) return -1;
    if (!deck.entry_known) {
        deck.multiboot = (little_u32(bytes) >> 24) == 2;
        deck.entry_known = true;
    }
    const uint32_t offset = little_u32(bytes + 4) & 0x1ffffff;
    const uint32_t length = little_u32(bytes + 8);
    const size_t limit = deck.multiboot ? 0x40000 : max_rom_size;
    if (offset > limit || length > limit - offset || length > size - 12) return -1;
    if (!length) return 0;
    if (deck.rom.size() < offset + length) deck.rom.resize(offset + length);
    std::copy_n(bytes + 12, length, deck.rom.data() + offset);
    return 0;
}
}

extern "C" {
int dj_file(const char *name, const uint8_t *data, int size) {
    if (!name || !*name || !data || size <= 0 || staged_count >= staged.size()) return 0;
    staged[staged_count++] = File{name, data, size_t(size)};
    return 1;
}

void dj_clear_files() { staged_count = 0; }

GsfDeck *dj_open(int rate, const uint8_t *data, int size) {
    Sources sources{{"track.gsf", data, size > 0 ? size_t(size) : 0}, staged_count};
    dj_clear_files();
    if (!data || size < 16 || rate < 8000 || rate > 192000) return nullptr;
    const psf_file_callbacks files{"/\\", &sources, file_open, file_read, file_seek, file_close, file_tell};
    auto *deck = new (std::nothrow) GsfDeck;
    if (!deck) return nullptr;
    deck->rate = rate;
    if (psf_load(sources.main.name, &files, 0x22, add_rom, deck, tags, deck, 0, nullptr, nullptr) < 0 ||
        deck->rom.empty() || !deck->reset()) {
        delete deck;
        return nullptr;
    }
    if (deck->length <= 0) deck->length = 170000;
    return deck;
}

int dj_duration(const GsfDeck *deck) { return deck ? deck->length + deck->fade : 0; }

int dj_render(GsfDeck *deck, int frames, int16_t *out) { return deck && out ? deck->render(frames, out) : -1; }

int dj_seek(GsfDeck *deck, int ms) {
    if (!deck || ms < 0 || ms > dj_duration(deck)) return 0;
    const int64_t target = int64_t(ms) * deck->rate / 1000;
    if (target < deck->frame && !deck->reset()) return 0;
    while (deck->frame < target) {
        const auto frames = int(std::min<int64_t>(target - deck->frame, 192000));
        if (deck->render(frames, nullptr) != frames) return 0;
    }
    return 1;
}

void dj_close(GsfDeck *deck) { delete deck; }
}
