/* Bounded VGM player for YM2151, MultiPCM and OKIM6295. */
#include <algorithm>
#include <cstdio>
#include <cmath>
#include <array>
#include <cstddef>
#include <cstdint>
#include <cstdlib>
#include <cstring>
#include <new>
#include <optional>

#include "emu/cores/multipcm.h"
#include "emu/cores/okim6295.h"
#include "emu/logging.h"
#include "ymfm_opm.h"

/* Chip logging has no sink in an AudioWorklet. */
void emu_logf(DEV_LOGGER *, UINT8, const char *, ...) {}

namespace {
constexpr uint32_t vgm_rate = 44100;
constexpr uint32_t chip_clock_mask = 0x3fffffff;
constexpr uint32_t dual_chip = 0x40000000;
constexpr uint32_t oki_pin7 = 0x80000000;
constexpr size_t max_file_size = 32 * 1024 * 1024;
constexpr size_t max_rom_size = 16 * 1024 * 1024;
// Sample ROMs of all chips together: the largest boards carry 8 MiB (MultiPCM) plus about 1 MiB (OKIM6295).
constexpr size_t max_total_rom = 24 * 1024 * 1024;

uint32_t little_u32(const uint8_t *p) {
    return uint32_t(p[0]) | uint32_t(p[1]) << 8 | uint32_t(p[2]) << 16 | uint32_t(p[3]) << 24;
}

uint32_t little_u16(const uint8_t *p) {
    return uint32_t(p[0]) | uint32_t(p[1]) << 8;
}

struct Stereo {
    int32_t left = 0;
    int32_t right = 0;
};

struct Resampler {
    unsigned phase = 0;
    Stereo prev{};
    Stereo curr{};

    template <class Generate>
    Stereo sample(unsigned rate, unsigned out_rate, Generate generate) {
        if (!rate) return {};
        phase += rate;
        while (phase >= out_rate) {
            phase -= out_rate;
            prev = curr;
            curr = generate();
        }
        const double mix = double(phase) / out_rate;
        return {
            int32_t(prev.left + (curr.left - double(prev.left)) * mix),
            int32_t(prev.right + (curr.right - double(prev.right)) * mix),
        };
    }
};

/* YM2151 with a channel mask on its output (ymfm keeps the engine protected). */
struct Ym2151 : ymfm::ym2151 {
    using ymfm::ym2151::ym2151;
    uint32_t mask = fm_engine::ALL_CHANNELS;

    void generate_masked(output_data *output) {
        m_fm.clock(fm_engine::ALL_CHANNELS);
        m_fm.output(output->clear(), 0, 32767, mask);
        output->roundtrip_fp();
    }

    /* Level 0..255 from the carriers' envelope and total level; MIDI note from the key code, 0 if silent. */
    void meter(uint32_t ch, int32_t &level, int32_t &note) {
        level = note = 0;
        auto &regs = m_fm.regs();
        auto *channel = m_fm.debug_channel(ch);
        if (!channel || !regs.ch_output_any(ch)) return;
        static const uint8_t carriers[8] = { 8, 8, 8, 8, 10, 14, 14, 15 };
        const uint8_t mask = carriers[regs.ch_algorithm(ch)];
        uint32_t best = 0x3ff;
        for (uint32_t op = 0; op < 4; op++) {
            if (!(mask & (1u << op))) continue;
            const auto *oper = channel->debug_operator(op);
            if (!oper) continue;
            const uint32_t att = oper->debug_eg_attenuation() + (regs.op_total_level(oper->opoffs()) << 3);
            best = std::min(best, att);
        }
        const double db = best * 0.09375;
        if (db >= 48) return;
        level = int32_t(255 * (1 - db / 48));
        // Key code: octave in bits 4-6, note code in bits 0-3 (C# D D# - E F F# - G G# A - A# B C -).
        const uint32_t kc = regs.ch_block_freq(ch) >> 6;
        const uint32_t code = kc & 15;
        if ((code & 3) == 3) return;
        note = int32_t(12 * ((kc >> 4) + 1) + 1 + code - code / 4);
    }
};

struct OpM {
    ymfm::ymfm_interface interface;
    std::optional<Ym2151> core;
    unsigned rate = 0;
    /* Unmuted channels, kept across restarts. */
    uint32_t mask = 0xff;
    Resampler resampler{};

    void start(uint32_t clock) {
        core.reset();
        rate = 0;
        resampler = {};
        if (clock) {
            core.emplace(interface);
            core->reset();
            core->mask = mask;
            rate = core->sample_rate(clock);
        }
    }

