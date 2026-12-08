// SPDX-License-Identifier: GPL-2.0-or-later
// Standalone libsidplayfp/SIDLite reactor adapter. No Commodore ROMs are included.
#include <algorithm>
#include <array>
#include <cmath>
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
    unsigned int song = 1;
    unsigned int muted = 0;
    // Output frames rendered since the song started: where a seek counts from.
    std::int64_t played = 0;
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
    // The header says where the program starts: a value past the file made the library read out of bounds.
    const int data_offset = data[6] << 8 | data[7];
    if (data_offset < 0x76 || data_offset >= size) return nullptr;

    auto track = std::make_unique<SidTrack>();
    auto config = track->player.config();
    config.frequency = std::min(rate, max_native_rate);
    config.powerOnDelay = SidConfig::MAX_POWER_ON_DELAY;
    config.sidEmulation = &track->builder;
    if (!track->player.config(config)) return nullptr;

    track->tune = std::make_unique<SidTune>(data, static_cast<std::uint_least32_t>(size));
    if (!track->tune->getStatus()) return nullptr;
    track->song = track->tune->selectSong(0);
    if (!track->player.load(track->tune.get())) return nullptr;
    track->player.initMixer(true);
    track->rate = rate;
    return track.release();
}

int voice_count(const SidTrack *track) {
    const auto *info = track ? track->tune->getInfo() : nullptr;
    const int chips = info ? std::clamp(info->sidChips(), 1, 3) : 1;
    return chips * 3;
}

void apply_mutes(SidTrack *track) {
    for (int voice = 0; voice < voice_count(track); ++voice) {
        // libsidplayfp 3.1.1 mutes when the flag is true (its header comment says the opposite).
        track->player.mute(voice / 3, voice % 3, (track->muted & (1u << voice)) != 0);
    }
}

int render_frames(SidTrack *track, int frames, short *out);

int dj_render(SidTrack *track, int frames, short *out) {
    if (!track || !out || frames < 0 || frames > max_frames) return -1;
    const int written = render_frames(track, frames, out);
    if (written > 0) track->played += written;
    return written;
}

int render_frames(SidTrack *track, int frames, short *out) {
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

void start_over(SidTrack *track) {
    track->offset = track->available = 0;
    track->phase = 0;
    track->primed = false;
    track->played = 0;
    apply_mutes(track);
}

// A SID tune is a program: the only way to a position is to run it up to there. Forward seeks continue from where
// the song is, backward seeks start over. The app runs seeks in a Web Worker, never on the audio thread.
int dj_seek(SidTrack *track, int milliseconds) {
    if (!track || milliseconds < 0) return 0;
    const auto target = static_cast<std::int64_t>(milliseconds) * track->rate / 1000;
    if (target < track->played || milliseconds == 0) {
        if (!track->player.reset()) return 0;
        start_over(track);
    }
    static short scratch[1024 * channels];
    while (track->played < target) {
        const int frames = static_cast<int>(std::min<std::int64_t>(1024, target - track->played));
        if (dj_render(track, frames, scratch) != frames) return 0;
    }
    return 1;
}

// Subtunes: a PSID holds several songs (often a whole game), numbered from 0 here.
int dj_tracks(const SidTrack *track) {
    const auto *info = track ? track->tune->getInfo() : nullptr;
    return info ? static_cast<int>(info->songs()) : 0;
}

int dj_track(const SidTrack *track) { return track ? static_cast<int>(track->song) - 1 : 0; }

int dj_set_track(SidTrack *track, int index) {
    if (!track || index < 0 || index >= dj_tracks(track)) return 0;
    track->song = track->tune->selectSong(static_cast<unsigned int>(index) + 1);
    if (!track->player.load(track->tune.get())) return 0;
    start_over(track);
    return 1;
}

// Three voices per SID chip (2SID and 3SID tunes have six or nine).
int dj_voices(const SidTrack *track) { return track ? voice_count(track) : 0; }

void dj_mute(SidTrack *track, int voice, int muted) {
    if (!track || voice < 0 || voice >= voice_count(track)) return;
    if (muted) track->muted |= 1u << voice;
    else track->muted &= ~(1u << voice);
    // Takes effect at the voice's next control register write (the gate bit is masked), which tunes do on every note.
    track->player.mute(static_cast<unsigned int>(voice / 3), static_cast<unsigned int>(voice % 3), muted != 0);
}

const char *dj_voice_name(const SidTrack *track, int voice) {
    static const char *names[] = {"SID 1", "SID 2", "SID 3", "SID 4", "SID 5", "SID 6", "SID 7", "SID 8", "SID 9"};
    return track && voice >= 0 && voice < voice_count(track) ? names[voice] : "";
}

// [level 0..255, MIDI note or 0] per voice, from the last values written to the SID registers: a gated voice with a
// waveform sounds at its sustain level (scaled by the master volume); its frequency gives the note.
int dj_meters(SidTrack *track, std::int32_t *out, int max) {
    if (!track || !out) return 0;
    const int count = std::min(max, voice_count(track));
    const auto *info = track->tune->getInfo();
    const double clock = info && info->clockSpeed() == SidTuneInfo::CLOCK_NTSC ? 1022727.0 : 985248.0;
    std::uint8_t regs[32];
    for (int voice = 0; voice < count; ++voice) {
        if (voice % 3 == 0 && !track->player.getSidStatus(static_cast<unsigned int>(voice / 3), regs)) std::memset(regs, 0, sizeof regs);
        const std::uint8_t *v = regs + (voice % 3) * 7;
        const bool gate = (v[4] & 0x01) && (v[4] & 0xf0);
        const int volume = regs[0x18] & 0x0f;
        const int level = gate && !(track->muted & (1u << voice)) ? (v[6] >> 4) * 17 * std::max(volume, 1) / 15 : 0;
        const double hz = (v[0] | (v[1] << 8)) * clock / 16777216.0;
        int note = 0;
        if (level > 0 && hz > 8.0 && hz < 20000.0) {
            note = static_cast<int>(std::lround(69.0 + 12.0 * std::log2(hz / 440.0)));
            if (note < 1 || note > 127) note = 0;
        }
        out[voice * 2] = level;
        out[voice * 2 + 1] = note;
    }
    return count;
}

int dj_seekable(const SidTrack *) { return 1; }

const char *dj_title(const SidTrack *track) {
    if (!track) return "";
    const auto *info = track->tune->getInfo();
    return info && info->numberOfInfoStrings() ? info->infoString(0) : "";
}
}
