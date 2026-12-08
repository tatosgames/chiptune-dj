import { describe, expect, it } from 'vitest';
import type { CollectionTrack } from '../src/library/collection';
import { selectMagicTracks } from '../src/library/magic-selection';

function track(id: string, extra: Partial<CollectionTrack> = {}): CollectionTrack {
  return { id, name: id, ext: 'XM', source: 'online', playable: true, ...extra };
}

describe('Magic Mix selection', () => {
  it('prefers half- or double-time BPM and compatible keys while avoiding the current game', () => {
    const anchor = track('anchor', { bpm: { min: 120, max: 120 }, key: 0, game: 'Game' });
    const sameGame = track('same', { bpm: { min: 120, max: 120 }, key: 0, game: 'Game' });
    const clashing = track('clash', { bpm: { min: 120, max: 120 }, key: 6, game: 'Game B' });
    const half = track('half', { bpm: { min: 59, max: 61 }, key: 0, game: 'Game C' });
    const double = track('double', { bpm: { min: 238, max: 240 }, key: 0, game: 'Game D' });
    const chosen = selectMagicTracks([anchor, sameGame, clashing, half, double], 1, anchor, new Set(), () => 0);
    expect(['half', 'double']).toContain(chosen[0].id);
    expect(selectMagicTracks([double], 1, anchor)).toEqual([double]);
  });

  it('produces 64 distinct songs with missing metadata, exclusions and mixed catalog sources', () => {
    const a = Array.from({ length: 120 }, (_, i) => track(`a${i}`, { description: `Arcade/Game A/track${i}.xm` }));
    const b = Array.from({ length: 32 }, (_, i) => track(`b${i}`, { description: `Nintendo/Collection/game${i}/track.xm` }));
    const excluded = new Set([a[0].id, b[0].id]);
    const chosen = selectMagicTracks([...a, ...a, ...b, track('bad', { playable: false })], 64, undefined, excluded, () => 0);
    const ids = chosen.map(({ id }) => id);
    expect(new Set(ids).size).toBe(64);
    expect(ids).not.toContain('bad');
    expect(ids.every((id) => !excluded.has(id))).toBe(true);
    expect(ids.slice(0, 3).some((id) => id.startsWith('b'))).toBe(true);
  });
});
