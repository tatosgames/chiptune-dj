import { afterEach, describe, expect, it, vi } from 'vitest';
import { hiddenArchiveCollections, isHiddenArchivePath } from '../src/library/archive-visibility';

afterEach(() => vi.unstubAllGlobals());

describe('archive collection paths', () => {
  it('loads previous collection names as their current Browse names', () => {
    vi.stubGlobal('localStorage', { getItem: () => JSON.stringify(['Nintendo', 'Sharp X68000 MDX', 'vgmusic.com MIDI']) });
    expect(hiddenArchiveCollections()).toEqual(new Set(['Nintendo NES', 'Sharp X68000', 'VGMusic Medleys', 'VGMusic Piano Arrangements']));
  });

  it('handles catalog roots and collections saved before platform grouping', () => {
    expect(isHiddenArchivePath('VGM Rips/Nintendo/Metroid/song.nsf', new Set(['VGM Rips']))).toBe(true);
    expect(isHiddenArchivePath('Chiptune.app/Demo MIDI/Game/song.mid', new Set(['Demo MIDI']))).toBe(true);
  });
});
