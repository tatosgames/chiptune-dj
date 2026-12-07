import type { FrameInfo, ModuleMeta } from './xmp-engine';

/**
 * What the worklet needs from a playback engine. Every format is mapped onto the tracker model:
 * order positions (MIDI: bars), rows (MIDI: 16th notes), channels (MIDI: used MIDI channels).
 */
export interface DeckEngine {
  readonly kind: 'tracker' | 'midi' | 'console';
  /** Intro/outro analysis for the Auto DJ; engines without note data (console formats) leave it out. */
  analyze?(): import('../dj/analysis').TrackAnalysis;
  /** Back to the start with fresh playback state (after the loudness meter rendered ahead). Not for console engines. */
  restart?(): void;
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

/** Offset of the MIDI header ("MThd") in the first 512 bytes, or -1. Handles RMID and MacBinary-wrapped files. */
export function midiHeaderOffset(data: Uint8Array): number {
  const end = Math.min(data.length - 4, 512);
  for (let i = 0; i <= end; i++) {
    if (data[i] === 0x4d && data[i + 1] === 0x54 && data[i + 2] === 0x68 && data[i + 3] === 0x64) return i;
  }
  return -1;
}

export function isMidi(data: Uint8Array): boolean {
  if (data.length < 12) return false;
  const tag = (o: number) => String.fromCharCode(data[o], data[o + 1], data[o + 2], data[o + 3]);
  return (tag(0) === 'RIFF' && tag(8) === 'RMID') || midiHeaderOffset(data) >= 0;
}
