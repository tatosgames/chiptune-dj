import { describe, expect, it } from 'vitest';
import { archiveCollection } from '../src/library/archive-visibility';

describe('archive collection paths', () => {
  it('finds the original collection at the start of a catalog path', () => {
    expect(archiveCollection('VGM Rips/Nintendo/Metroid/song.nsf')).toBe('VGM Rips');
    expect(archiveCollection('Chiptune.app/Demo MIDI/Game/song.mid')).toBe('Demo MIDI');
  });
});
