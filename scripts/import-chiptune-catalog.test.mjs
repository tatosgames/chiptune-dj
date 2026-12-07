import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { run } from './import-chiptune-catalog.mjs';

const directory = (path, count) => ({ path, count, type: 'directory' });
const track = (path, songId) => ({
  path, songId, type: 'file', size: 12, idx: 0, mtime: 1700000000, href: 'https://example.test/only-metadata.vgz',
});

test('resumes a full import and retains alternate paths for duplicate song IDs', async (t) => {
  const out = await mkdtemp(join(tmpdir(), 'chiptune-import-'));
  t.after(() => rm(out, { recursive: true, force: true }));
  const calls = [];
  const listings = new Map([
    ['', [directory('A #', 2), directory('B', 1)]],
    ['A #', [track('A #/First.vgz', 'abc'), track('A #/Other.mod', 'def')]],
    ['B', [track('B/Alias.vgz', 'abc')]],
  ]);
  const options = {
    log: () => {},
    async fetcher(url) {
      assert.equal(url.origin, 'https://chiptune.app');
      const path = url.searchParams.get('path');
      calls.push(path);
      if (url.pathname === '/api/total') return Response.json({ total: 3, unique: 2 });
      assert.equal(url.pathname, '/api/browse');
      assert.ok(listings.has(path));
      return Response.json(listings.get(path));
    },
  };
  const args = ['--out', out, '--interval-ms', '0'];
  await run([...args, '--max-directories', '1'], options);
  assert.deepEqual(calls, [null, '']);
  await assert.rejects(readFile(join(out, 'catalog.json')), { code: 'ENOENT' });
  await run([...args, '--status'], { ...options, log: (data) => assert.equal(JSON.parse(data).pending, 2) });
  assert.deepEqual(calls, [null, '']);
  await run(args, options);
  assert.deepEqual(calls, [null, '', 'A #', 'B', null]);
  const exported = JSON.parse(await readFile(join(out, 'catalog.json'), 'utf8'));
  assert.deepEqual(exported.counts, { tracks: 3, uniqueSongIds: 2 });
  assert.deepEqual(exported.tracks.filter(({ id }) => id === 'abc').map(({ path }) => path), ['A #/First.vgz', 'B/Alias.vgz']);
  assert.equal(exported.tracks[0].page, 'https://chiptune.app/?play=abc');
  assert.equal(exported.tracks[0].ext, 'vgz');
});

test('leaves a truncated listing pending and does not export a partial file', async (t) => {
  const out = await mkdtemp(join(tmpdir(), 'chiptune-incomplete-'));
  t.after(() => rm(out, { recursive: true, force: true }));
  const args = ['--out', out, '--interval-ms', '0'];
  const options = {
    log: () => {},
    fetcher: async (url) => Response.json(url.pathname === '/api/total' ? { total: 2, unique: 2 } : [track('Only.mid', 'abc')]),
  };
  await assert.rejects(run(args, options), /expected 2, got 1/);
  await assert.rejects(readFile(join(out, 'catalog.json')), { code: 'ENOENT' });
  await run([...args, '--status'], { ...options, log: (data) => assert.equal(JSON.parse(data).pending, 1) });
});
