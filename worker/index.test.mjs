import assert from 'node:assert/strict';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { createWorker } from './index.ts';

const ORIGIN = 'https://example.test';
const SECOND_ORIGIN = 'http://localhost:5173';
const SOURCE = 'https://gifx.co/music/Game%20MIDI/Sonic/Sonicboom.mid';
const NOW = 1750000000000;
const midi = Uint8Array.from([77, 84, 104, 100, 0, 0, 0, 6, 0, 0, 0, 1, 0, 96]);
const allow = { limit: async () => ({ success: true }) };
const sample = { song_id: 'zGhsTVqj', file: 'Game MIDI/Sonic/Sonicboom.mid', href: SOURCE };

function harness(audio = () => new Response(midi), items = [sample], browsePadding = 0, browseResponse) {
  const calls = [];
  let time = NOW;
  const env = {
    ALLOWED_ORIGINS: `${ORIGIN},${SECOND_ORIGIN}`,
    AUDIO_TICKET_SECRET: 'example-test-only-ticket-secret-that-is-long-enough',
    SEARCH_LIMIT: allow,
    AUDIO_LIMIT: allow,
  };
  const worker = createWorker(async (input, options) => {
    const url = new URL(input);
    calls.push({ url, options });
    if (url.hostname === 'chiptune.app') {
      if (url.pathname === '/api/browse') {
        const rows = items.map((item) => ({
          type: 'file', path: item.file, songId: item.song_id, href: item.href, size: item.size,
        }));
        if (browseResponse) return browseResponse(rows);
        return browsePadding ? new Response(JSON.stringify(rows) + ' '.repeat(browsePadding)) : Response.json(rows);
      }
      return Response.json({ items, total: items.length });
    }
    assert.ok(items.some((item) => item.href === url.href));
    return audio();
  }, () => time);
  return {
    calls,
    env,
    advance(ms) { time += ms; },
    get(path, { origin = ORIGIN, headers, context, ...init } = {}) {
      return worker.fetch(new Request(`https://test.workers.dev${path}`, { ...init, headers: headers ?? { Origin: origin } }), env, context);
    },
  };
}

async function firstTicket(worker) {
  const reply = await worker.get('/search?q=Sonic');
  const { items } = await reply.json();
  return items[0].ticket;
}

test('the production API supports same-origin search and audio without a CORS allowlist', async () => {
  const worker = harness();
  delete worker.env.ALLOWED_ORIGINS;
  const request = { headers: { 'Sec-Fetch-Site': 'same-origin' } };
  const response = await worker.get('/api/search?q=Sonic', request);
  assert.equal(response.status, 200);
  const { items: [{ ticket }] } = await response.json();
  const audio = await worker.get(`/api/audio?ticket=${encodeURIComponent(ticket)}`, request);
  assert.equal(audio.status, 200);
  assert.deepEqual(new Uint8Array(await audio.arrayBuffer()), midi);
  assert.equal((await worker.get('/api/search?q=Sonic', { origin: SECOND_ORIGIN })).status, 403);
});

test('search normalizes catalog items, deduplicates IDs, and only signs compatible approved URLs', async () => {
  const worker = harness(undefined, [
    { ...sample, file: 'External listing/Sonicboom.mid', href: 'https://modland.com/pub/modules/Sonicboom.mid' },
    sample,
    { ...sample, file: 'Another listing/Sonicboom.mid' },
    { ...sample, song_id: 'console', file: 'Sonic.vgz', href: 'https://gifx.co/music/Sonic.vgz' },
    { ...sample, song_id: 'external', href: 'https://modland.com/pub/modules/Sonicboom.mid' },
    { ...sample, song_id: 'wrong-origin', href: 'https://gifx.co.example/music/Sonicboom.mid' },
    { ...sample, song_id: 'wrong-path', href: 'https://gifx.co/private/Sonicboom.mid' },
    { ...sample, song_id: 'wrong-extension', href: 'https://gifx.co/music/Sonicboom.exe' },
    { ...sample, song_id: 'encoded-separator', href: 'https://gifx.co/music/folder%2FSonicboom.mid' },
    { ...sample, song_id: '../not-an-id' },
  ]);
  const response = await worker.get('/search?q=%20Sonic%20%20CD%20%26%20friends%20');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Access-Control-Allow-Origin'), ORIGIN);
  const { items, total } = await response.json();
  assert.equal(worker.calls[0].url.origin, 'https://chiptune.app');
  assert.equal(worker.calls[0].url.pathname, '/api/search');
  assert.equal(worker.calls[0].url.searchParams.get('query'), 'Sonic CD friends');
  assert.equal(worker.calls[0].url.searchParams.get('limit'), '30');
  assert.equal(worker.calls[0].options.redirect, 'manual');
  assert.equal(total, 10);
  assert.equal(items.length, 7);
  const [{ ticket, ...first }] = items;
  assert.ok(ticket);
  assert.deepEqual(first, {
    id: 'zGhsTVqj', name: 'Sonicboom.mid', file: sample.file, ext: 'MID', page: 'https://chiptune.app/?play=zGhsTVqj',
  });
  assert.ok(items.find(({ id }) => id === 'console').ticket);
  assert.ok(items.slice(1).filter(({ id }) => id !== 'console').every((item) => !item.ticket));
});

