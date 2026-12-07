import type { FrameInfo, ModuleMeta } from './xmp-engine';

/**
 * What the worklet needs from a playback engine. Every format is mapped onto the tracker model:
 * order positions (MIDI: bars), rows (MIDI: 16th notes), channels (MIDI: used MIDI channels).
 */
export interface DeckEngine {
  readonly kind: 'tracker' | 'midi';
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
  setPosition(order: number): void;
  /** Duration multiplier: > 1 slower, < 1 faster. */
  setTempoRelative(factor: number): void;
}

export function isMidi(data: Uint8Array): boolean {
  const tag = (o: number) => String.fromCharCode(data[o], data[o + 1], data[o + 2], data[o + 3]);
  if (data.length < 12) return false;
  return tag(0) === 'MThd' || (tag(0) === 'RIFF' && tag(8) === 'RMID');
}
