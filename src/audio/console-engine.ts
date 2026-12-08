import { AppError } from '../errors';
import { GRID_CAPABILITIES, type DeckEngine, type EngineCapabilities } from './deck-engine';
import { createWasiImports } from './wasi-shim';
import type { ChannelState, FrameInfo, ModuleMeta } from './xmp-engine';
import { roleFromWave, waveFromVoiceName } from '../dj/roles';
import { formatById } from '../formats/registry';

interface ConsoleExports {
  memory: WebAssembly.Memory;
  _initialize?(): void;
  malloc(size: number): number;
  free(pointer: number): void;
  dj_open(rate: number, data: number, size: number): number;
  dj_file?(name: number, data: number, size: number): number;
  dj_clear_files?(): void;
  dj_render(context: number, frames: number, output: number): number;
  dj_duration(context: number): number;
  dj_close(context: number): void;
  dj_seek?(context: number, milliseconds: number): number;
  dj_seekable?(context: number): number;
  dj_voices?(context: number): number;
  dj_mute?(context: number, voice: number, muted: number): void;
  dj_meters?(context: number, out: number, max: number): number;
  dj_tempo?(context: number, durationFactor: number): void;
  dj_title?(context: number): number;
  dj_voice_name?(context: number, voice: number): number;
  /** Songs in the file (NSF, GBS, SID... hold a whole soundtrack) and the one selected, numbered from 0. */
  dj_tracks?(context: number): number;
  dj_track?(context: number): number;
  dj_set_track?(context: number, track: number): number;
}

const FRAMES = 128;
const MAX_VOICES = 32;
const SEGMENT_SECONDS = 10;
const MAX_DURATION_MS = 60 * 60 * 1000;
const DEFAULT_DURATION_MS = 150_000;

export class ConsoleEngine implements DeckEngine {
  readonly kind = 'console' as const;
  capabilities: EngineCapabilities = { ...GRID_CAPABILITIES, grid: false };
  readonly jumpBeforeBoundary = false;
  private readonly exports: ConsoleExports;
  private context = 0;
  private output = 0;
  private pcm: Int16Array | null = null;
  private readonly left = new Float32Array(FRAMES);
  private readonly right = new Float32Array(FRAMES);
  /** One result per call size, made once: render() runs on the audio thread and must not leave garbage behind. */
  private readonly results = new Map<number, { left: Float32Array; right: Float32Array }>();
  private readonly headData = new Int32Array(13);
  private channels: ChannelState[] = [];
  private meters = 0;
  private meterView: Int32Array | null = null;
  private position = 0;
  private duration = 0;
  private rate = 0;
  private durationFactor = 1;
  ended = false;

  /**
   * `subsong` picks a song of a multi-song file (from 0); undefined plays the file's default song.
   */
  constructor(module: WebAssembly.Module, private format: string, private name = '',
    private companions?: Record<string, ArrayBuffer>, private subsong?: number) {
    let memory: WebAssembly.Memory;
    const instance = new WebAssembly.Instance(module, {
      ...createWasiImports(() => memory),
      env: { emscripten_notify_memory_growth: () => {} },
    });
    this.exports = instance.exports as unknown as ConsoleExports;
    memory = this.exports.memory;
    this.exports._initialize?.();
  }

  /**
   * Points the engine at another track before load(), so a deck keeps one decoder instance (and its memory, tens of
   * megabytes for the console emulators) instead of creating one per track.
   */
  retarget(format: string, name = '', companions?: Record<string, ArrayBuffer>, subsong?: number): void {
    this.format = format;
    this.name = name;
    this.companions = companions;
    this.subsong = subsong;
  }

