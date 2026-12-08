import { GRID_CAPABILITIES, type DeckEngine } from './deck-engine';
import { createWasiImports } from './wasi-shim';
import { Adoption, type EngineImage } from './engine-image';
import { AppError, LIBXMP_ERRORS } from '../errors';
import { analyzePatterns, type TrackAnalysis } from '../dj/analysis';
import type { ChannelRole, VoiceWave } from '../dj/roles';

/** Raw exports of xmp.wasm (see native/xmp_glue.c). Pointers are numbers. */
interface XmpExports {
  memory: WebAssembly.Memory;
  _initialize(): void;
  dj_malloc(n: number): number;
  dj_free(p: number): void;
  dj_create(): number;
  dj_destroy(d: number): void;
  dj_load(d: number, data: number, len: number, rate: number): number;
  dj_render(d: number, frames: number): number;
  dj_left(d: number): number;
  dj_right(d: number): number;
  dj_info(d: number): number;
  dj_mute(d: number, ch: number, val: number): number;
  dj_set_position(d: number, pos: number): number;
  dj_set_row(d: number, row: number): number;
  dj_seek_ms(d: number, ms: number): number;
  dj_set_tempo_rel(d: number, f: number): number;
  dj_name(d: number): number;
  dj_type(d: number): number;
  dj_num_ins(d: number): number;
  dj_ins_name(d: number, i: number): number;
  dj_order(d: number, i: number): number;
  dj_pattern_rows(d: number, pat: number): number;
  dj_track_events(d: number, pat: number, ch: number): number;
  dj_track_rows(d: number, pat: number, ch: number): number;
  dj_restart(d: number): number;
  dj_initial_tempo(d: number): number;
  dj_entry_point(d: number): number;
  dj_num_patterns(d: number): number;
  dj_note_pitch(d: number, ins: number, note: number): number;
}

export interface ChannelState {
  volume: number;
  note: number;
  instrument: number;
  /** Note written in the current row (1..120), 0 if none, above 120 for key off / cut / fade. */
  eventNote: number;
  /** Instrument written in the current row, 0 if none. */
  eventIns: number;
}

export interface FrameInfo {
  pos: number;
  pattern: number;
  row: number;
  numRows: number;
  speed: number;
  bpm: number;
  timeMs: number;
  totalMs: number;
  loopCount: number;
  channels: number;
  length: number;
  restart: number;
  /** Current tick inside the row (0 .. speed-1). */
  frame: number;
  channel: ChannelState[];
}

export interface ModuleMeta {
  title: string;
  format: string;
  channels: number;
  length: number;
  instruments: string[];
  /** Rows of the pattern played at each order position. */
  orderRows: number[];
  durationMs: number;
  /** Title, artist, game written in the file (src/formats/tags.ts), console formats. */
  tags?: import('../formats/tags').TrackTags;
  /** Songs in a multi-song file (console formats) and the one playing, from 0. Absent: a single song. */
  subsongs?: number;
  subsong?: number;
  /** What the engine can do with this track (src/audio/deck-engine.ts). */
  capabilities: import('./deck-engine').EngineCapabilities;
  /** Auto DJ analysis (intro, outro, energy per step), computed in the worklet right after loading. */
  analysis?: TrackAnalysis;
  /** Console decks: role and chip voice type of each channel, null where unknown (src/dj/roles.ts). */
  roles?: (ChannelRole | null)[];
  waves?: (VoiceWave | null)[];
}

const INFO_HEAD = 13;
const INFO_PER_CH = 6;

export const MAX_RENDER_FRAMES = 4096;

/** Decodes a NUL-terminated 8-bit string (tracker names are Latin-1/CP437, no TextDecoder in worklets). */
function readCString(mem: WebAssembly.Memory, ptr: number, max = 256): string {
  if (!ptr) return '';
  const bytes = new Uint8Array(mem.buffer, ptr, max);
  let s = '';
  for (let i = 0; i < max && bytes[i] !== 0; i++) s += String.fromCharCode(bytes[i]);
  return s.trim();
}

/** One libxmp player instance (one deck). Each deck owns its own WASM instance and memory. */
const EMPTY_TRACK = new Uint8Array(0);