    Stereo sample(unsigned out_rate) {
        return resampler.sample(rate, out_rate, [this]() {
            ymfm::ym2151::output_data pcm;
            core->generate_masked(&pcm);
            return Stereo{pcm.data[0], pcm.data[1]};
        });
    }
};

struct PcmChip {
    DEV_INFO chip{};
    DEVFUNC_WRITE_A8D8 reg_write = nullptr;
    DEVFUNC_WRITE_MEMSIZE rom_alloc = nullptr;
    DEVFUNC_WRITE_BLOCK rom_write = nullptr;
    DEVFUNC_READ_A8D8 reg_read = nullptr;
    unsigned rate = 0;
    /* Peak of the output, decaying about 6 dB every 60 ms of output; drives the meters. */
    float peak = 0;
    uint32_t mute_mask = 0;
    bool has_rom = false;
    uint32_t rom_size = 0;
    Resampler resampler{};

    ~PcmChip() { stop(); }

    void stop() {
        if (chip.devDef) chip.devDef->Stop(chip.dataPtr);
        chip = {};
        rate = 0;
        has_rom = false;
        resampler = {};
    }

    bool start(const DEV_DECL &decl, uint32_t clock, uint8_t flags = 0) {
        stop();
        if (!clock) return true;
        DEV_GEN_CFG config{};
        config.clock = clock;
        config.flags = flags;
        const DEV_DEF *def = decl.cores[0];
        if (def->Start(&config, &chip)) return false;
        for (auto *entry = def->rwFuncs; entry->funcPtr; entry++) {
            if (entry->funcType == (RWF_REGISTER | RWF_WRITE) && entry->rwType == DEVRW_A8D8) {
                reg_write = reinterpret_cast<DEVFUNC_WRITE_A8D8>(entry->funcPtr);
            } else if (entry->funcType == (RWF_REGISTER | RWF_READ) && entry->rwType == DEVRW_A8D8) {
                reg_read = reinterpret_cast<DEVFUNC_READ_A8D8>(entry->funcPtr);
            } else if (entry->funcType == (RWF_MEMORY | RWF_WRITE)) {
                if (entry->rwType == DEVRW_MEMSIZE) rom_alloc = reinterpret_cast<DEVFUNC_WRITE_MEMSIZE>(entry->funcPtr);
                if (entry->rwType == DEVRW_BLOCK) rom_write = reinterpret_cast<DEVFUNC_WRITE_BLOCK>(entry->funcPtr);
            }
        }
        rate = chip.sampleRate;
        if (def->SetSRateChgCB) {
            def->SetSRateChgCB(chip.dataPtr, [](void *state, UINT32 rate) {
                static_cast<PcmChip *>(state)->rate = std::min(rate, 500000u);
            }, this);
        }
        def->Reset(chip.dataPtr);
        if (def->SetMuteMask) def->SetMuteMask(chip.dataPtr, mute_mask);
        return rate > 0 && reg_write && rom_alloc && rom_write;
    }

    void write(uint8_t port, uint8_t data) { reg_write(chip.dataPtr, port, data); }

    void set_mute(uint32_t mask) {
        mute_mask = mask;
        if (chip.devDef && chip.devDef->SetMuteMask) chip.devDef->SetMuteMask(chip.dataPtr, mask);
    }

    uint8_t status() const { return reg_read && chip.dataPtr ? reg_read(chip.dataPtr, 0) : 0; }

    int32_t level() const { return int32_t(std::min(255.0f, 255.0f * std::sqrt(peak / 16384.0f))); }

    bool load_rom(uint32_t size, uint32_t offset, const uint8_t *data, uint32_t count) {
        // The cores resize their ROM without checking the result: make sure the memory is there first.
        void *probe = std::malloc(size);
        if (!probe) return false;
        std::free(probe);
        rom_alloc(chip.dataPtr, size);
        rom_write(chip.dataPtr, offset, count, data);
        has_rom = true;
        return true;
    }

