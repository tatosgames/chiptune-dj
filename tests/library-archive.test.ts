import { afterEach, describe, expect, it, vi } from 'vitest';
import { LibraryArchive } from '../src/library/archive';
import { archiveBucket } from '../src/library/archive-index.mjs';

const manifest = { schemaVersion: 1, snapshot: 'fixture', counts: { tracks: 60, uniqueSongIds: 59 }, chunkSize: 256 };
const track = {
  type: 'file', id: 'song', name: 'Intro', path: 'Tracker/Demo/Intro.xm', ext: 'xm',
  sourceUrl: 'https://gifx.co/music/Tracker/Demo/Intro.xm',
};

function setup(assets: Record<string, unknown>) {
  const fetcher = vi.fn(async (url: string) => {
    const file = url.split('/').at(-1)!;
    return file in assets ? Response.json(assets[file]) : new Response(null, { status: 404 });
  });
  vi.stubGlobal('fetch', fetcher);
  return {
    fetcher, archive: new LibraryArchive(), signal: new AbortController().signal,
    paths: () => fetcher.mock.calls.map(([url]) => url.split('/').at(-1)!),
  };
}

afterEach(() => vi.unstubAllGlobals());

describe('published library archive', () => {
  it('matches an unfinished last word, prioritizes titles and groups matching aliases before paging', async () => {
    const indexes: Record<string, Record<string, number[] | string>> = {};
    for (const [key, postings] of Object.entries({
      't:green': Buffer.from([0, 1, 1]).toString('base64'), 'x:hil': [0, 1, 2],
      'n:green': [1, 2], 'y:hil': [1, 2],
    })) {
      (indexes[`search-${archiveBucket(key)}.json`] ??= {})[key] = postings;
    }
    const { archive, paths, signal } = setup({
      'manifest.json': { ...manifest, search: {
        formats: ['xm'], buckets: Object.keys(indexes).map((name) => Number(name.slice(7, -5))),
        ranked: true, aliases: true,
      } },
      ...indexes, 'aliases-0.json': [2, 1],
      'entries-0.json': [
        { ...track, id: 'folder', name: 'Intro', path: 'Green Hills/Intro.xm' },
        { ...track, name: 'Green Hill Zone', path: 'Sonic/Green Hill Zone.xm' },
        { ...track, name: 'Green Hills', path: 'Tracker/Green Hills.xm' },
      ],
    });
    const filters = { query: 'green hil', format: '', playable: false };
    const result = await archive.search(filters, 0, true, signal);
    expect(result.tracks.map(({ id }) => id)).toEqual(['chiptune:song', 'chiptune:folder']);
    expect(result).toMatchObject({
      matches: 2, pages: 1, aliases: { 'chiptune:song': [{ description: 'Tracker/Green Hills.xm' }] },
    });
    expect(paths().filter((path) => path.startsWith('entries-'))).toEqual(['entries-0.json']);
    await expect(archive.search({ ...filters, query: 'green hil ' }, 0, true, signal)).resolves.toMatchObject({ matches: 0 });
  });

  it('intersects exact-word, format and playable postings before loading track metadata', async () => {
    const indexes: Record<string, Record<string, number[] | string>> = {};
    const playable = Buffer.alloc(65);
    playable[32] = playable[64] = 2; // Entries 257 and 513.
    for (const [key, postings] of Object.entries({
      't:demo': [1, 257, 513], 't:intro': [1, 257, 769], 'f:xm': [1, 257, 513, 769],
      'p:yes': playable.toString('base64'),
    })) {
      (indexes[`search-${archiveBucket(key)}.json`] ??= {})[key] = postings;
    }
    const pageEntries = [null, { ...track, path: 'Tracker/Démo/Intro.xm' }];
    const { archive, paths, signal } = setup({
      'manifest.json': { ...manifest, search: {
        formats: ['xm'], buckets: Object.keys(indexes).map((name) => Number(name.slice(7, -5))),
      } },
      ...indexes, 'entries-1.json': pageEntries,
    });
    const filters = { query: 'Démo intro', format: 'XM', playable: true };
    const result = await archive.search(filters, 0, true, signal);
    expect(result).toMatchObject({
      matches: 1, total: 60, formats: ['xm'],
      tracks: [{ id: 'chiptune:song', playable: true, description: 'Tracker/Démo/Intro.xm' }],
    });
    expect(paths().filter((path) => path.startsWith('entries-'))).toEqual(['entries-1.json']);
    await expect(archive.search(filters, 0, false, signal)).resolves.toMatchObject({ matches: 0 });
  });

  it('browses path aliases and loads only the chunks intersecting a page', async () => {
    const first = Array(256).fill(null);
    first[250] = { type: 'directory', id: 1, name: 'Tracker', count: 60 };
    first.fill(track, 251);
    const second = Array(55).fill(track);
    second[0] = { ...track, path: 'Tracker/Demo/Intro alias.xm' };
    const { archive, paths, signal } = setup({
      'manifest.json': manifest,
      'folders-0.json': [{ path: '', start: 250, count: 61 }, { path: 'Tracker', start: 311, count: 0 }],
      'entries-0.json': first, 'entries-1.json': second,
    });

    const page = await archive.browse(0, 0, true, signal);
    expect(page.directories).toEqual([{ type: 'directory', id: 1, name: 'Tracker', count: 60 }]);
    expect(page.tracks).toHaveLength(47);
    expect(page.tracks[5]).toMatchObject({
      id: 'chiptune:song', ext: 'XM', playable: true, description: 'Tracker/Demo/Intro alias.xm',
    });
    expect(paths()).toEqual(['manifest.json', 'folders-0.json', 'entries-0.json', 'entries-1.json']);
    const last = await archive.browse(0, 1, false, signal);
    expect(last).toMatchObject({ page: 1, pages: 2, total: 60 });
    expect(last.tracks).toHaveLength(13);
    expect(last.tracks.every((item) => !item.playable)).toBe(true);
    await expect(archive.browse(1, 0, true, signal)).resolves.toMatchObject({ path: 'Tracker', tracks: [] });
    expect(paths()).toHaveLength(4);
  });

  it('reports an unavailable snapshot when a static host rewrites the manifest request', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<!doctype html>', { headers: { 'Content-Type': 'text/html' } })));
    await expect(new LibraryArchive().browse(0, 0, false, new AbortController().signal)).rejects.toMatchObject({
      code: 'NETWORK_FAILED', message: expect.stringMatching(/catalog is unavailable/i),
    });
  });
});
