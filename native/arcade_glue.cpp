/* Bounded VGM player for YM2151, MultiPCM and OKIM6295. */
#include <algorithm>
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

struct OpM {
    ymfm::ymfm_interface interface;
    std::optional<ymfm::ym2151> core;
    unsigned rate = 0;
    Resampler resampler{};

    void start(uint32_t clock) {
        core.reset();
        rate = 0;
        resampler = {};
        if (clock) {
            core.emplace(interface);
            core->reset();
            rate = core->sample_rate(clock);
        }
    }

    Stereo sample(unsigned out_rate) {
        return resampler.sample(rate, out_rate, [this]() {
            ymfm::ym2151::output_data pcm;
            core->generate(&pcm);
            return Stereo{pcm.data[0], pcm.data[1]};
        });
    }
};

struct PcmChip {
    DEV_INFO chip{};
    DEVFUNC_WRITE_A8D8 reg_write = nullptr;
    DEVFUNC_WRITE_MEMSIZE rom_alloc = nullptr;
    DEVFUNC_WRITE_BLOCK rom_write = nullptr;
    unsigned rate = 0;
    bool has_rom = false;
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
        return rate > 0 && reg_write && rom_alloc && rom_write;
    }

    void write(uint8_t port, uint8_t data) { reg_write(chip.dataPtr, port, data); }

    void load_rom(uint32_t size, uint32_t offset, const uint8_t *data, uint32_t count) {
        rom_alloc(chip.dataPtr, size);
        rom_write(chip.dataPtr, offset, count, data);
        has_rom = true;
    }

    Stereo sample(unsigned out_rate) {
        return resampler.sample(rate, out_rate, [this]() {
            DEV_SMPL pcm[2]{};
            DEV_SMPL *ports[] = { pcm, pcm + 1 };
            chip.devDef->Update(chip.dataPtr, 1, ports);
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
    uint64_t frame = 0;
    uint64_t end_frame = 0;
    std::array<OpM, 2> opm{};
    std::array<PcmChip, 2> multi{};
    std::array<PcmChip, 2> oki{};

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
        frame = 0;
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
        if (validate) target.has_rom = true;
        else target.load_rom(rom_size, offset, p + 15, count);
        return true;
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
        for (auto &chip : multi) chip.has_rom = false;
        for (auto &chip : oki) chip.has_rom = false;
        end_frame = (ticks * rate + vgm_rate - 1) / vgm_rate;
        advance_commands();  // Set up sample ROMs before the first render quantum.
        return true;
    }

    void advance_commands() {
        while (cursor < size && next_tick * rate <= frame * vgm_rate) {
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
        const int frames = int(std::min(uint64_t(count), end_frame - frame));
        for (int i = 0; i < frames; i++, frame++) {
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
    if (target < deck->frame && !deck->reset()) return 0;
    while (deck->frame < target) {
        const int frames = int(std::min(target - deck->frame, uint64_t(192000)));
        if (deck->render(frames, nullptr) != frames) return 0;
    }
    return 1;
}

void dj_close(Arcade *deck) { delete deck; }
}