test('downloads a signed, origin-bound track and blocks altered, expired or cross-origin tickets', async () => {
  const worker = harness();
  const ticket = await firstTicket(worker);
  const path = `/audio?ticket=${encodeURIComponent(ticket)}`;
  const response = await worker.get(path);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Content-Type'), 'application/octet-stream');
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), midi);
  assert.equal(worker.calls[1].options.redirect, 'manual');
  assert.equal((await worker.get(path, { origin: SECOND_ORIGIN })).status, 400);
  const invalid = ticket.replace(/^./, ticket.startsWith('A') ? 'B' : 'A');
  assert.equal((await worker.get(`/audio?ticket=${invalid}`)).status, 400);
  worker.advance(15 * 60 * 1000);
  assert.equal((await worker.get(path)).status, 410);
  assert.equal(worker.calls.length, 2);
});

test('downloads a console track signed by the Worker', async () => {
  const song = { song_id: 'console', file: 'Sonic.vgz', href: 'https://gifx.co/music/Sonic.vgz' };
  const vgz = gzipSync(Buffer.from('Vgm '));
  const worker = harness(() => new Response(vgz), [song]);
  const ticket = await firstTicket(worker);
  assert.ok(ticket);
  const response = await worker.get(`/audio?ticket=${encodeURIComponent(ticket)}`);
  assert.equal(response.status, 200);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), vgz);
});

test('refreshes a ticket using the exact catalog path and ID even when a title search is ambiguous', async () => {
  const worker = harness();
  const path = `/track?id=${sample.song_id}&path=${encodeURIComponent(sample.file)}`;
  const response = await worker.get(path);
  assert.equal(response.status, 200);
  const track = await response.json();
  assert.equal(track.file, sample.file);
  assert.ok(track.ticket);
  assert.equal(worker.calls[0].url.pathname, '/api/browse');
  assert.equal(worker.calls[0].url.searchParams.get('path'), 'Game MIDI/Sonic');
  assert.equal((await worker.get(path.replace(sample.song_id, 'wrong-id'))).status, 404);
  assert.equal((await worker.get('/track?id=unknown&path=../private.mid')).status, 400);
});

test('refreshes an audio ticket from a large catalog directory', async () => {
  const worker = harness(undefined, [sample], 1_129_845);
  const path = `/track?id=${sample.song_id}&path=${encodeURIComponent(sample.file)}`;
  const response = await worker.get(path);
  assert.equal(response.status, 200);
  const { id, file, ticket } = await response.json();
  assert.equal(id, sample.song_id);
  assert.equal(file, sample.file);
  const audio = await worker.get(`/audio?ticket=${encodeURIComponent(ticket)}`);
  assert.equal(audio.status, 200);
  assert.deepEqual(new Uint8Array(await audio.arrayBuffer()), midi);
});

