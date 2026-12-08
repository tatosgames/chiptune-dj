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

  it('offers format filters for tracks without a known platform alongside platform filters', () => {
    const records = [
      track('DOS MIDI', { platform: 'DOS' }),
      track('NES MIDI', { platform: 'NES' }),
      track('Unknown AY', { platform: 'UNK', ext: 'AY' }),
      track('Imported AY', { ext: 'ay' }),
      track('Imported MIDI'),
    ];
    expect(filterCollection(records, { query: '', platforms: ['DOS'], formatsWithoutPlatform: ['AY'], bpm: null }))
      .toEqual([records[0], records[2], records[3]]);
  });

  it('keeps selection order and avoids duplicates on append and replace', () => {
    expect(updateQueue(['a', 'b'], ['b', 'd', 'c'], 'append')).toEqual(['a', 'b', 'd', 'c']);
    expect(updateQueue(['a', 'b'], ['d', 'c', 'd'], 'replace')).toEqual(['d', 'c']);
  });

  it('exports one readable text row per favorite and restores its metadata and stable ID', () => {
    const record = track('Remote', {
      name: 'Étoiles — Track 03',
      page: 'https://other.invalid/',
      ticket: 'secret-ticket',
      platform: 'NES',
      game: 'Étoiles',
      artist: 'A\tB\\C',
      description: 'Original\\Track 03.mid\r\nNotes',
      discNumber: 1,
      trackNumber: 3,
      bpm: { min: 95, max: 105 },
      estimated: true,
      key: 0,
    });
    const text = exportFavorites([record, record]);
    expect(text.split('\n').slice(0, 3)).toEqual([
      'Chiptune DJ Favorites\t1',
      expect.stringMatching(/^Title\tID\tFormat/),
      expect.stringMatching(/^Étoiles — Track 03\tchiptune:Remote\tMID\tcatalog/),
    ]);
    expect(text.split('\n')).toHaveLength(5);
    expect(text).not.toContain('secret-ticket');
    const { ticket, ...saved } = record;
    expect(parseFavorites('\uFEFF' + text.replace(/\n/g, '\r\n'))).toEqual([
      expect.objectContaining({ ...saved, playable: false, page: 'https://chiptune.app/?play=Remote' }),
    ]);
    expect(parseFavorites(exportFavorites([]))).toEqual([]);
  });

  it('still imports legacy JSON files', () => {
    const record = track('Legacy', { description: 'Original/Legacy.mid', discNumber: 1, trackNumber: 2 });
    const legacy = JSON.stringify({ schema: 'chiptune-dj.favorites', version: 1, items: [record] });
    expect(parseFavorites(legacy)).toEqual([
      expect.objectContaining({ ...record, playable: false, page: 'https://chiptune.app/?play=Legacy' }),
    ]);
  });

  it('rejects invalid favorite files instead of treating them as empty lists', () => {
    expect(() => parseFavorites('{"version":2,"items":[]}')).toThrow();
    expect(() => parseFavorites(exportFavorites([track('!')]))).toThrow();
    expect(() => parseFavorites(exportFavorites([track('One')]).replace('\tMID\tcatalog', '\tMID\tunknown'))).toThrow();
  });
});