export class XmpEngine implements DeckEngine {
  readonly kind = 'tracker' as const;
  readonly capabilities = GRID_CAPABILITIES;
  readonly jumpBeforeBoundary = true;
  private ex: XmpExports;
  private deck: number;
  private loaded = false;
  private headView: Int32Array | null = null;
  private readonly views = new Map<number, { buf: ArrayBufferLike; leftAt: number; rightAt: number; result: { left: Float32Array; right: Float32Array } }>();
  private headPtr = 0;

  private constructor(ex: XmpExports) {
    this.ex = ex;
    this.deck = ex.dj_create();
    if (!this.deck) throw new AppError('ENGINE_INIT_FAILED', 'The tracker engine could not start', { details: { engine: 'libxmp', call: 'dj_create' } });
  }

  static async create(module: WebAssembly.Module): Promise<XmpEngine> {
    let memory: WebAssembly.Memory | null = null;
    const instance = await WebAssembly.instantiate(module, createWasiImports(() => memory!));
    const ex = instance.exports as unknown as XmpExports;
    memory = ex.memory;
    ex._initialize();
    return new XmpEngine(ex);
  }

  get isLoaded(): boolean {
    return this.loaded;
  }

  /** The loaded module as a memory image (src/audio/engine-image.ts). */
  image(): EngineImage {
    return { memory: this.ex.memory.buffer.slice(0), state: { deck: this.deck } };
  }

  private adoption: { copy: Adoption; deck: number } | null = null;

  adopt(image: EngineImage): void {
    this.loaded = false;
    this.adoption = { copy: new Adoption(this.ex.memory, image.memory), deck: image.state.deck as number };
  }

  get adopting(): boolean { return this.adoption !== null; }

  stepAdoption(maxBytes: number): boolean {
    const adoption = this.adoption;
    if (!adoption) return true;
    if (!adoption.copy.step(maxBytes)) return false;
    this.adoption = null;
    this.deck = adoption.deck;
    this.headView = null;
    this.views.clear();
    this.loaded = true;
    return true;
  }

  /** Loads a module from bytes and starts the player at the given sample rate. Throws on unsupported data. */
  load(data: Uint8Array, sampleRate: number): ModuleMeta {
    const ptr = this.ex.dj_malloc(data.length);
    new Uint8Array(this.ex.memory.buffer, ptr, data.length).set(data);
    const r = this.ex.dj_load(this.deck, ptr, data.length, sampleRate);
    this.ex.dj_free(ptr);
    if (r < 0) {
      this.loaded = false;
      const format = r === -3;
      throw new AppError(
        format ? 'UNSUPPORTED_FORMAT' : 'CORRUPT_FILE',
        format ? 'Unsupported file format: not a tracker module or MIDI file' : 'This module is damaged and could not be loaded',
        { details: { engine: 'libxmp', libxmpCode: r, libxmpError: LIBXMP_ERRORS[-r] ?? 'unknown' } },
      );
    }
    this.loaded = true;
    return this.meta();
  }

  meta(): ModuleMeta {
    const d = this.deck;
    const mem = this.ex.memory;
    const info = this.info();
    const instruments: string[] = [];
    const n = this.ex.dj_num_ins(d);
    for (let i = 0; i < n; i++) instruments.push(readCString(mem, this.ex.dj_ins_name(d, i), 64));
    const orderRows: number[] = [];
    for (let i = 0; i < info.length; i++) {
      orderRows.push(this.ex.dj_pattern_rows(d, this.ex.dj_order(d, i)));
    }
    return {
      title: readCString(mem, this.ex.dj_name(d), 64),
      format: readCString(mem, this.ex.dj_type(d), 64),
      channels: info.channels,
      length: info.length,
      instruments,
      orderRows,
      durationMs: info.totalMs,
      capabilities: this.capabilities,
    };
  }

  /** Renders `frames` stereo frames and returns views into WASM memory (copy before the next call). */
  render(frames: number): { left: Float32Array; right: Float32Array } {
    const n = Math.min(frames, MAX_RENDER_FRAMES);
    this.ex.dj_render(this.deck, n);
    const buf = this.ex.memory.buffer;
    const left = this.ex.dj_left(this.deck);
    const right = this.ex.dj_right(this.deck);
    // The views are made once per call size and only again when the WASM memory or the buffers move: this runs on
    // the audio thread, where garbage means collector pauses.
    let cached = this.views.get(n);
    if (!cached || cached.buf !== buf || cached.leftAt !== left || cached.rightAt !== right) {
      cached = { buf, leftAt: left, rightAt: right, result: { left: new Float32Array(buf, left, n), right: new Float32Array(buf, right, n) } };
      this.views.set(n, cached);
    }
    return cached.result;
  }

