import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { exportArchive } from './export-chiptune-archive.mjs';
import { run } from './import-chiptune-catalog.mjs';
import { MAX_ONLINE_AUDIO_BYTES, archiveBucket, archivePlayableSource, archiveTerms } from '../src/library/archive-index.mjs';

const directory = (path, count) => ({ path, count, type: 'directory' });
const track = (path, songId) => ({
  path, songId, type: 'file', size: 12, idx: 4, mtime: 1700000000, href: 'https://example.test/a.vgz',
});
const readJson = async (path) => JSON.parse(await readFile(path, 'utf8'));

async function fixture(t, listings, total, unique) {
  const input = await mkdtemp(join(tmpdir(), 'chiptune-archive-test-'));
  t.after(() => rm(input, { recursive: true, force: true }));
  const output = join(input, 'published');
  await run(['--out', input, '--interval-ms', '0'], {
    log: () => {},
    fetcher: async (url) => {
      if (url.pathname === '/api/total') return Response.json({ total, unique });
      assert.equal(url.pathname, '/api/browse');
      const path = url.searchParams.get('path');
      assert.ok(listings.has(path), path);
      return Response.json(listings.get(path));
    },
  });
  return { input, output };
}

test('exports contiguous folder spans, multiple chunks, all aliases and original metadata', async (t) => {
  const a = 'A 🎵';
  const paths = Array.from({ length: 270 }, (_, i) => track(`${a}/${String(i).padStart(3, '0')}.VGZ`, `id-${i}`));
  const empty = Array.from({ length: 256 }, (_, i) => `Empty ${String(i).padStart(3, '0')}`);
  const listings = new Map([
    ['', [directory(a, 271), ...empty.map((path) => directory(path, 0)), directory('Z', 1)]],
    [a, [directory(`${a}/sub`, 1), ...paths]],
    [`${a}/sub`, [track(`${a}/sub/final.xm`, 'nested')]],
    ...empty.map((path) => [path, []]),
    ['Z', [track('Z/no-extension', 'id-0')]],
  ]);
  const { input, output } = await fixture(t, listings, 272, 271);
  const { tracks, ...proof } = await readJson(join(input, 'catalog.json'));
  await writeFile(join(input, 'verified.json'), JSON.stringify(proof));
  await rm(join(input, 'catalog.json'));
  const manifest = await exportArchive(input, output);
  const { search, ...manifestInfo } = manifest;
  assert.deepEqual(manifestInfo, {
    schemaVersion: 2, snapshot: manifest.snapshot, chunkSize: 256, counts: { tracks: 272, uniqueSongIds: 271 },
    chunks: { entries: 3, folders: 2 },
  });
  assert.deepEqual(search.formats, ['vgz', 'xm']);
  assert.match(manifest.snapshot, /^[a-f0-9]{24}$/);
  assert.deepEqual(await readJson(join(output, 'manifest.json')), manifest);
  const chunks = join(output, manifest.snapshot);
  const folders = (await Promise.all([0, 1].map((i) => readJson(join(chunks, `folders-${i}.json`))))).flat();
  const entries = (await Promise.all([0, 1, 2].map((i) => readJson(join(chunks, `entries-${i}.json`))))).flat();
  const root = folders[0];
  assert.deepEqual(root, { path: '', start: 0, count: 258 });
  assert.equal(entries[0].name, a);
  assert.equal(entries[root.count - 1].name, 'Z');
  const { start, count } = folders[entries[0].id];
  assert.equal(count, 271);
  assert.deepEqual(entries[start], { type: 'directory', id: 2, name: 'sub', count: 1 });
  assert.equal(entries[start + count - 1].path, `${a}/269.VGZ`);
  assert.deepEqual(entries[start + 1], {
    type: 'file', id: 'id-0', path: `${a}/000.VGZ`,
    size: 12, mtime: 1700000000, position: 4, sourceUrl: 'https://example.test/a.vgz',
  });
  assert.deepEqual(entries.filter((entry) => entry.type === 'file').map(({ path }) => path).sort(),
    tracks.map(({ path }) => path).sort());
  assert.deepEqual(entries.filter((entry) => entry.id === 'id-0').map(({ path }) => path),
    [`${a}/000.VGZ`, 'Z/no-extension']);
  const formatPostings = await readJson(join(chunks, `search-${archiveBucket('f:vgz')}.json`));
  assert.equal(typeof formatPostings['f:vgz'], 'string');
  assert.deepEqual(Buffer.from(formatPostings['f:vgz'], 'base64').subarray(0, 4), Buffer.from([131, 2, 1, 1]));
  assert.deepEqual(await exportArchive(input, output), manifest);
  assert.deepEqual((await readdir(output)).sort(), [manifest.snapshot, 'manifest.json'].sort());
});