    Stereo sample(unsigned out_rate) {
        return resampler.sample(rate, out_rate, [this]() {
            DEV_SMPL pcm[2]{};
            DEV_SMPL *ports[] = { pcm, pcm + 1 };
            chip.devDef->Update(chip.dataPtr, 1, ports);
            const float magnitude = float(std::max(std::abs(pcm[0]), std::abs(pcm[1])));
            peak = std::max(magnitude, peak * 0.99984f);
            return Stereo{pcm[0], pcm[1]};
        });
    }
};

struct Command {
    size_t size;
    unsigned wait;
};

Command command_at(const uint8_t *p, size_t remaining) {
    if (!remaining) return {};
    switch (*p) {
        case 0x54: case 0xa4: case 0xb5: case 0xb8: return {3, 0};
        case 0xc3: return {4, 0};
        case 0x61: return remaining >= 3 ? Command{3, little_u16(p + 1)} : Command{};
        case 0x62: return {1, 735};
        case 0x63: return {1, 882};
        case 0x66: return {1, 0};
        case 0x67: {
            if (remaining < 15 || p[1] != 0x66) return {};
            const uint32_t block = little_u32(p + 3) & 0x7fffffff;
            if (block < 8 || block > remaining - 7) return {};
            return {7 + block, 0};
        }
        default: return *p >= 0x70 && *p <= 0x7f ? Command{1, unsigned(*p - 0x6f)} : Command{};
    }
}

struct Arcade {
    uint8_t *data = nullptr;
    size_t size = 0;
    size_t first_command = 0;
    size_t cursor = 0;
    unsigned rate = 0;
    unsigned mix_divisor = 1;
    uint64_t ticks = 0;
    uint64_t next_tick = 0;
    // Position in output frames of the song at its own speed, in 1/65536: `step` is added per rendered frame.
    // At the song's own speed step is 65536 and the position is the count of rendered frames.
    uint64_t position = 0;
    uint64_t step = 65536;
    uint64_t end_frame = 0;
    uint64_t frame() const { return position >> 16; }
    std::array<OpM, 2> opm{};
    std::array<PcmChip, 2> multi{};
    std::array<PcmChip, 2> oki{};

    /* Strip channels: each YM2151 channel, MultiPCM as one channel (its 28 slots are allocated on the fly), each OKIM6295 voice. */
    enum Kind : uint8_t { fm, multipcm, adpcm };
    struct Voice { Kind kind; uint8_t chip; uint8_t index; };
    std::array<Voice, 32> voices{};
    unsigned voice_count = 0;

    void list_voices() {
        voice_count = 0;
        for (uint8_t i = 0; i < 2; i++) {
            if (opm[i].rate) for (uint8_t c = 0; c < 8; c++) voices[voice_count++] = { fm, i, c };
            if (multi[i].rate) voices[voice_count++] = { multipcm, i, 0 };
            if (oki[i].rate) for (uint8_t v = 0; v < 4; v++) voices[voice_count++] = { adpcm, i, v };
        }
    }

    void mute(unsigned index, bool muted) {
        if (index >= voice_count) return;
        const Voice v = voices[index];
        if (v.kind == fm) {
            auto &chip = opm[v.chip];
            chip.mask = muted ? chip.mask & ~(1u << v.index) : chip.mask | (1u << v.index);
            if (chip.core) chip.core->mask = chip.mask;
        } else if (v.kind == multipcm) {
            multi[v.chip].set_mute(muted ? 0x0fffffff : 0);
        } else {
            auto &chip = oki[v.chip];
            chip.set_mute(muted ? chip.mute_mask | (1u << v.index) : chip.mute_mask & ~(1u << v.index));
        }
    }

    void meter(unsigned index, int32_t &level, int32_t &note) {
        level = note = 0;
        if (index >= voice_count) return;
        const Voice v = voices[index];
        if (v.kind == fm) opm[v.chip].core->meter(v.index, level, note);
        else if (v.kind == multipcm) level = multi[v.chip].level();
        else if (oki[v.chip].status() & (1u << v.index)) level = std::max(oki[v.chip].level(), int32_t(40));
    }

    ~Arcade() { std::free(data); }

    uint32_t clock(size_t offset) const {
        return offset + 4 <= first_command ? little_u32(data + offset) : 0;
    }

    bool reset() {
        const uint32_t ym_clock = clock(0x30);
        const uint32_t multi_clock = clock(0x88);
        const uint32_t oki_clock = clock(0x98);
        unsigned chips = 0;
        for (unsigned i = 0; i < 2; i++) {
            const auto select_clock = [i](uint32_t value) {
                return (!i || (value & dual_chip)) ? value & chip_clock_mask : 0;
            };
            const uint32_t ym = select_clock(ym_clock);
            const uint32_t pcm = select_clock(multi_clock);
            const uint32_t adpcm = select_clock(oki_clock);
            if (ym > 16000000 || pcm > 32000000 || adpcm > 8000000) return false;
            opm[i].start(ym);
            // VGM clocks encode the historical /180 rate. The MultiPCM core uses /224.
            if (!multi[i].start(sndDev_YMW258, uint32_t(uint64_t(pcm) * 224 / 180))) return false;
            if (!oki[i].start(sndDev_MSM6295, adpcm, (oki_clock & oki_pin7) ? 1 : 0)) return false;
            chips += bool(opm[i].rate) + bool(multi[i].rate) + bool(oki[i].rate);
        }
        mix_divisor = std::max(chips, 1u);
        cursor = first_command;
        position = 0;
        next_tick = 0;
        return chips > 0;
    }

