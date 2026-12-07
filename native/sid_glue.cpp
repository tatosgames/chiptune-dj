// SPDX-License-Identifier: GPL-2.0-or-later
// Standalone libsidplayfp/SIDLite reactor adapter. No Commodore ROMs are included.
#include <algorithm>
#include <array>
#include <cstdint>
#include <cstring>
#include <memory>
#include <vector>

#include "builders/sidlite-builder/sidlite.h"
#include "sidplayfp/SidConfig.h"
#include "sidplayfp/SidTune.h"
#include "sidplayfp/SidTuneInfo.h"
#include "sidplayfp/sidplayfp.h"

namespace {
constexpr int channels = 2;
constexpr int max_frames = 4096;
constexpr int max_native_rate = 48000;

struct SidTrack {
    SIDLiteBuilder builder{"SIDLite"};
    std::unique_ptr<SidTune> tune;
    sidplayfp player;
    std::vector<short> samples;
    std::size_t offset = 0;
    std::size_t available = 0;
    int rate = 0;
    int phase = 0;
    bool primed = false;
    std::array<short, channels> current{};
    std::array<short, channels> next{};
};

int pull(SidTrack *track, int frames, short *out) {
    int written = 0;
    for (int attempt = 0; written < frames && attempt < 32; ++attempt) {
        if (track->offset == track->available) {
            const auto cycles = std::clamp((frames - written) * 32, 512, 12000);
            const int produced = track->player.play(static_cast<unsigned int>(cycles));
            if (produced < 0) return -1;
            if (!produced) continue;

            track->samples.resize(static_cast<std::size_t>(produced) * channels);
            track->available = track->player.mix(track->samples.data(), produced);
            track->offset = 0;
        }

        const auto count = std::min(static_cast<std::size_t>(frames - written) * channels,
                                    track->available - track->offset);
        std::copy_n(track->samples.data() + track->offset, count, out + written * channels);
        track->offset += count;
        written += count / channels;
    }

    return written == frames ? written : -1;
}
}

extern "C" {
SidTrack *dj_open(int rate, const std::uint8_t *data, int size) {
    // RSID needs the original machine ROMs. PSID contains its own playback routine.
    if (!data || size < 0x76 || size > (1 << 20) || std::memcmp(data, "PSID", 4) != 0 ||
        rate < 8000 || rate > 192000) return nullptr;

    auto track = std::make_unique<SidTrack>();
    auto config = track->player.config();
    config.frequency = std::min(rate, max_native_rate);
    config.powerOnDelay = SidConfig::MAX_POWER_ON_DELAY;
    config.sidEmulation = &track->builder;
    if (!track->player.config(config)) return nullptr;

    track->tune = std::make_unique<SidTune>(data, static_cast<std::uint_least32_t>(size));
    if (!track->tune->getStatus()) return nullptr;
    track->tune->selectSong(0);
    if (!track->player.load(track->tune.get())) return nullptr;
    track->player.initMixer(true);
    track->rate = rate;
    return track.release();
}

int dj_render(SidTrack *track, int frames, short *out) {
    if (!track || !out || frames < 0 || frames > max_frames) return -1;
    if (!frames || track->rate <= max_native_rate) return pull(track, frames, out);

    // SIDLite can produce at most 48 kHz. Keep continuous sample phase at higher output rates.
    if (!track->primed) {
        if (pull(track, 1, track->current.data()) < 0 || pull(track, 1, track->next.data()) < 0) return -1;
        track->primed = true;
    }
    for (int i = 0; i < frames; ++i) {
        for (int channel = 0; channel < channels; ++channel) {
            const int current = track->current[channel];
            const auto delta = static_cast<std::int64_t>(track->next[channel] - current);
            out[i * channels + channel] = current + delta * track->phase / track->rate;
        }
        track->phase += max_native_rate;
        if (track->phase >= track->rate) {
            track->phase -= track->rate;
            track->current = track->next;
            if (pull(track, 1, track->next.data()) < 0) return -1;
        }
    }
    return frames;
}

int dj_duration(const SidTrack *) { return 0; } // PSID has no duration field.

void dj_close(SidTrack *track) { delete track; }

int dj_seek(SidTrack *track, int milliseconds) {
    if (!track || milliseconds != 0 || !track->player.reset()) return 0;
    track->offset = track->available = 0;
    track->phase = 0;
    track->primed = false;
    return 1;
}

int dj_seekable(const SidTrack *) { return 0; }

const char *dj_title(const SidTrack *track) {
    if (!track) return "";
    const auto *info = track->tune->getInfo();
    return info && info->numberOfInfoStrings() ? info->infoString(0) : "";
}
}