test('indexes normalized title and folder words, formats and compatible source paths', async (t) => {
  const base = 'https://gifx.co/music/';
  const catalog = [
    { ...track('Été/été Sonic 2.xm', 'abc'), href: `${base}summer%20sonic.xm` },
    { ...track('Été/Sonic Beta.xm', 'abc'), href: `${base}a%2Fb.xm` },
    { ...track('Été/Sonic 2.spc', 'def'), href: `${base}sonic.spc?test=yes` },
    { ...track('Été/海賊.bin', 'def'), href: `${base}track.bin` },
  ];
  const { input, output } = await fixture(t, new Map([
    ['', [directory('Été', 4)]], ['Été', catalog],
  ]), 4, 2);
  const manifest = await exportArchive(input, output);
  const chunks = join(output, manifest.snapshot);
  const entries = await readJson(join(chunks, 'entries-0.json'));
  const indexed = async (key) => {
    const bucket = archiveBucket(key);
    if (!manifest.search.buckets.includes(bucket)) return [];
    const values = (await readJson(join(chunks, `search-${bucket}.json`)))[key] ?? [];
    assert.deepEqual(values, [...new Set(values)].sort((a, b) => a - b));
    return values.map((i) => entries[i].path);
  };
  const indexPaths = catalog.map(({ path }) => path).sort();
  assert.deepEqual(manifest.search.formats, ['bin', 'spc', 'xm']);
  assert.deepEqual(archiveTerms('  ÉTé, été!Ｓｏｎｉｃ　２  '), ['ete', 'sonic', '2']);
  assert.deepEqual(await indexed('t:ete'), indexPaths);
  assert.deepEqual(await indexed('t:sonic'), indexPaths.filter((path) => path.includes('Sonic')));
  assert.deepEqual(await indexed('x:son'), indexPaths.filter((path) => path.includes('Sonic')));
  assert.deepEqual(await indexed('n:ete'), [catalog[0].path]);
  assert.deepEqual(await indexed('y:son'), indexPaths.filter((path) => path.includes('Sonic')));
  assert.deepEqual(await indexed('t:海賊'), [catalog[3].path]);
  assert.deepEqual(await indexed('f:xm'), indexPaths.filter((path) => path.endsWith('.xm')));
  const playableBucket = archiveBucket('p:yes');
  assert.ok(manifest.search.buckets.includes(playableBucket));
  const { 'p:yes': encodedPlayable } = await readJson(join(chunks, `search-${playableBucket}.json`));
  assert.equal(typeof encodedPlayable, 'string');
  const playable = Buffer.from(encodedPlayable, 'base64');
  const playableEntries = entries.filter((_, i) => playable[Math.floor(i / 8)] & (1 << (i % 8)));
  assert.deepEqual(playableEntries.map(({ path }) => path), [catalog[0].path]);
  assert.deepEqual(await indexed('t:absent'), []);
  const aliasPairs = await readJson(join(chunks, 'aliases-0.json'));
  assert.ok(manifest.search.aliases);
  assert.deepEqual(aliasPairs, [3, 2, 4, 1]);
  assert.equal(archivePlayableSource(catalog[0].href, null), undefined);
});

