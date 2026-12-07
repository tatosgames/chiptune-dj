import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { exportArchive } from './export-chiptune-archive.mjs';
import { run } from './import-chiptune-catalog.mjs';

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
  assert.deepEqual(manifest, {
    schemaVersion: 1, snapshot: manifest.snapshot, chunkSize: 256, counts: { tracks: 272, uniqueSongIds: 271 },
  });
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
  assert.equal(entries[start + count - 1].name, '269');
  assert.deepEqual(entries[start + 1], {
    type: 'file', id: 'id-0', path: `${a}/000.VGZ`, name: '000', ext: 'vgz',
    size: 12, mtime: 1700000000, position: 4, sourceUrl: 'https://example.test/a.vgz',
  });
  assert.deepEqual(entries.filter((entry) => entry.type === 'file').map(({ path }) => path).sort(),
    tracks.map(({ path }) => path).sort());
  assert.deepEqual(entries.filter((entry) => entry.id === 'id-0').map(({ path }) => path),
    [`${a}/000.VGZ`, 'Z/no-extension']);
  assert.deepEqual(await exportArchive(input, output), manifest);
  assert.deepEqual((await readdir(output)).sort(), [manifest.snapshot, 'manifest.json'].sort());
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
