import { describe, expect, it } from 'vitest';
import { exportFavorites, filterCollection, parseFavorites, updateQueue, type CollectionTrack } from '../src/library/collection';

function track(id: string, attributes: Partial<CollectionTrack> = {}): CollectionTrack {
  return { id: `chiptune:${id}`, name: id, ext: 'MID', source: 'catalog', playable: true, ...attributes };
}

describe('song collection', () => {
  it('combines text, platform and tempo filters, including half and double time', () => {
    const records = [
      track('Near', { game: 'Étoiles', platform: 'NES', bpm: { min: 108, max: 108 } }),
      track('Half', { game: 'Étoiles', platform: 'NES', bpm: { min: 50, max: 50 } }),
      track('Double', { game: 'Étoiles', platform: 'NES', bpm: { min: 200, max: 200 } }),
      track('Unknown', { game: 'Étoiles', platform: 'NES' }),
      track('Far', { game: 'Étoiles', platform: 'NES', bpm: { min: 124, max: 124 } }),
      track('Other platform', { game: 'Étoiles', platform: 'N64', bpm: { min: 100, max: 100 } }),
    ];
    const filtered = filterCollection(records, { query: 'etoiles MID', platforms: ['NES'], bpm: 100 });
    expect(filtered.map(({ name }) => name)).toEqual(['Half', 'Double', 'Near']);
    expect(filterCollection(records, { query: '', platforms: ['NES'], bpm: null })).toContain(records[3]);
  });

  it('uses the nearest tempo in a range at the Auto DJ cutoff', () => {
    const variable = track('Variable', { bpm: { min: 110, max: 118 } });
    const edge = track('Edge', { bpm: { min: 112, max: 112 } });
    expect(filterCollection([edge, variable], { query: '', platforms: [], bpm: 100 })).toEqual([variable, edge]);
  });

  it('keeps selection order and avoids duplicates on append and replace', () => {
    expect(updateQueue(['a', 'b'], ['b', 'd', 'c'], 'append')).toEqual(['a', 'b', 'd', 'c']);
    expect(updateQueue(['a', 'b'], ['d', 'c', 'd'], 'replace')).toEqual(['d', 'c']);
  });

  it('round-trips metadata only and restores a safe source reference', () => {
    const record = track('Remote', { page: 'https://other.invalid/', ticket: 'secret-ticket' });
    const json = exportFavorites([record, record]);
    expect(json).not.toContain('secret-ticket');
    expect(parseFavorites(json)).toEqual([
      expect.objectContaining({ id: record.id, playable: false, page: 'https://chiptune.app/?play=Remote' }),
    ]);
  });

  it('rejects invalid favorite files instead of treating them as empty lists', () => {
    expect(() => parseFavorites('{"version":2,"items":[]}')).toThrow();
    expect(() => parseFavorites(exportFavorites([track('!')]))).toThrow();
  });
});
