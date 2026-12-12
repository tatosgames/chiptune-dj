import { afterEach, expect, it, vi } from 'vitest';
import { loadLoudness, loadSubsongs, rememberMeasurement, saveLoudness, saveSubsongs, trackKey } from '../src/dj/player-storage';

afterEach(() => vi.unstubAllGlobals());

it('bounds memory on restore and refreshes the most recently changed measurement without storage', () => {
  const entries = Array.from({ length: 2010 }, (_, i) => ['song-' + i, 1]);
  vi.stubGlobal('localStorage', { getItem: () => JSON.stringify(Object.fromEntries(entries)) });
  const subsongs = loadSubsongs();
  const loudness = new Map(Object.entries(loadLoudness()));
  expect(subsongs.size).toBe(500);
  expect(loudness.size).toBe(2000);
  for (const [cache, kind] of [[subsongs, 'subsongs'], [loudness, 'loudness']] as const) {
    const [oldest, second] = cache.keys();
    const size = cache.size;
    rememberMeasurement(cache, kind, oldest, 2);
    rememberMeasurement(cache, kind, 'new', 3);
    expect(cache.size).toBe(size);
    expect(cache.get(oldest)).toBe(2);
    expect(cache.has(second)).toBe(false);
  }
});

it('loads the numeric values accepted by existing player caches', () => {
  const saved = new Map([
    ['chiptune-dj.subsongs', '{"a":0,"b":255,"c":256,"d":1.5,"e":"1"}'],
    ['chiptune-dj.loudness', '{"a#0":-79.9,"a#1":9.9,"b":-80,"c":10,"d":"-30"}'],
  ]);
  vi.stubGlobal('localStorage', { getItem: (key: string) => saved.get(key) });
  expect([...loadSubsongs()]).toEqual([['a', 0], ['b', 255]]);
  expect(loadLoudness()).toEqual({ 'a#0': -79.9, 'a#1': 9.9 });
  expect(trackKey('a', 0)).toBe('a#0');
  expect(trackKey('a')).toBe('a');
});

it('keeps bounded caches in enumeration order', () => {
  const saved = new Map<string, string>();
  vi.stubGlobal('localStorage', { setItem: (key: string, value: string) => saved.set(key, value) });
  const subsongs = new Map(Array.from({ length: 501 }, (_, i) => [`song-${i}`, 0]));
  const loudness = Object.fromEntries(Array.from({ length: 2001 }, (_, i) => [`song-${i}`, -20]));
  saveSubsongs(subsongs);
  saveLoudness(loudness);
  expect(Object.keys(JSON.parse(saved.get('chiptune-dj.subsongs')!))).toEqual([...subsongs.keys()].slice(1));
  expect(Object.keys(JSON.parse(saved.get('chiptune-dj.loudness')!))).toEqual(Object.keys(loudness).slice(1));
});

it('tolerates corrupted data and inaccessible storage', () => {
  vi.stubGlobal('localStorage', { getItem: () => '{' });
  expect(loadSubsongs().size).toBe(0);
  expect(loadLoudness()).toEqual({});

  const denied = () => { throw new Error('Storage unavailable'); };
  vi.stubGlobal('localStorage', { getItem: denied, setItem: denied });
  expect(loadSubsongs().size).toBe(0);
  expect(loadLoudness()).toEqual({});
  expect(() => saveSubsongs(new Map([['a', 0]]))).not.toThrow();
  expect(() => saveLoudness({ a: -20 })).not.toThrow();
});