test('shares concurrent catalog requests for a folder and expires successful listings', async () => {
  const second = { song_id: 'another', file: 'Game MIDI/Sonic/Another.mid', href: 'https://gifx.co/music/Game%20MIDI/Sonic/Another.mid' };
  let release;
  const loading = new Promise((resolve) => { release = resolve; });
  let requested;
  const started = new Promise((resolve) => { requested = resolve; });
  const worker = harness(undefined, [sample, second], 0, async (rows) => {
    requested();
    await loading;
    return Response.json(rows);
  });
  const lookup = (song, options) => worker.get(`/track?${new URLSearchParams({ id: song.song_id, path: song.file })}`, options);
  const held = [];
  const context = { waitUntil: (promise) => held.push(promise) };
  const first = lookup(sample, { context });
  await started;
  const concurrent = lookup(second, { origin: SECOND_ORIGIN, context });
  await new Promise((resolve) => setImmediate(resolve));
  release();
  const [a, b] = await Promise.all([first, concurrent].map(async (response) => (await response).json()));
  assert.equal(held.length, 1, 'the leader owns the shared lookup lifetime');
  await Promise.all(held);
  assert.ok(a.ticket);
  assert.ok(b.ticket);
  assert.equal(worker.calls.length, 1);
  assert.equal((await worker.get(`/audio?ticket=${b.ticket}`)).status, 400, 'shared folder data still gets origin-bound tickets');
  assert.equal((await lookup(sample)).status, 200);
  assert.equal(worker.calls.length, 1);

  worker.env.SEARCH_LIMIT = { limit: async () => ({ success: false }) };
  assert.equal((await lookup(sample)).status, 429, 'a cache hit still uses the configured rate limiter');
  worker.env.SEARCH_LIMIT = allow;
  worker.advance(121_000);
  assert.equal((await lookup(sample)).status, 200);
  assert.equal(worker.calls.length, 2);
});

test('evicts folder metadata when the cache entry limit is reached', async () => {
  const songs = Array.from({ length: 17 }, (_, i) => ({
    song_id: `song-${i}`, file: `Game MIDI/Folder ${i}/Song.mid`, href: `https://gifx.co/music/Game%20MIDI/Folder%20${i}/Song.mid`,
  }));
  const worker = harness(undefined, songs);
  const lookup = (song) => worker.get(`/track?${new URLSearchParams({ id: song.song_id, path: song.file })}`);
  for (const song of songs) assert.equal((await lookup(song)).status, 200);
  assert.equal((await lookup(songs.at(-1))).status, 200);
  assert.equal(worker.calls.length, 17);
  assert.equal((await lookup(songs[0])).status, 200);
  assert.equal(worker.calls.length, 18);
});

test('bounds total cached directory metadata independently of the entry count', async () => {
  const songs = Array.from({ length: 3 }, (_, i) => ({
    song_id: `song-${i}`, file: `Game MIDI/Folder ${i}/Song.mid`, href: `https://gifx.co/music/Game%20MIDI/Folder%20${i}/Song.mid`,
  }));
  const worker = harness(undefined, songs, 3 * 1024 * 1024);
  const lookup = (song) => worker.get(`/track?${new URLSearchParams({ id: song.song_id, path: song.file })}`);
  for (const song of songs) assert.equal((await lookup(song)).status, 200);
  assert.equal((await lookup(songs[1])).status, 200);
  assert.equal(worker.calls.length, 3);
  assert.equal((await lookup(songs[0])).status, 200);
  assert.equal(worker.calls.length, 4);
});

test('allows another catalog lookup after upstream throttling', async () => {
  let limited = true;
  const worker = harness(undefined, [sample], 0, (rows) => limited
    ? new Response(null, { status: 429, headers: { 'Retry-After': '20' } }) : Response.json(rows));
  const path = `/track?${new URLSearchParams({ id: sample.song_id, path: sample.file })}`;
  const response = await worker.get(path);
  assert.equal(response.status, 429);
  assert.equal(response.headers.get('X-Rate-Limit-Source'), 'upstream');
  limited = false;
  assert.equal((await worker.get(path)).status, 200);
  assert.equal(worker.calls.length, 2);
});

test('keeps catalog directory responses bounded when no length is declared', async () => {
  const worker = harness(undefined, [sample], 4 * 1024 * 1024);
  const path = `/track?id=${sample.song_id}&path=${encodeURIComponent(sample.file)}`;
  const response = await worker.get(path);
  assert.equal(response.status, 413);
});