  /**
   * Cheap position read for the audio thread (no allocations):
   * returns a live view [pos, pattern, row, numRows, speed, bpm, timeMs, totalMs, loopCount, channels, length, restart, frame].
   * Valid until the next WASM memory growth.
   */
  head(): Int32Array {
    const p = this.ex.dj_info(this.deck);
    if (!this.headView || this.headView.buffer !== this.ex.memory.buffer || this.headPtr !== p) {
      this.headView = new Int32Array(this.ex.memory.buffer, p, INFO_HEAD);
      this.headPtr = p;
    }
    return this.headView;
  }

  info(): FrameInfo {
    const p = this.ex.dj_info(this.deck);
    const a = new Int32Array(this.ex.memory.buffer, p, INFO_HEAD + 64 * INFO_PER_CH);
    const channels = a[9];
    const channel: ChannelState[] = [];
    for (let c = 0; c < channels; c++) {
      const o = INFO_HEAD + c * INFO_PER_CH;
      channel.push({ volume: a[o], note: a[o + 1], instrument: a[o + 2], eventNote: a[o + 4], eventIns: a[o + 5] });
    }
    return {
      pos: a[0],
      pattern: a[1],
      row: a[2],
      numRows: a[3],
      speed: a[4],
      bpm: a[5],
      timeMs: a[6],
      totalMs: a[7],
      loopCount: a[8],
      channels,
      length: a[10],
      restart: a[11],
      frame: a[12],
      channel,
    };
  }

  rowNotes(): number[] {
    const notes: number[] = [];
    this.info().channel.forEach((c, ch) => {
      if (c.eventNote > 0 && c.eventNote <= 120) notes.push(ch, c.eventNote - 1, c.eventIns || c.instrument + 1, c.volume);
    });
    return notes;
  }

  /** Walks the loaded module in play order for the Auto DJ (src/dj/analysis.ts). */
  analyze(): TrackAnalysis {
    const ex = this.ex;
    const d = this.deck;
    const info = this.info();
    const tempo = ex.dj_initial_tempo(d);
    const pitches = new Map<number, number>();
    return analyzePatterns({
      length: info.length,
      channels: info.channels,
      numPatterns: ex.dj_num_patterns(d),
      entryOrder: ex.dj_entry_point(d),
      initialSpeed: tempo & 0xffff,
      initialBpm: tempo >>> 16,
      orderPattern: (o) => ex.dj_order(d, o),
      patternRows: (p) => ex.dj_pattern_rows(d, p),
      instrumentName: (ins) => readCString(ex.memory, ex.dj_ins_name(d, ins - 1), 64),
      pitch: (ins, note) => {
        const id = ins * 256 + note;
        let p = pitches.get(id);
        if (p === undefined) pitches.set(id, p = ex.dj_note_pitch(d, ins, note));
        return p;
      },
      // A view into the module's own event array: no copy, one call per channel and pattern.
      track: (p, c) => {
        const ptr = ex.dj_track_events(d, p, c);
        return ptr ? new Uint8Array(ex.memory.buffer, ptr, ex.dj_track_rows(d, p, c) * 8) : EMPTY_TRACK;
      },
    });
  }

  restart(): void {
    this.ex.dj_restart(this.deck);
  }

  setMute(ch: number, muted: boolean): void {
    this.ex.dj_mute(this.deck, ch, muted ? 1 : 0);
  }

  setPosition(pos: number, row?: number): void {
    // libxmp only repositions automatically when the order changes (or when restarting order 0).
    const sameOrder = pos !== 0 && this.head()[0] === pos;
    this.ex.dj_set_position(this.deck, pos);
    if (sameOrder || (row !== undefined && row > 0)) this.ex.dj_set_row(this.deck, row ?? 0);
  }

  seekMs(ms: number): void {
    this.ex.dj_seek_ms(this.deck, ms);
  }

  /** Tick duration multiplier: > 1 slows down, < 1 speeds up. libxmp accepts roughly 0.1 to 2.0. */
  setTempoRelative(factor: number): void {
    this.ex.dj_set_tempo_rel(this.deck, factor);
  }

  dispose(): void {
    this.ex.dj_destroy(this.deck);
  }
}
