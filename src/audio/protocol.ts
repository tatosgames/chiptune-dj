import type { FrameInfo, ModuleMeta } from './xmp-engine';
import type { ErrorInfo } from '../errors';
import type { EngineImage } from './engine-image';
import type { ConsoleEngineId } from '../formats/registry';

export type DeckId = 0 | 1;

/**
 * When a deck action takes effect.
 * - now: immediately
 * - row / beat / pattern: on the last tick of the current row, of the current beat (4 rows) or of the current pattern,
 *   so the next row heard is already the new one (no half-played rows).
 */
export type Quantize = 'now' | 'row' | 'beat' | 'pattern';

export interface TrackLoadOptions {
  ext?: string;
  companions?: Record<string, ArrayBuffer>;
  /** Measure the track's loudness (src/audio/loudness.ts) and report it with a 'loudness' event. */
  measure?: boolean;
  /** Song of a multi-song file, from 0 (undefined: the file's default song). */
  subsong?: number;
}

export type MixerCommand =
  | { type: 'load'; deck: DeckId; id: number; data: ArrayBuffer; name?: string; companions?: TrackLoadOptions['companions'];
    console?: { module: WebAssembly.Module; format: string; decoder?: ConsoleEngineId }; measure?: boolean; subsong?: number;
    /**
     * The track already opened in a Web Worker (src/audio/engine-open.ts): the deck copies this memory image in instead
     * of opening `data` on the audio thread, and reports `meta` as its own.
     */
    opened?: { image: EngineImage; meta: ModuleMeta };
    /**
     * The track was opened by the deck's render-ahead Web Worker (see the `stream` command): the deck plays it from its
     * ring and reports `meta`.
     */
    stream?: { meta: ModuleMeta };
  }
  /**
   * The deck's ring and its channel to the Web Worker that renders heavy decoders ahead (src/audio/stream-ring.ts).
   * Sent once per worker; loads with `stream` use it.
   */
  | { type: 'stream'; deck: DeckId; ring: SharedArrayBuffer; port: MessagePort }
  | { type: 'releaseStream'; deck: DeckId }
  /** A console deck continues from a memory image seeked in a Web Worker; `id` is the load it belongs to. */
  | { type: 'adopt'; deck: DeckId; id: number; image: EngineImage; whileIdle?: boolean }
  /** SoundFont (SF2/SF3/DLS) used by every MIDI deck loaded afterwards. */
  | { type: 'soundfont'; deck: DeckId; data: ArrayBuffer }
  /** Diagnostics (?debug): the worklet times its own process() calls and reports them once a second as `perf`. */
  | { type: 'perf'; deck: DeckId; on: boolean }
  /** Starts the deck. With `syncTo`, it starts exactly when that deck crosses the next `quantize` boundary. */
  | {
    type: 'play'; deck: DeckId; syncTo?: DeckId; quantize?: Quantize; matchTempo?: boolean;
    /**
     * For a `syncTo` deck without rows (console): its beat grid in song time. The deck starts when that deck's
     * position crosses `phaseMs + k * periodMs`.
     */
    grid?: { periodMs: number; phaseMs: number };
  }
  | { type: 'pause'; deck: DeckId }
  | { type: 'muteMask'; deck: DeckId; muted: boolean[] }
  /** `whileIdle`: a cue for a waiting deck, dropped if the deck has started by the time the jump is ready. */
  | { type: 'jump'; deck: DeckId; order: number; row?: number; quantize: Quantize; whileIdle?: boolean }
  /** Trackers and MIDI repeat a pattern (bar); console decks repeat `seconds` of audio (estimated from the beat when absent). */
  | { type: 'loopPattern'; deck: DeckId; enabled: boolean; order?: number; seconds?: number }
  | { type: 'tempo'; deck: DeckId; factor: number }
  | { type: 'unload'; deck: DeckId };

export interface DeckState {
  playing: boolean;
  loaded: boolean;
  info: FrameInfo | null;
  tempoFactor: number;
  loopPattern: boolean;
  /** Order position the pattern loop holds, or -1. */
  loopOrder: number;
}

export type MixerEvent =
  | { type: 'ready' }
  | { type: 'loaded'; deck: DeckId; id: number; meta: ModuleMeta }
  /** Loudness in dB of the track loaded by load request `id` (src/audio/loudness.ts). */
  | { type: 'loudness'; deck: DeckId; id: number; db: number }
  /** `id` is the load request that failed; without it the error is not tied to a load (init, render, SoundFont). */
  | { type: 'error'; deck: DeckId; id?: number; error: ErrorInfo }
  | { type: 'state'; deck: DeckId; state: DeckState }
  /** A deck started an order position at row 0. `contextTime` is when that row became audible. */
  | { type: 'pattern'; deck: DeckId; pos: number; contextTime: number }
  /**
   * A new row started on a deck. `notes` is a flat list of [channel, note, instrument, volume] for every note written
   * in that row (note 1..120). Used by the visualizer; `contextTime` is when the row is rendered.
   */
  | {
      type: 'row';
      deck: DeckId;
      pos: number;
      row: number;
      numRows: number;
      length: number;
      bpm: number;
      speed: number;
      tempoFactor: number;
      channels: number;
      /** true on a row boundary; false when the event only carries notes played between rows (MIDI). */
      newRow: boolean;
      notes: number[];
      contextTime: number;
    }
  /** A deck that waited for a sync boundary actually started. */
  | { type: 'started'; deck: DeckId; contextTime: number; tempoFactor?: number }
  /** The song reached its end and wrapped to its restart position. */
  | { type: 'ended'; deck: DeckId; contextTime: number }
  /**
   * Cost of the audio thread over the last second, reported while diagnostics are on. Times in milliseconds;
   * `budgetMs` is one render quantum of audio. `precise` is false when the worklet only has a millisecond clock, so
   * the mean is an estimate and `maxMs` is rounded to whole milliseconds.
   */
  | {
    type: 'perf'; quanta: number; meanMs: number; maxMs: number; over: number; budgetMs: number; precise: boolean;
    /** Audio context time in seconds at the start of this measurement window. */
    windowStart: number;
    /** Milliseconds of silence because a ring rendered ahead ran dry, both decks together; absent when none plays. */
    starvedMs?: number;
  };