test('excludes audio with a known unusable size from search and exact lookup', async () => {
  const maxBytes = 4_000_000;
  const sized = (id, size) => ({
    song_id: id, file: `Game MIDI/Sonic/${id}.mid`, href: `https://gifx.co/music/Game%20MIDI/Sonic/${id}.mid`, size,
  });
  const songs = [sized('oversized', maxBytes + 1), sized('empty', 0), sized('limit', maxBytes), sized('unknown', '0')];
  const worker = harness(undefined, songs);
  const response = await worker.get('/search?q=Sonic');
  const { items } = await response.json();
  assert.deepEqual(items.map(({ id }) => id), ['limit', 'unknown']);
  assert.ok(items.every(({ ticket }) => ticket));

  const lookup = (song) => worker.get(`/track?${new URLSearchParams({ id: song.song_id, path: song.file, size: '1' })}`);
  const oversized = await lookup(songs[0]);
  assert.equal(oversized.status, 413);
  assert.match((await oversized.json()).error, /audio.*size limit/i);
  const empty = await lookup(songs[1]);
  assert.equal(empty.status, 422);
  assert.match((await empty.json()).error, /no audio/i);
  for (const song of songs.slice(2)) {
    const available = await lookup(song);
    assert.equal(available.status, 200);
    assert.ok((await available.json()).ticket);
  }
});

test('enforces CORS, routes, methods, rates and query size', async () => {
  const worker = harness();
  const blocked = await worker.get('/search?q=Sonic', { origin: 'https://unrelated.example' });
  assert.equal(blocked.status, 403);
  assert.equal(blocked.headers.get('Access-Control-Allow-Origin'), null);
  assert.equal((await worker.get('/audio', { method: 'OPTIONS' })).status, 204);
  assert.equal((await worker.get('/audio', { method: 'POST' })).status, 405);
  assert.equal((await worker.get('/anything')).status, 404);
  assert.equal((await worker.get('/search?q=S')).status, 400);
  assert.equal((await worker.get(`/search?q=${'S'.repeat(101)}`)).status, 400);
  worker.env.SEARCH_LIMIT = { limit: async () => ({ success: false }) };
  const retry = await worker.get('/search?q=Sonic');
  assert.equal(retry.status, 429);
  assert.equal(retry.headers.get('Retry-After'), '60');
  assert.equal(retry.headers.get('X-Rate-Limit-Source'), 'worker');
  assert.match(retry.headers.get('Access-Control-Expose-Headers'), /X-Rate-Limit-Source/i);
  assert.equal(worker.calls.length, 0);
});

test('rejects upstream redirects, text responses and oversized audio', async () => {
  for (const [status, response] of [
    [502, Response.redirect('https://unrelated.example/file.mid')],
    [502, new Response('<html>not an audio file</html>')],
    [413, new Response(midi, { headers: { 'Content-Length': '4000001' } })],
    [413, new Response(new Uint8Array(4_000_001))],
  ]) {
    const worker = harness(() => response);
    const ticket = await firstTicket(worker);
    assert.equal((await worker.get(`/audio?ticket=${ticket}`)).status, status);
    assert.equal(worker.calls.length, 2);
  }
});

test('propagates upstream throttling without converting it into a generic error', async () => {
  const worker = harness(() => new Response(null, { status: 429, headers: { 'Retry-After': '20' } }));
  const ticket = await firstTicket(worker);
  const reply = await worker.get(`/audio?ticket=${ticket}`);
  assert.equal(reply.status, 429);
  assert.equal(reply.headers.get('Retry-After'), '20');
  assert.equal(reply.headers.get('X-Rate-Limit-Source'), 'upstream');
});

