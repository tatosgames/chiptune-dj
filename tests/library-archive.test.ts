import { afterEach, describe, expect, it, vi } from 'vitest';
import { LibraryArchive } from '../src/library/archive';
import { archiveBucket, MAX_ONLINE_AUDIO_BYTES } from '../src/library/archive-index.mjs';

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
  it('retries a transient entry chunk once and keeps the remaining visible candidates', async () => {
    const { fetcher, archive, signal, paths } = setup({
      'manifest.json': { ...manifest, chunks: { entries: 2, folders: 1 } },
      'entries-0.json': [track],
      'entries-1.json': [{ ...track, id: 'alternate' }],
    });
    const fixture = fetcher.getMockImplementation()!;
    let attempts = 0;
    fetcher.mockImplementation(async (url) => {
      if (url.endsWith('entries-0.json') && attempts++ === 0) return new Response(null, { status: 503 });
      return fixture(url);
    });
    const candidates = await archive.sampleMagicMix(signal);
    expect(candidates.map(({ id }) => id)).toEqual(['chiptune:song', 'chiptune:alternate']);
    expect(paths().filter((path) => path === 'entries-0.json')).toHaveLength(2);
  });

  it('samples from visible Browse collections even when the archive uses their original names', async () => {
    const entries = [
      { ...track, id: 'hidden-midi', path: 'Demo MIDI/Game/Song.mid', ext: 'mid', sourceUrl: 1 },
      { ...track, id: 'hidden-nes', path: 'Nintendo (NSFE)/Game/Song.nsfe', ext: 'nsfe', sourceUrl: 1 },
      { ...track, id: 'hidden-rip', path: 'VGM Rips/Nintendo NES/Game/Song.vgz', ext: 'vgz', sourceUrl: 1 },
      { ...track, id: 'hidden-medley', path: 'vgmusic.com MIDI/- Medleys -/Song.mid', ext: 'mid', sourceUrl: 1 },
      { ...track, id: 'hidden-nes', path: 'Tracker/Demo/Visible.xm', sourceUrl: 1 },
    ];
    const { archive, signal } = setup({
      'manifest.json': { ...manifest, chunks: { entries: 1, folders: 1 } },
      'entries-0.json': entries,
    });
    const candidates = await archive.sampleMagicMix(signal, new Set(['Demo MIDI', 'Nintendo NES', 'VGMusic Medleys']));
    expect(candidates.map(({ description }) => description)).toEqual(['Tracker/Demo/Visible.xm']);
  });

  it('keeps tracks of unknown length and excludes tracks strictly below 20 seconds', async () => {
    const bucket = archiveBucket('t:demo');
    const entries = [
      { ...track, id: 'short', duration_ms: 19_999 },
      { ...track, id: 'at-limit', duration_ms: 20_000 },
      { ...track, id: 'unknown' },
    ];
    const { archive, signal } = setup({
      'manifest.json': { ...manifest, chunks: { entries: 1, folders: 1 }, search: { buckets: [bucket], formats: ['xm'] } },
      'folders-0.json': [{ path: '', start: 0, count: entries.length }],
      'entries-0.json': entries,
      [`search-${bucket}.json`]: { 't:demo': [0, 1, 2] },
    });
    const visible = [{ id: 'chiptune:at-limit', durationMs: 20_000 }, { id: 'chiptune:unknown' }];
    await expect(archive.browse(0, 0, true, signal)).resolves.toMatchObject({ tracks: visible });
    await expect(archive.search({ query: 'demo', format: '' }, 0, true, signal)).resolves.toMatchObject({ tracks: visible });
    await expect(archive.sampleMagicMix(signal)).resolves.toMatchObject(visible);
  });

  it('omits empty and oversized files but uses an eligible alternate path for the same song', async () => {
    const bucket = archiveBucket('t:demo');
    const alternate = 'Tracker/Demo/Small.xm';
    const entries = [
      { ...track, size: MAX_ONLINE_AUDIO_BYTES + 1 },
      { ...track, id: 'empty', size: 0 },
      { ...track, path: alternate, sourceUrl: 1, size: MAX_ONLINE_AUDIO_BYTES },
      { ...track, id: 'legacy', size: null },
    ];
    const { archive, signal } = setup({
      'manifest.json': { ...manifest, chunks: { entries: 1, folders: 1 },
        search: { formats: ['xm'], buckets: [bucket], aliases: true } },
      'folders-0.json': [{ path: '', start: 0, count: entries.length }],
      'entries-0.json': entries,
      'aliases-0.json': [2, 0],
      [`search-${bucket}.json`]: { 't:demo': [0, 1, 2, 3] },
    });
    const visible = [
      { id: 'chiptune:song', description: alternate, playable: true },
      { id: 'chiptune:legacy', playable: true },
    ];
    await expect(archive.browse(0, 0, true, signal)).resolves.toMatchObject({ tracks: visible });
    await expect(archive.search({ query: 'demo', format: '' }, 0, true, signal)).resolves.toMatchObject({ tracks: visible, aliases: {} });
    await expect(archive.sampleMagicMix(signal)).resolves.toMatchObject(visible);
  });

  it('leaves formats hidden online out of Browse, search, Magic Mix and the format filter', async () => {
    const bucket = archiveBucket('t:demo');
    const n64 = (id: string, path: string) => ({ type: 'file', id, path, sourceUrl: 1 });
    const entries = [
      n64('n64', 'Nintendo 64/Demo/Title.miniusf'),
      { ...n64('n64-upper', 'Nintendo 64/Demo/Other.MINIUSF') },
      { ...n64('usf', 'Nintendo 64/Demo/Full.usf'), ext: 'usf' },
      track,
    ];
    const { archive, signal } = setup({
      'manifest.json': { ...manifest, chunks: { entries: 1, folders: 1 },
        search: { formats: ['miniusf', 'usf', 'xm'], buckets: [bucket] } },
      'folders-0.json': [{ path: '', start: 0, count: entries.length }],
      'entries-0.json': entries,
      [`search-${bucket}.json`]: { 't:demo': [0, 1, 2, 3] },
    });
    const visible = { tracks: [{ id: 'chiptune:song', playable: true }], formats: ['xm'] };
    await expect(archive.browse(0, 0, true, signal)).resolves.toMatchObject(visible);
    const found = await archive.search({ query: 'demo', format: '' }, 0, true, signal);
    expect(found).toMatchObject(visible);
    expect(found.tracks).toHaveLength(1);
    await expect(archive.sampleMagicMix(signal)).resolves.toMatchObject([{ id: 'chiptune:song' }]);
  });

  it('samples distinct playable songs across bounded entry chunks using the original paths', async () => {
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.999);
    try {
      const assets: Record<string, unknown> = {
        'manifest.json': { ...manifest, chunks: { entries: 32, folders: 1 } },
      };
      for (let chunk = 1; chunk < 32; chunk += 2) {
        assets[`entries-${chunk}.json`] = [
          { type: 'directory', id: 1, name: 'Tracker', count: 15 },
          { ...track, id: String(chunk), path: `Tracker/Mix${chunk}/Intro.xm`, sourceUrl: 1 },
          { ...track, id: 'alternate' },
          { ...track, id: 'unavailable', sourceUrl: null },
        ];
      }
      const { archive, paths, signal } = setup(assets);
      const candidates = await archive.sampleMagicMix(signal);
      expect(paths()).toEqual(['manifest.json', ...Array.from({ length: 16 }, (_, i) => `entries-${2 * i + 1}.json`)]);
      expect(candidates).toHaveLength(17);
      expect(candidates.at(-1)).toMatchObject({ id: 'chiptune:31', description: 'Tracker/Mix31/Intro.xm', playable: true });
    } finally {
      random.mockRestore();
    }
  });

  it('uses the entire extent of older catalogs without filtering by the obsolete playable bits', async () => {
    const legacy = archiveBucket('p:yes');
    const { archive, signal } = setup({
      'manifest.json': { ...manifest, search: { buckets: [legacy] } },
      [`search-${legacy}.json`]: { 'p:yes': Buffer.alloc(33).toString('base64') },
      'entries-0.json': [], 'entries-1.json': [{ ...track }],
    });
    await expect(archive.sampleMagicMix(signal)).resolves.toMatchObject([{ id: 'chiptune:song', playable: true }]);
  });

  it('merges source collections, distributes VGM and VGMusic by machine and keeps distinct versions', async () => {
    const dir = (id: number, name: string, count = 1) => ({ type: 'directory' as const, id, name, count });
    const file = (id: string, path: string, sourceUrl: string | null = null) =>
      ({ type: 'file' as const, id, path, sourceUrl });
    const listings = new Map([
      [0, { path: '', entries: [dir(1, 'Nintendo', 2), dir(2, 'Nintendo (NSFE)'), dir(3, 'VGM Rips', 3),
        dir(4, 'Famicompo'), dir(5, 'Famicompo (NSFE)'), dir(6, 'Nintendo 64'), dir(7, 'Nintendo 64 (SoundFont MIDI)'),
        dir(13, 'vgmusic.com MIDI')] }],
      [1, { path: 'Nintendo', entries: [dir(8, 'Game (1990)(Publisher)', 2)] }],
      [2, { path: 'Nintendo (NSFE)', entries: [file('nsfe', 'Nintendo (NSFE)/Game.nsfe')] }],
      [3, { path: 'VGM Rips', entries: [dir(9, 'Nintendo NES', 2), dir(10, 'Arcade'), dir(11, 'Nintendo GameBoy')] }],
      [4, { path: 'Famicompo', entries: [] }],
      [5, { path: 'Famicompo (NSFE)', entries: [] }],
      [6, { path: 'Nintendo 64', entries: [] }],
      [7, { path: 'Nintendo 64 (SoundFont MIDI)', entries: [] }],
      [8, { path: 'Nintendo/Game (1990)(Publisher)', entries: [file('shared', 'Nintendo/Game/Theme.vgz'),
        file('nsf', 'Nintendo/Game/Theme.nsf')] }],
      [9, { path: 'VGM Rips/Nintendo NES', entries: [dir(12, 'Game', 2)] }],
      [10, { path: 'VGM Rips/Arcade', entries: [file('arcade', 'VGM Rips/Arcade/Stage.vgz')] }],
      [11, { path: 'VGM Rips/Nintendo GameBoy', entries: [] }],
      [12, { path: 'VGM Rips/Nintendo NES/Game', entries: [file('shared', 'VGM Rips/Nintendo NES/Game/Theme.vgz',
        'https://gifx.co/music/VGM%20Rips/Nintendo%20NES/Game/Theme.vgz'), file('vgm', 'VGM Rips/Nintendo NES/Game/Intro.vgz')] }],
      [13, { path: 'vgmusic.com MIDI', entries: [
        dir(14, 'Nintendo NES'), dir(16, 'Nintendo Gameboy'), dir(17, 'Nintendo DS'), dir(18, '- Medleys -'),
      ] }],
      [14, { path: 'vgmusic.com MIDI/Nintendo NES', entries: [dir(15, 'Game')] }],
      [15, { path: 'vgmusic.com MIDI/Nintendo NES/Game', entries: [file('midi', 'vgmusic.com MIDI/Nintendo NES/Game/Theme.mid')] }],
      [16, { path: 'vgmusic.com MIDI/Nintendo Gameboy', entries: [] }],
      [17, { path: 'vgmusic.com MIDI/Nintendo DS', entries: [] }],
      [18, { path: 'vgmusic.com MIDI/- Medleys -', entries: [file('medley', 'vgmusic.com MIDI/- Medleys -/Medley.mid')] }],
    ]);
    const entries: unknown[] = [];
    const folders = [...listings.values()].map(({ path, entries: listing }) => {
      const start = entries.length;
      entries.push(...listing);
      return { path, start, count: listing.length };
    });
    const { archive, signal } = setup({
      'manifest.json': manifest, 'folders-0.json': folders, 'entries-0.json': entries,
    });
    const root = await archive.browse(0, 0, true, signal);
    expect(root.directories.map(({ name }) => name)).toEqual([
      'Arcade', 'Famicompo', 'Nintendo 64', 'Nintendo DS', 'Nintendo Game Boy', 'Nintendo NES', 'VGMusic Medleys',
    ]);
    expect(root.directories.find(({ name }) => name === 'Nintendo Game Boy')?.count).toBe(2);
    const nes = root.directories.find(({ name }) => name === 'Nintendo NES')!;
    const platform = await archive.browse(nes.id, 0, true, signal);
    expect(platform.tracks.map(({ id }) => id)).toEqual(['chiptune:nsfe']);
    expect(platform.directories).toHaveLength(1);
    const game = await archive.browse(platform.directories[0].id, 0, true, signal);
    expect(game.tracks.map(({ id }) => id)).toEqual(['chiptune:shared', 'chiptune:nsf', 'chiptune:vgm', 'chiptune:midi']);
    expect(game.tracks.at(-1)?.description).toBe('vgmusic.com MIDI/Nintendo NES/Game/Theme.mid');
    expect(game.tracks[0]).toMatchObject({ playable: true, description: 'VGM Rips/Nintendo NES/Game/Theme.vgz' });
    expect(game.aliases?.['chiptune:shared']).toMatchObject([{ description: 'Nintendo/Game/Theme.vgz' }]);
    // Breadcrumbs carry enough data to revisit merged folders without registration in an archive instance.
    const freshArchive = new LibraryArchive();
    await expect(freshArchive.browse(platform.directories[0].id, 0, true, signal)).resolves.toEqual(game);
    await expect(freshArchive.browse(nes.id, 0, true, signal)).resolves.toEqual(platform);
    await expect(archive.browse(10, 0, true, signal)).resolves.toMatchObject({
      tracks: [{ description: 'VGM Rips/Arcade/Stage.vgz' }],
    });
  });

  it('derives compact titles, formats and canonical sources from paths', async () => {
    const makeEntry = (path: string, sourceUrl: 1 | string | null) => ({ type: 'file', id: path, path, sourceUrl });
    const { archive, signal } = setup({
      'manifest.json': { ...manifest, schemaVersion: 2 },
      'folders-0.json': [{ path: '', start: 0, count: 5 }],
      'entries-0.json': [
        makeEntry('Été/Theme #1?.XM', 1),
        makeEntry('Été/Alternate.XM', 'https://gifx.co/music/custom.xm'),
        makeEntry('Été/.hidden', null),
        makeEntry('Été/Broken.XM', 'https://gifx.co/music/a%2Fb.xm'),
        makeEntry('Xenogears/CD 1 - 02.Stars of Tears (Opening Theme).mid', 1),
      ],
    });
    const result = await archive.browse(0, 0, true, signal);
    expect(result.tracks).toMatchObject([
      { name: 'Theme #1?', ext: 'XM', playable: true },
      { name: 'Alternate', ext: 'XM', playable: true },
      { name: '.hidden', ext: '', playable: false },
      { name: 'Broken', ext: 'XM', playable: false },
      { name: 'Stars of Tears (Opening Theme)', discNumber: 1, trackNumber: 2,
        description: 'Xenogears/CD 1 - 02.Stars of Tears (Opening Theme).mid', ext: 'MID', playable: true },
    ]);
  });

  it('uses clean titles across search pages and leaves original paths and folder sequence intact', async () => {
    const makeEntry = (path: string) => ({ type: 'file', id: path, path, sourceUrl: 1 });
    const entries = [
      makeEntry('Nintendo Game Boy Advance/Demo/01 - Zebra.minigsf'),
      makeEntry('Nintendo Game Boy Advance/Demo/02 BGM #02.minigsf'),
      makeEntry('Nintendo Game Boy Advance/Demo/99 Luftballons.minigsf'),
      ...Array.from({ length: 48 }, (_, index) => makeEntry(`Other/Alpha ${index + 1}.minigsf`)),
    ];
    const indexes: Record<string, Record<string, number[]>> = {};
    for (const [key, postings] of Object.entries({
      'f:minigsf': entries.map((_, index) => index),
      't:demo': [0, 3], 'n:demo': [0],
    })) {
      (indexes[`search-${archiveBucket(key)}.json`] ??= {})[key] = postings;
    }
    const order = Buffer.alloc(entries.length * 4);
    [50, 49, 0, ...Array.from({ length: 48 }, (_, index) => index + 1)].forEach((rank, index) =>
      order.writeUInt32LE(rank, index * 4));
    const { archive, paths, signal } = setup({
      'manifest.json': { ...manifest, search: {
        formats: ['minigsf'], titleOrder: true, ranked: true,
        buckets: Object.keys(indexes).map((name) => Number(name.slice(7, -5))),
      } },
      'folders-0.json': [{ path: '', start: 0, count: 3 }],
      'entries-0.json': entries,
      'title-order-v1.json': order.toString('base64'),
      'title-prefixes-v1.json': Buffer.from([1]).toString('base64'),
      ...indexes,
    });
    const folder = await archive.browse(0, 0, true, signal);
    expect(folder.tracks.map(({ name }) => name)).toEqual(['Zebra', 'Demo — BGM #02', '99 Luftballons']);
    expect(paths()).not.toContain('title-order-v1.json');
    const filters = { query: '', format: 'minigsf' };
    const first = await archive.search(filters, 0, true, signal);
    const last = await archive.search(filters, 1, true, signal);
    expect(first.tracks.slice(0, 3).map(({ name }) => name)).toEqual(['99 Luftballons', 'Alpha 1', 'Alpha 2']);
    expect(last.tracks.map(({ name }) => name)).toEqual(['Alpha 48', 'Demo — BGM #02', 'Zebra']);
    expect(last.tracks[1]).toMatchObject({ game: 'Demo', description: entries[1].path, playable: true });
    expect(last.tracks[2]).toMatchObject({ id: `chiptune:${entries[0].id}`, description: entries[0].path });
    const ranked = await archive.search({ ...filters, query: 'demo ' }, 0, true, signal);
    expect(ranked.tracks.map(({ name }) => name)).toEqual(['Zebra', 'Alpha 1']);
    expect(paths().filter((name) => name === 'title-order-v1.json')).toHaveLength(1);
  });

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
    const filters = { query: 'green hil', format: '' };
    const result = await archive.search(filters, 0, true, signal);
    expect(result.tracks.map(({ id }) => id)).toEqual(['chiptune:song', 'chiptune:folder']);
    expect(result).toMatchObject({
      matches: 2, pages: 1, aliases: { 'chiptune:song': [{ description: 'Tracker/Green Hills.xm' }] },
    });
    expect(paths().filter((path) => path.startsWith('entries-'))).toEqual(['entries-0.json']);
    await expect(archive.search({ ...filters, query: 'green hil ' }, 0, true, signal)).resolves.toMatchObject({ matches: 0 });
  });

  it('loads search indexes in parallel and reuses their decoded ordering and aliases', async () => {
    const bucket = archiveBucket('t:demo');
    const order = Buffer.alloc(12);
    [2, 1, 0].forEach((rank, index) => order.writeUInt32LE(rank, index * 4));
    const { archive, paths, fetcher, signal } = setup({
      'manifest.json': { ...manifest, search: { formats: ['xm'], buckets: [bucket], aliases: true, titleOrder: true } },
      [`search-${bucket}.json`]: { 't:demo': [0, 1, 2] },
      'title-order-v1.json': order.toString('base64'),
      'title-prefixes-v1.json': '',
      'aliases-0.json': [2, 0],
      'entries-0.json': [{ ...track, path: 'Tracker/Demo/Alternate.xm' }, { ...track, id: 'other' }, track],
    });
    const fetch = fetcher.getMockImplementation()!;
    let release!: () => void;
    const delayed = new Promise<void>((resolve) => { release = resolve; });
    fetcher.mockImplementation(async (url) => {
      if (url.endsWith('title-order-v1.json')) await delayed;
      return fetch(url);
    });
    const result = archive.search({ query: 'demo', format: '' }, 0, true, signal);
    try {
      await vi.waitFor(() => expect(paths()).toContain('aliases-0.json'));
    } finally {
      release();
    }
    const first = await result;
    expect(first.tracks.map(({ id }) => id)).toEqual(['chiptune:song', 'chiptune:other']);
    expect(first.aliases?.['chiptune:song']?.map(({ description }) => description)).toEqual(['Tracker/Demo/Alternate.xm']);
    await expect(archive.search({ query: 'Demo', format: '' }, 0, true, signal)).resolves.toEqual(first);
    expect(paths().filter((file) => file === 'aliases-0.json' || file === 'title-order-v1.json'))
      .toEqual(['title-order-v1.json', 'aliases-0.json']);
  });

  it('intersects exact-word and format postings without dropping matches missing from the legacy playable index', async () => {
    const indexes: Record<string, Record<string, number[] | string>> = {};
    const playable = Buffer.alloc(65);
    playable[32] = playable[64] = 2; // Entries 257 and 513.
    for (const [key, postings] of Object.entries({
      't:demo': [1, 257, 513], 't:intro': [1, 257, 769], 'f:xm': [1, 257, 513, 769],
      'p:yes': playable.toString('base64'),
    })) {
      (indexes[`search-${archiveBucket(key)}.json`] ??= {})[key] = postings;
    }
    const beforePlayable = { ...track, id: 'legacy', path: 'Tracker/Démo/Intro alias.xm' };
    const current = { ...track, path: 'Tracker/Démo/Intro.xm' };
    const { archive, paths, signal } = setup({
      'manifest.json': { ...manifest, search: {
        formats: ['xm'], buckets: Object.keys(indexes).map((name) => Number(name.slice(7, -5))),
      } },
      ...indexes, 'entries-0.json': [null, beforePlayable], 'entries-1.json': [null, current],
    });
    const filters = { query: 'Démo intro', format: 'XM' };
    const result = await archive.search(filters, 0, true, signal);
    expect(result).toMatchObject({
      matches: 2, total: 60, formats: ['xm'],
      tracks: [
        { id: 'chiptune:legacy', playable: true, description: beforePlayable.path },
        { id: 'chiptune:song', playable: true, description: current.path },
      ],
    });
    expect(paths().filter((path) => path.startsWith('entries-'))).toEqual(['entries-0.json', 'entries-1.json']);
    expect(paths()).not.toContain(`search-${archiveBucket('p:yes')}.json`);
    const offline = await archive.search(filters, 0, false, signal);
    expect(offline.matches).toBe(2);
    expect(offline.tracks.every((item) => !item.playable)).toBe(true);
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
