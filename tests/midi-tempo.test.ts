import { describe, expect, it } from 'vitest';
import { readMidiTempo } from '../src/library/midi-tempo';

const endOfTrack = [0, 0xff, 0x2f, 0];

function midi(...tracks: number[][]): ArrayBuffer {
  const header = [0x4d, 0x54, 0x68, 0x64, 0, 0, 0, 6, 0, tracks.length > 1 ? 1 : 0, 0, tracks.length, 0, 96];
  const chunks = tracks.flatMap((track) => [0x4d, 0x54, 0x72, 0x6b, 0, 0, 0, track.length, ...track]);
  return Uint8Array.from([...header, ...chunks]).buffer;
}

describe('MIDI tempo metadata', () => {
  it('converts an explicit tempo event to BPM', () => {
    expect(readMidiTempo(midi([0, 0xff, 0x51, 3, 0x07, 0xa1, 0x20, ...endOfTrack])))
      .toEqual({ min: 120, max: 120 });
  });

  it('reads tempo changes after variable deltas and running-status notes', () => {
    const tempoTrack = [0, 0xff, 0x51, 3, 0x09, 0x27, 0xc0, ...endOfTrack];
    const notes = [0, 0x90, 60, 100, 0x81, 0, 62, 100, 0, 0xff, 0x51, 3, 0x06, 0x1a, 0x80, ...endOfTrack];
    expect(readMidiTempo(midi(tempoTrack, notes))).toEqual({ min: 100, max: 150 });
  });

  it('leaves the tempo unset without a genuine tempo event', () => {
    const text = [0, 0xff, 1, 6, 0xff, 0x51, 3, 0x07, 0xa1, 0x20];
    expect(readMidiTempo(midi([...text, ...endOfTrack]))).toBeUndefined();
  });

  it('uses the format-1 conductor track when a later note track is malformed', () => {
    const conductor = [0, 0xff, 0x51, 3, 0x07, 0xa1, 0x20, ...endOfTrack];
    const invalidNotes = [0, 0xff, 0x51, 3, 0x06, 0x1a, 0x80, 0, 1];
    expect(readMidiTempo(midi(conductor, invalidNotes))).toEqual({ min: 120, max: 120 });
  });

  it('finds the MIDI data chunk in a padded RIFF RMID file', () => {
    const track = new Uint8Array(midi([0, 0xff, 0x51, 3, 0x07, 0xa1, 0x20, ...endOfTrack]));
    const paddedLength = track.length + (track.length % 2);
    const data = Uint8Array.from([
      0x52, 0x49, 0x46, 0x46, 22 + paddedLength, 0, 0, 0, 0x52, 0x4d, 0x49, 0x44,
      0x4a, 0x55, 0x4e, 0x4b, 1, 0, 0, 0, 0, 0,
      0x64, 0x61, 0x74, 0x61, track.length, 0, 0, 0, ...track, 0,
    ]);
    expect(readMidiTempo(data.buffer)).toEqual({ min: 120, max: 120 });
  });

  it('leaves the tempo unset when the file is truncated', () => {
    const data = midi([0, 0xff, 0x51, 3, 0x07, 0xa1, 0x20, ...endOfTrack]);
    expect(readMidiTempo(data.slice(0, -1))).toBeUndefined();
  });
});