  load(data: Uint8Array, sampleRate: number): ModuleMeta {
    this.dispose();
    const ex = this.exports;
    const allocations: number[] = [];
    const copy = (bytes: Uint8Array): number => {
      const pointer = ex.malloc(bytes.length || 1);
      if (!pointer) throw new AppError('CORRUPT_FILE', 'The console track exceeds the decoder memory limit');
      allocations.push(pointer);
      new Uint8Array(ex.memory.buffer, pointer, bytes.length).set(bytes);
      return pointer;
    };
    try {
      if (this.format === 'SID' && data[0] === 0x52) {
        throw new AppError('UNSUPPORTED_FORMAT', 'RSID requires full C64 ROM emulation. This decoder supports PSID.');
      }
      for (const [name, bytes] of Object.entries(this.companions ?? {})) {
        const utf8 = encodeURIComponent(name).replace(/%([a-f\d]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
        const terminated = Uint8Array.from(utf8 + '\0', (ch) => ch.charCodeAt(0));
        if (!ex.dj_file?.(copy(terminated), copy(new Uint8Array(bytes)), bytes.byteLength)) {
          throw new AppError('CORRUPT_FILE', 'A companion library could not be loaded', { details: { name } });
        }
      }
      this.context = ex.dj_open(sampleRate, copy(data), data.byteLength);
      if (!this.context) throw new AppError('CORRUPT_FILE', `Could not decode this ${this.format} track`);
      const songs = ex.dj_tracks?.(this.context) ?? 1;
      if (this.subsong !== undefined && this.subsong > 0 && this.subsong < songs &&
        !ex.dj_set_track?.(this.context, this.subsong)) {
        throw new AppError('CORRUPT_FILE', `Could not open song ${this.subsong + 1} of this ${this.format} file`);
      }
      this.output = ex.malloc(FRAMES * 4);
      if (!this.output) throw new AppError('ENGINE_INIT_FAILED', 'The console audio buffer could not be allocated');
      if (ex.dj_meters) this.meters = ex.malloc(MAX_VOICES * 8);
    } catch (error) {
      this.dispose();
      throw error;
    } finally {
      ex.dj_clear_files?.();
      for (const pointer of allocations) ex.free(pointer);
      // The decoder has its own copies now.
      this.companions = undefined;
    }
    this.rate = sampleRate;
    this.durationFactor = 1;
    this.position = 0;
    this.ended = false;
    const reported = ex.dj_duration(this.context);
    this.duration = reported > 0 ? Math.min(MAX_DURATION_MS, reported) : DEFAULT_DURATION_MS;
    const count = ex.dj_mute && ex.dj_voices ? Math.min(MAX_VOICES, Math.max(0, ex.dj_voices(this.context))) : 0;
    this.channels = Array.from({ length: count }, () => ({ volume: 0, note: -1, instrument: 0, eventNote: 0, eventIns: 0 }));
    const waves = Array.from({ length: count }, (_, i) => waveFromVoiceName(this.cString(ex.dj_voice_name?.(this.context, i) ?? 0, 32)));
    const length = Math.ceil(this.duration / (1000 * SEGMENT_SECONDS));
    const orderRows = Array.from({ length }, (_, i) =>
      Math.min(SEGMENT_SECONDS, Math.ceil(this.duration / 1000) - i * SEGMENT_SECONDS));
    this.headData.set([0, 0, 0, orderRows[0], 1, 0, 0, this.duration, 0, count, length, 0, 0]);
    const seekCost = usesVrc7(this.format, data) ? 'slow' : formatById(this.format)?.seek ?? 'render';
    return {
      title: this.name || this.title() || this.format, format: this.format, channels: count,
      length, orderRows, instruments: [], durationMs: this.duration,
      waves, roles: waves.map(roleFromWave),
      subsongs: Math.max(1, ex.dj_tracks?.(this.context) ?? 1),
      subsong: ex.dj_track?.(this.context) ?? Math.max(0, this.subsong ?? 0),
      capabilities: this.capabilities = {
        grid: false,
        mute: count > 0,
        meters: this.hasMeters(count),
        notesBetweenRows: false,
        tempo: !!ex.dj_tempo,
        seek: seekCost !== 'slow' && !!ex.dj_seek && (ex.dj_seekable?.(this.context) ?? 1) !== 0,
        instantSeek: seekCost === 'instant' && !!ex.dj_seek,
      },
    };
  }

  render(frames: number): { left: Float32Array; right: Float32Array } {
    frames = Math.min(frames, FRAMES);
    let result = this.results.get(frames);
    if (!result) this.results.set(frames, result = { left: this.left.subarray(0, frames), right: this.right.subarray(0, frames) });
    const { left, right } = result;
    if (this.ended) {
      left.fill(0);
      right.fill(0);
      return result;
    }
    const ex = this.exports;
    const count = ex.dj_render(this.context, frames, this.output);
    if (count < 0 || count > frames) throw new AppError('CORRUPT_FILE', 'The console decoder stopped during playback');
    if (this.pcm?.buffer !== ex.memory.buffer) this.pcm = new Int16Array(ex.memory.buffer, this.output, FRAMES * 2);
    for (let i = 0; i < frames; i++) {
      left[i] = i < count ? this.pcm![i * 2] / 32768 : 0;
      right[i] = i < count ? this.pcm![i * 2 + 1] / 32768 : 0;
    }
    this.position = Math.min(this.duration, this.position + count * 1000 / (this.rate * this.durationFactor));
    this.ended = this.position >= this.duration || count < frames;
    this.updatePosition();
    this.readMeters();
    return result;
  }

  /** Whether the decoder reports a level for at least one voice (some chips have voices but no meter: level -1). */
  private hasMeters(count: number): boolean {
    const ex = this.exports;
    if (!count || !this.meters || !ex.dj_meters) return false;
    const written = ex.dj_meters(this.context, this.meters, count);
    const levels = new Int32Array(ex.memory.buffer, this.meters, MAX_VOICES * 2);
    for (let i = 0; i < written; i++) if (levels[i * 2] >= 0) return true;
    return false;
  }

  /** Per-voice level (0..64, as tracker channel volume) and 0-based note (C-0 = 0, -1 if unpitched) from the chip state. */
  private readMeters(): void {
    const ex = this.exports;
    if (!this.meters || !ex.dj_meters || !this.channels.length) return;
    const count = ex.dj_meters(this.context, this.meters, this.channels.length);
    if (this.meterView?.buffer !== ex.memory.buffer) this.meterView = new Int32Array(ex.memory.buffer, this.meters, MAX_VOICES * 2);
    const m = this.meterView!;
    for (let i = 0; i < count; i++) {
      const c = this.channels[i];
      const level = m[i * 2];
      c.volume = level > 0 ? Math.round(level / 4) : 0;
      c.note = level > 0 && m[i * 2 + 1] > 0 ? m[i * 2 + 1] - 12 : -1;
    }
  }

  dispose(): void {
    try {
      if (this.context) this.exports.dj_close(this.context);
      if (this.output) this.exports.free(this.output);
      if (this.meters) this.exports.free(this.meters);
    } catch {
      // A decoder that trapped earlier can fail to close; its instance is dropped with this engine.
    }
    this.context = this.output = this.meters = 0;
    this.pcm = null;
    this.meterView = null;
  }

  /** Size of the decoder's memory, for tests and diagnostics. */
  get memoryBytes(): number { return this.exports.memory.buffer.byteLength; }

  head(): Int32Array { return this.headData; }

  info(): FrameInfo {
    const h = this.headData;
    return {
      pos: h[0], pattern: h[1], row: h[2], numRows: h[3], speed: h[4], bpm: 0,
      timeMs: h[6], totalMs: h[7], loopCount: h[8], channels: h[9], length: h[10], restart: 0,
      frame: 0, channel: this.channels,
    };
  }

  rowNotes(): number[] { return []; }

  setMute(channel: number, muted: boolean): void {
    this.exports.dj_mute?.(this.context, channel, Number(muted));
  }

  setPosition(order: number, row = 0): void {
    const ms = Math.max(0, Math.min(this.duration - 1, (order * SEGMENT_SECONDS + row) * 1000));
    // Without seeking the track can only go back to its start.
    if (ms > 0 && !this.capabilities.seek) return;
    if (!this.exports.dj_seek?.(this.context, ms)) return;
    this.position = ms;
    this.ended = false;
    this.updatePosition();
  }

  setTempoRelative(factor: number): void {
    if (!this.exports.dj_tempo) return;
    this.exports.dj_tempo(this.context, factor);
    this.durationFactor = factor;
  }

  private updatePosition(): void {
    const time = Math.min(this.duration - 1, Math.floor(this.position));
    const second = Math.floor(time / 1000);
    const segment = Math.floor(second / SEGMENT_SECONDS);
    this.headData[0] = this.headData[1] = segment;
    this.headData[2] = second % SEGMENT_SECONDS;
    this.headData[3] = Math.min(SEGMENT_SECONDS, Math.ceil(this.duration / 1000) - segment * SEGMENT_SECONDS);
    this.headData[6] = Math.floor(this.position);
    this.headData[8] = Number(this.ended);
  }

  private title(): string {
    return this.cString(this.exports.dj_title?.(this.context) ?? 0, 512);
  }

  private cString(ptr: number, max: number): string {
    if (!ptr) return '';
    const bytes = new Uint8Array(this.exports.memory.buffer, ptr);
    const end = bytes.subarray(0, max).indexOf(0);
    if (end <= 0) return '';
    const raw = bytes.subarray(0, end);
    try {
      return decodeURIComponent(Array.from(raw, (byte) => `%${byte.toString(16).padStart(2, '0')}`).join(''));
    } catch {
      return String.fromCharCode(...raw);
    }
  }
}

/**
 * NSF and NSFE songs for the VRC7 expansion (a Yamaha FM chip) cost about ten times the other NES chips to emulate,
 * so seeking them stalls the audio like the FM formats.
 */
function usesVrc7(format: string, data: Uint8Array): boolean {
  if (format === 'NSF') return data.length > 0x7b && (data[0x7b] & 0x02) !== 0;
  if (format !== 'NSFE') return false;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  for (let at = 4; at + 8 <= data.length;) {
    const size = view.getUint32(at, true);
    if (data[at + 4] === 0x49 && data[at + 5] === 0x4e && data[at + 6] === 0x46 && data[at + 7] === 0x4f) { // INFO
      return size > 7 && at + 8 + 7 < data.length && (data[at + 8 + 7] & 0x02) !== 0;
    }
    at += 8 + size;
  }
  return false;
}