    bool load_rom(const uint8_t *p, size_t command_size, bool validate) {
        const bool multi_pcm = p[2] == 0x89;
        if (!multi_pcm && p[2] != 0x8b) return false;
        const bool secondary = p[6] & 0x80;
        auto &target = multi_pcm ? multi[secondary] : oki[secondary];
        const uint32_t rom_size = little_u32(p + 7);
        const uint32_t offset = little_u32(p + 11);
        const uint32_t count = uint32_t(command_size - 15);
        if (!rom_size || rom_size > max_rom_size || offset > rom_size || count > rom_size - offset) return false;
        // MultiPCM indexes a complete 512-entry table and masks addresses as powers of two.
        if (multi_pcm && (rom_size < 8192 || (rom_size & (rom_size - 1)))) return false;
        if (!target.rate) return count == 0;
        if (!validate) return target.load_rom(rom_size, offset, p + 15, count);
        target.has_rom = true;
        // A file states its ROM sizes itself: bound what all chips may claim together.
        target.rom_size = std::max(target.rom_size, rom_size);
        return size_t(multi[0].rom_size) + multi[1].rom_size + oki[0].rom_size + oki[1].rom_size <= max_total_rom;
    }

    bool validate_commands() {
        size_t pos = first_command;
        while (pos < size) {
            auto *p = data + pos;
            const Command cmd = command_at(p, size - pos);
            if (!cmd.size || cmd.size > size - pos) return false;
            if (*p == 0x66) return ticks > 0;
            if (*p == 0x67 && !load_rom(p, cmd.size, true)) return false;
            if ((*p == 0x54 || *p == 0xa4) && !opm[*p == 0xa4].rate) return false;
            if (*p == 0xb5 && !multi[p[1] >> 7].has_rom) return false;
            if (*p == 0xc3 && !multi[p[1] >> 7].rate) return false;
            if (*p == 0xb8 && !oki[p[1] >> 7].has_rom) return false;
            pos += cmd.size;
            ticks += cmd.wait;
            if (ticks > uint64_t(vgm_rate) * 4 * 60 * 60) return false;
        }
        return false;
    }

    bool open(unsigned output_rate, const uint8_t *bytes, size_t length) {
        if (output_rate < 8000 || output_rate > 192000 || !bytes ||
            length < 0x40 || length > max_file_size || std::memcmp(bytes, "Vgm ", 4)) return false;
        const uint32_t offset = little_u32(bytes + 0x34);
        if (offset > length - 0x34) return false;
        first_command = offset ? 0x34 + offset : 0x40;
        if (first_command < 0x40 || first_command >= length) return false;
        size = length;
        rate = output_rate;
        data = static_cast<uint8_t *>(std::malloc(size));
        if (!data) return false;
        std::memcpy(data, bytes, size);
        if (!reset() || !validate_commands()) return false;
        list_voices();
        for (auto &chip : multi) chip.has_rom = false;
        for (auto &chip : oki) chip.has_rom = false;
        end_frame = (ticks * rate + vgm_rate - 1) / vgm_rate;
        advance_commands();  // Set up sample ROMs before the first render quantum.
        return true;
    }

    void advance_commands() {
        while (cursor < size && next_tick * rate * 65536 <= position * vgm_rate) {
            const uint8_t *p = data + cursor;
            const Command cmd = command_at(p, size - cursor);
            cursor += cmd.size;
            next_tick += cmd.wait;
            switch (*p) {
                case 0x54: case 0xa4: {
                    auto &chip = opm[*p == 0xa4];
                    chip.core->write_address(p[1]);
                    chip.core->write_data(p[2]);
                    break;
                }
                case 0xb5: multi[p[1] >> 7].write(p[1] & 0x7f, p[2]); break;
                case 0xb8: {
                    const uint8_t port = p[1] & 0x7f;
                    oki[p[1] >> 7].write(port, port == 0x0b ? p[2] & 0x7f : p[2]);
                    break;
                }
                case 0xc3: {
                    auto &chip = multi[p[1] >> 7];
                    const uint8_t mask = p[1] & 3;
                    if (mask == 3 && !(p[2] & 8)) chip.write(0x10, p[2] / 16);
                    else {
                        if (mask & 2) chip.write(0x11, p[2] / 8);
                        if (mask & 1) chip.write(0x12, p[2] / 8);
                    }
                    break;
                }
                case 0x67: load_rom(p, cmd.size, false); break;
                case 0x66: cursor = size; break;
                default: break;
            }
        }
    }

