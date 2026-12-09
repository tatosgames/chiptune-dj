import type { FrameInfo, ModuleMeta } from './xmp-engine';

/**
 * What an engine can do with the track it loaded. Player, Auto DJ, worklet and UI ask these instead of checking which
 * engine they talk to, so a decoder that gains a feature (meters, tempo) gets every system built on it.
 */
export interface EngineCapabilities {
  /**
   * Rows and order positions are musical: quantized jumps and synced starts, pattern loops, row-rate beat matching.
   * false: the timeline is a sequence of time segments (console decoders).
   */
  grid: boolean;
  /** Channels can be muted one by one. */
  mute: boolean;
  /** Level and note per channel while playing (channel strips, roles, key). */
  meters: boolean;
  /** Notes can start between rows, so they are reported every slice (MIDI). */
  notesBetweenRows: boolean;
  /** Playback speed can change (tempo matching, manual tempo). */
  tempo: boolean;
  /** The position can change while loaded (jumps, seek bar). */
  seek: boolean;
  /**
   * A jump costs next to nothing, so it may happen on the audio thread while the other deck plays (the Auto DJ's
   * intro skip). false: the decoder renders its way to the target.
   */
  instantSeek: boolean;
}

/** Trackers (libxmp) do everything on a row grid. */
export const GRID_CAPABILITIES: EngineCapabilities = {
  grid: true, mute: true, meters: true, notesBetweenRows: false, tempo: true, seek: true, instantSeek: true,
};

/** The capabilities of a deck's track; an empty deck counts as a tracker. */
export function capabilitiesOf(meta: ModuleMeta | null | undefined): EngineCapabilities {
  return meta?.capabilities ?? GRID_CAPABILITIES;
}

/** Whether a deck's track plays on a musical row grid (false for time-segment engines). */
export function onGrid(meta: ModuleMeta | null | undefined): boolean {
  return capabilitiesOf(meta).grid;
}

/**
 * What the worklet needs from a playback engine. Every format is mapped onto the tracker model:
 * order positions (MIDI: bars), rows (MIDI: 16th notes), channels (MIDI: used MIDI channels).
 */
export interface DeckEngine {
  /** For diagnostics only: behaviour follows the capabilities in the loaded ModuleMeta. */
  readonly kind: 'tracker' | 'midi' | 'console';
  /** What the engine can do with the loaded track (also in the ModuleMeta that load() returns). */
  readonly capabilities: EngineCapabilities;
  /** Intro/outro analysis for the Auto DJ; engines without note data (console formats) leave it out. */
  analyze?(): import('../dj/analysis').TrackAnalysis;
  /** Back to the start with fresh playback state (after the loudness meter rendered ahead). Not for console engines. */
  restart?(): void;
  /**
   * Takes over a track opened (or seeked) in a Web Worker (src/audio/engine-image.ts). The copy happens in steps:
   * call stepAdoption until it returns true. `keep` holds on to the mutes and tempo set on this engine (a seek).
   * `sampleRate` is the deck's, for engines whose image does not carry it (MIDI).
   */
  adopt?(image: import('./engine-image').EngineImage, keep?: boolean, sampleRate?: number): void;
  stepAdoption?(maxBytes: number): boolean;
  readonly adopting?: boolean;
  /** Console engines: the track reached its end (the deck stops). */
  readonly ended?: boolean;
  dispose?(): void;
  /**
   * true: quantized jumps are applied on the last tick before the boundary (libxmp finishes the tick, so the
   * next row heard is the target). false: the engine jumps instantly, so jumps are applied right after the boundary.
   */
  readonly jumpBeforeBoundary: boolean;
  load(data: Uint8Array, sampleRate: number): ModuleMeta;
  render(frames: number): { left: Float32Array; right: Float32Array };
  /** [pos, pattern, row, numRows, speed, bpm, timeMs, totalMs, loopCount, channels, length, restart, frame] */
  head(): Int32Array;
  info(): FrameInfo;
  /** Notes started in the current row as flat [lane, note (0-based), instrument, volume 0..64]. */
  rowNotes(): number[];
  setMute(channel: number, muted: boolean): void;
  setPosition(order: number, row?: number): void;
  /** Duration multiplier: > 1 slower, < 1 faster. */
  setTempoRelative(factor: number): void;
}