test('excludes only oversized paths and rebuilds counts and postings for retained aliases', async (t) => {
  const music = 'Music';
  const album = 'Music/Album';
  const within = { ...track('Music/Boundary.xm', 'shared'), size: MAX_ONLINE_AUDIO_BYTES };
  const noSize = { ...track('Music/Album/Unknown.xm', 'shared'), size: null };
  const zero = { ...track('Music/Album/Zero.xm', 'zero'), size: 0 };
  const oversized = (path, id) => ({ ...track(path, id), size: MAX_ONLINE_AUDIO_BYTES + 1 });
  const { input, output } = await fixture(t, new Map([
    ['', [directory(music, 5), oversized('OversizedRoot.mod', 'root')]],
    [music, [directory(album, 3), oversized('Music/AliasTooLarge.mod', 'shared'), within]],
    [album, [oversized('Music/Album/AlbumTooLarge.it', 'excluded'), noSize, zero]],
  ]), 6, 4);
  const manifest = await exportArchive(input, output);
  assert.deepEqual(manifest.counts, { tracks: 3, uniqueSongIds: 2 });
  assert.deepEqual(manifest.search.formats, ['xm']);
  const chunks = join(output, manifest.snapshot);
  const folders = await readJson(join(chunks, 'folders-0.json'));
  const entries = await readJson(join(chunks, 'entries-0.json'));
  assert.deepEqual(folders, [
    { path: '', start: 0, count: 1 },
    { path: music, start: 1, count: 2 },
    { path: album, start: 3, count: 2 },
  ]);
  assert.deepEqual(entries.filter(({ type }) => type === 'directory').map(({ count }) => count), [3, 2]);
  assert.deepEqual(entries.filter(({ type }) => type === 'file').map(({ path, size, position }) => [path, size, position]),
    [within, noSize, zero].map(({ path, size, idx }) => [path, size, idx]));
  const formatPostings = await readJson(join(chunks, `search-${archiveBucket('f:xm')}.json`));
  assert.deepEqual(formatPostings['f:xm'], [2, 3, 4]);
  assert.deepEqual(await readJson(join(chunks, 'aliases-0.json')), [3, 2]);
  assert.deepEqual((await readJson(join(input, 'verified.json'))).counts, { tracks: 6, uniqueSongIds: 4 });
});

test('leaves out formats hidden online and the folders they empty, keeping folders empty in the source', async (t) => {
  const n64 = 'Nintendo 64';
  const game = 'Nintendo 64/Game';
  const mixed = 'Mixed';
  const { input, output } = await fixture(t, new Map([
    ['', [directory(n64, 2), directory(mixed, 2), directory('Empty', 0)]],
    [n64, [directory(game, 2)]],
    [game, [track('Nintendo 64/Game/01.miniusf', 'a'), track('Nintendo 64/Game/02.MINIUSF', 'b')]],
    [mixed, [track('Mixed/Hidden.usf', 'c'), track('Mixed/Kept.xm', 'd')]],
    ['Empty', []],
  ]), 4, 4);
  const manifest = await exportArchive(input, output);
  assert.deepEqual(manifest.counts, { tracks: 1, uniqueSongIds: 1 });
  assert.deepEqual(manifest.search.formats, ['xm']);
  const entries = await readJson(join(output, manifest.snapshot, 'entries-0.json'));
  assert.deepEqual(entries.filter(({ type }) => type === 'directory').map(({ name, count }) => [name, count]),
    [['Empty', 0], [mixed, 1]]);
  assert.deepEqual(entries.filter(({ type }) => type === 'file').map(({ path }) => path), ['Mixed/Kept.xm']);
});

test('accepts a legacy completed checkpoint and rejects pending directories even with a proof', async (t) => {
  const { input, output } = await fixture(t, new Map([
    ['', [directory('Music', 1)]], ['Music', [track('Music/First.vgz', 'abc')]],
  ]), 1, 1);
  await rm(join(input, 'verified.json'), { force: true });
  assert.equal((await exportArchive(input, output)).counts.tracks, 1);
  const db = new DatabaseSync(join(input, 'catalog.sqlite'));
  db.exec("UPDATE directories SET scanned = 0 WHERE path = 'Music'");
  db.close();
  const pending = join(input, 'pending');
  await assert.rejects(exportArchive(input, pending), /unscanned folder: Music/);
  await assert.rejects(readFile(join(pending, 'manifest.json')), { code: 'ENOENT' });
});