    int render(int count, int16_t *out) {
        if (count < 0) return -1;
        int frames = 0;
        for (int i = 0; i < count && frame() < end_frame; i++, frames++, position += step) {
            advance_commands();
            int64_t left = 0;
            int64_t right = 0;
            for (unsigned chip = 0; chip < 2; chip++) {
                const Stereo fm = opm[chip].sample(rate);
                const Stereo pcm = multi[chip].sample(rate);
                const Stereo adpcm = oki[chip].sample(rate);
                left += fm.left + pcm.left + adpcm.left * 2;
                right += fm.right + pcm.right + adpcm.right * 2;
            }
            if (out) {
                out[2 * i] = int16_t(std::clamp(left / mix_divisor, int64_t(-32768), int64_t(32767)));
                out[2 * i + 1] = int16_t(std::clamp(right / mix_divisor, int64_t(-32768), int64_t(32767)));
            }
        }
        return frames;
    }
};
}

extern "C" {
Arcade *dj_open(int rate, const uint8_t *data, int size) {
    if (size < 0 || rate < 0) return nullptr;
    auto *deck = new (std::nothrow) Arcade;
    if (deck && deck->open(unsigned(rate), data, size_t(size))) return deck;
    delete deck;
    return nullptr;
}

int dj_duration(const Arcade *deck) { return deck ? int(deck->ticks * 1000 / vgm_rate) : 0; }

int dj_render(Arcade *deck, int frames, int16_t *out) { return deck && out ? deck->render(frames, out) : -1; }

int dj_seek(Arcade *deck, int ms) {
    if (!deck || ms < 0 || ms > dj_duration(deck)) return 0;
    const uint64_t target = uint64_t(ms) * deck->rate / 1000;
    if (target < deck->frame() && !deck->reset()) return 0;
    // Positions are in the song's own time: run there at its own speed.
    const uint64_t step = deck->step;
    deck->step = 65536;
    deck->position = deck->frame() << 16;
    int ok = 1;
    while (ok && deck->frame() < target) {
        const int frames = int(std::min(target - deck->frame(), uint64_t(192000)));
        ok = deck->render(frames, nullptr) == frames;
    }
    deck->step = step;
    return ok;
}

/* Speed for beatmatching: above one is slower. The chips keep their clocks, so pitch stays; only the pace at
   which the logged register writes reach them changes. */
void dj_tempo(Arcade *deck, double duration_multiplier) {
    if (!deck || !(duration_multiplier >= 0.25 && duration_multiplier <= 4.0)) return;
    deck->step = uint64_t(65536.0 / duration_multiplier + 0.5);
}

void dj_close(Arcade *deck) { delete deck; }

int dj_voices(const Arcade *deck) { return deck ? int(deck->voice_count) : 0; }

/* Voice type for the strip icon: "FM n" (YM2151), "PCM" (MultiPCM) or "ADPCM n" (OKIM6295). */
const char *dj_voice_name(const Arcade *deck, int voice) {
    static char name[16];
    if (!deck || voice < 0 || unsigned(voice) >= deck->voice_count) return "";
    const auto v = deck->voices[unsigned(voice)];
    if (v.kind == Arcade::multipcm) return "PCM";
    snprintf(name, sizeof name, "%s %d", v.kind == Arcade::fm ? "FM" : "ADPCM", v.index + 1);
    return name;
}

void dj_mute(Arcade *deck, int voice, int muted) {
    if (deck && voice >= 0) deck->mute(unsigned(voice), muted != 0);
}

/* Writes [level 0..255, MIDI note or 0] per voice, like the Game Music Emu decoder; returns the voice count written. */
int dj_meters(Arcade *deck, int32_t *out, int max) {
    if (!deck || !out) return 0;
    const int count = std::min(int(deck->voice_count), max);
    for (int i = 0; i < count; i++) deck->meter(unsigned(i), out[i * 2], out[i * 2 + 1]);
    return count;
}
}
