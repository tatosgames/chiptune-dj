import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fetchPublishedArchive } from './fetch-published-archive.mjs';

const SNAPSHOT = 'a'.repeat(24);

/**
 * A published site serving `files`; other paths answer 404, or 403 with the Worker's refusal when `worker` is set (as
 * the live site does); `html` paths answer the app page and `blocked` paths a 403 from something else.
 */
async function site(files, { html = [], worker = false, blocked = [] } = {}) {
  const server = createServer((req, res) => {
    const path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if (html.includes(path)) return res.writeHead(200, { 'content-type': 'text/html' }).end('<!DOCTYPE html>');
    if (blocked.includes(path)) return res.writeHead(403).end('Access denied');
    if (!(path in files)) return worker ? res.writeHead(403).end('{"error":"Origin not allowed"}') : res.writeHead(404).end();
    res.writeHead(200).end(files[path]);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
}

function archive(entryChunks, tracks = entryChunks * 256) {
  const base = `/catalog/chiptune-app/${SNAPSHOT}`;
  const files = {
    '/catalog/chiptune-app/manifest.json': JSON.stringify({ schemaVersion: 1, snapshot: SNAPSHOT, counts: { tracks }, chunkSize: 256,
      search: { buckets: [3, 7], aliases: true } }),
    [`${base}/folders-0.json`]: '[]', [`${base}/folders-1.json`]: '[]',
    [`${base}/search-3.json`]: '{}', [`${base}/search-7.json`]: '{}', [`${base}/aliases-0.json`]: '[]',
  };
  for (let i = 0; i < entryChunks; i++) files[`${base}/entries-${i}.json`] = `[${i}]`;
  return files;
}

test('copies the whole published archive, byte for byte', async () => {
  const files = archive(40);
  const s = await site(files);
  const dist = await mkdtemp(join(tmpdir(), 'archive-'));
  try {
    const result = await fetchPublishedArchive(s.url, dist);
    assert.deepEqual({ ...result, bytes: undefined }, { snapshot: SNAPSHOT, entries: 40, folders: 2, search: 2, bytes: undefined });
    const copied = await readdir(join(dist, 'catalog/chiptune-app', SNAPSHOT));
    assert.equal(copied.length, 40 + 2 + 2 + 1);
    for (const [path, body] of Object.entries(files)) assert.equal(await readFile(join(dist, path), 'utf8'), body);
  } finally {
    await s.close();
    await rm(dist, { recursive: true, force: true });
  }
});

test('copies compact archives and rejects a missing chunk declared by the manifest', async (t) => {
  const files = archive(2);
  const manifestPath = '/catalog/chiptune-app/manifest.json';
  files[manifestPath] = JSON.stringify({ ...JSON.parse(files[manifestPath]), schemaVersion: 2,
    chunks: { entries: 2, folders: 2 } });
  const live = await site(files, { worker: true });
  const dist = await mkdtemp(join(tmpdir(), 'archive-'));
  t.after(() => live.close());
  t.after(() => rm(dist, { recursive: true, force: true }));
  assert.equal((await fetchPublishedArchive(live.url, dist)).entries, 2);
  delete files[`/catalog/chiptune-app/${SNAPSHOT}/entries-1.json`];
  await assert.rejects(fetchPublishedArchive(live.url, dist), /entries-1\.json: HTTP 403/);
});

test('refuses an incomplete archive so the live site is left as it is', async () => {
  const files = archive(10, 40 * 256); // the manifest counts more tracks than the entries hold
  const s = await site(files);
  const dist = await mkdtemp(join(tmpdir(), 'archive-'));
  try {
    await assert.rejects(fetchPublishedArchive(s.url, dist), /Incomplete archive/);
    await assert.rejects(readFile(join(dist, 'catalog/chiptune-app/manifest.json')));
  } finally {
    await s.close();
    await rm(dist, { recursive: true, force: true });
  }
});

test('a site that never published an archive deploys without one', async () => {
  for (const options of [{}, { worker: true }, { html: ['/catalog/chiptune-app/manifest.json'] }]) {
    const s = await site({}, options);
    const dist = await mkdtemp(join(tmpdir(), 'archive-'));
    try {
      assert.deepEqual(await fetchPublishedArchive(s.url, dist), { snapshot: null });
      assert.deepEqual(await readdir(dist), []);
    } finally {
      await s.close();
      await rm(dist, { recursive: true, force: true });
    }
  }
});

test('a manifest blocked by something other than the Worker stops the deploy', async () => {
  const s = await site(archive(4), { blocked: ['/catalog/chiptune-app/manifest.json'] });
  try {
    await assert.rejects(fetchPublishedArchive(s.url, tmpdir()), /HTTP 403/);
  } finally {
    await s.close();
  }
});

test('an archive data file answered with the app page is an error', async () => {
  const files = archive(4);
  const s = await site(files, { html: [`/catalog/chiptune-app/${SNAPSHOT}/search-7.json`] });
  const dist = await mkdtemp(join(tmpdir(), 'archive-'));
  try {
    await assert.rejects(fetchPublishedArchive(s.url, dist), /HTML/);
  } finally {
    await s.close();
    await rm(dist, { recursive: true, force: true });
  }
});