test('serves the PDX bank an MDX song names, found case-insensitively in its folder', async () => {
  const mdxBytes = Uint8Array.from([...Buffer.from('Song'), 0x0d, 0x0a, 0x1a, ...Buffer.from('BANK.PDX'), 0, 0, 0]);
  const pdxBytes = new Uint8Array(96 * 8 + 16);
  new DataView(pdxBytes.buffer).setUint32(0, 96 * 8);
  new DataView(pdxBytes.buffer).setUint32(4, 16);
  const song = { song_id: 'mdxsong', file: 'X68000/Game/song.mdx', href: 'https://gifx.co/music/X68000/Game/song.mdx' };
  const bank = { song_id: 'bank', file: 'X68000/Game/bank.pdx', href: 'https://gifx.co/music/X68000/Game/bank.pdx' };
  const worker = harness(() => new Response(worker.lastUrl?.endsWith('.pdx') ? pdxBytes : mdxBytes), [song, bank]);
  const originalGet = worker.get.bind(worker);
  const track = await originalGet(`/track?${new URLSearchParams({ id: song.song_id, path: song.file })}`);
  const { ticket } = await track.json();
  assert.ok(ticket, 'MDX songs are playable online');
  worker.lastUrl = 'x.mdx';
  assert.equal((await originalGet(`/audio?ticket=${encodeURIComponent(ticket)}`)).status, 200);
  worker.lastUrl = 'x.pdx';
  const response = await originalGet(`/companion?ticket=${encodeURIComponent(ticket)}&name=BANK.PDX`);
  assert.equal(response.status, 200);
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), pdxBytes);
  const fetched = worker.calls.at(-1).url.href;
  assert.equal(fetched, bank.href, 'the listing gives the real spelling');
  assert.equal(worker.calls.filter(({ url }) => url.pathname === '/api/browse').length, 1);
  assert.equal((await originalGet(`/companion?ticket=${encodeURIComponent(ticket)}&name=../secret.pdx`)).status, 400);
  assert.equal((await originalGet(`/companion?ticket=${encodeURIComponent(ticket)}&name=other.mid`)).status, 400);
});

test('serves V2M modules and rejects an HTML page in their place', async () => {
  const song = { song_id: 'v2msong', file: 'V2M/Artist/song.v2m', href: 'https://gifx.co/music/V2M/Artist/song.v2m' };
  const module = new Uint8Array(128);
  new DataView(module.buffer).setUint32(0, 1000, true);
  let body = module;
  const worker = harness(() => new Response(body), [song]);
  const ticket = await firstTicket(worker);
  assert.ok(ticket);
  assert.equal((await worker.get(`/audio?ticket=${encodeURIComponent(ticket)}`)).status, 200);
  body = new TextEncoder().encode('<!DOCTYPE html>'.padEnd(128, ' '));
  assert.equal((await worker.get(`/audio?ticket=${encodeURIComponent(ticket)}`)).status, 502);
});

test('serves Mod Archive modules linked from search, following its own redirects only', async () => {
  const xm = new TextEncoder().encode('Extended Module: Sonic illusions'.padEnd(400, ' '));
  const href = 'https://api.modarchive.org/downloads.php?moduleid=159982#sonic_-_illusions.xm';
  const env = {
    ALLOWED_ORIGINS: ORIGIN, AUDIO_TICKET_SECRET: 'example-test-only-ticket-secret-that-is-long-enough',
    SEARCH_LIMIT: allow, AUDIO_LIMIT: allow,
  };
  let redirect = 'https://cdn.modarchive.org/files/sonic_-_illusions.xm';
  const fetched = [];
  const worker = createWorker(async (input) => {
    const url = new URL(input);
    fetched.push(url.href);
    if (url.hostname === 'chiptune.app') {
      return Response.json({ items: [{ song_id: 'njIe6R73', file: 'modarchive.org/XM/sonic/sonic_-_illusions.xm', href }], total: 1 });
    }
    if (url.hostname === 'api.modarchive.org') return new Response(null, { status: 302, headers: { Location: redirect } });
    return new Response(xm);
  }, () => NOW);
  const get = (path) => worker.fetch(new Request(`https://test.workers.dev${path}`, { headers: { Origin: ORIGIN } }), env);
  const { items: [item] } = await (await get('/search?q=sonic')).json();
  assert.equal(item.ext, 'XM');
  assert.ok(item.ticket);
  const audio = await get(`/audio?ticket=${encodeURIComponent(item.ticket)}`);
  assert.equal(audio.status, 200);
  assert.deepEqual(new Uint8Array(await audio.arrayBuffer()), xm);
  assert.ok(fetched.includes('https://cdn.modarchive.org/files/sonic_-_illusions.xm'));
  redirect = 'https://evil.example/x.xm';
  assert.equal((await get(`/audio?ticket=${encodeURIComponent(item.ticket)}`)).status, 502);
});
