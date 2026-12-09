import { afterEach, describe, expect, it, vi } from 'vitest';
import { Library } from '../src/library/library';
import { exportFavorites, parseFavorites } from '../src/library/collection';

const filename = 'miniusf/NUS-NSME-USA.usflib';

function catalog(files = [filename], registered = files) {
  const tracks = ['01', '02'].map((id) => ({
    id, file: `miniusf/${id}.miniusf`, name: `${id}.miniusf`, dependencies: files,
  }));
  return Response.json({ tracks, dependencies: registered.map((file) => ({ file })) });
}

function catalogFetch(response = catalog()) {
  return vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(response)
    .mockResolvedValueOnce(new Response(null, { status: 404 })); // Optional song/keys.json.
}

afterEach(() => vi.unstubAllGlobals());

it('includes catalog tracks at 4 MB and excludes larger files', async () => {
  vi.stubGlobal('fetch', catalogFetch(Response.json({
    tracks: [
      { id: 'limit', name: 'Limit.xm', file: 'xm/Limit.xm', bytes: 4_000_000 },
      { id: 'oversized', name: 'Oversized.xm', file: 'xm/Oversized.xm', bytes: 4_000_001 },
      { id: 'unknown', name: 'Unknown.xm', file: 'xm/Unknown.xm' },
    ],
  })));
  expect((await new Library().catalogTracks()).map(({ id }) => id)).toEqual([
    'chiptune:limit', 'chiptune:unknown',
  ]);
});

it('lists a linked musicdisk track without fetching audio and preserves its favorite link', async () => {
  const page = 'https://demozoo.org/music/182179/';
  const fetch = catalogFetch(Response.json({
    tracks: [
      { id: 'demozoo-182179', name: '.august...', artist: 'Blz', format: 'XM', page,
        status: 'linked', musicdisks: [{ id: 'demozoo-182071', position: 2 }] },
      { id: 'bundled', name: 'Theme.xm', file: 'xm/Theme.xm' },
    ],
    musicdisks: [{ id: 'demozoo-182071', title: 'Chipdisk 4 - The Essentials' }],
  }));
  vi.stubGlobal('fetch', fetch);

  const [linked, bundled] = await new Library().catalogTracks();
  expect(linked).toMatchObject({
    id: 'catalog:demozoo-182179', name: '.august...', artist: 'Blz', ext: 'XM', page,
    description: 'Chipdisk 4 - The Essentials', playable: false, unavailable: true,
  });
  expect(bundled).toMatchObject({ id: 'chiptune:bundled', playable: true });
  expect(parseFavorites(exportFavorites([linked]))[0]).toMatchObject({ id: linked.id, page });
  await expect(linked.getData()).rejects.toMatchObject({ code: 'NETWORK_FAILED' });
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([
    expect.stringMatching(/song\/catalog\.json$/), expect.stringMatching(/song\/keys\.json$/),
  ]);
});

it('preserves bundled set punctuation and retries an HTML rewrite', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json({ tracks: [{ file: 'Title, A & B.mod', title: 'Theme' }] }))
    .mockResolvedValueOnce(new Response('<!doctype html>', { headers: { 'Content-Type': 'text/html' } }))
    .mockResolvedValueOnce(new Response(Uint8Array.of(1)));
  vi.stubGlobal('fetch', fetch);
  const [track] = await new Library().setTracks();
  await expect(track.getData()).rejects.toMatchObject({ code: 'NETWORK_FAILED' });
  await expect(track.getData()).resolves.toEqual(Uint8Array.of(1).buffer);
  expect(fetch.mock.calls[1][0]).toMatch(/set\/Title,%20A%20&%20B\.mod$/);
});

it('reads fresh bytes when a local file is replaced with the same name and size', async () => {
  const rows = new Map<string, { id: string }>();
  const db = {
    transaction() {
      const request = (result: unknown) => ({ result });
      const tx = {
        oncomplete: () => {},
        objectStore: () => ({
          put: (row: { id: string }) => request(rows.set(row.id, row)),
          get: (id: string) => request(rows.get(id)),
          getAll: () => request([...rows.values()]),
        }),
      };
      queueMicrotask(() => tx.oncomplete());
      return tx;
    },
  };
  vi.stubGlobal('indexedDB', { open() {
    const request = { result: db, onsuccess: () => {} };
    queueMicrotask(() => request.onsuccess());
    return request;
  } });
  const library = new Library();
  await library.addFiles([new File([Uint8Array.of(1)], 'same.mod')]);
  const [before] = await library.localTracks();
  expect(new Uint8Array(await before.getData())).toEqual(Uint8Array.of(1));
  await library.addFiles([new File([Uint8Array.of(2)], 'same.mod')]);
  const [after] = await library.localTracks();
  expect(new Uint8Array(await after.getData())).toEqual(Uint8Array.of(2));
});

describe('bundled PSF companions', () => {
  it('preserves the tag filename and downloads shared dependencies once', async () => {
    const fetch = catalogFetch()
      .mockResolvedValueOnce(new Response(new Uint8Array([0x50, 0x53, 0x46, 0x21])));
    vi.stubGlobal('fetch', fetch);
    const [first, second] = await new Library().catalogTracks();

    expect(fetch).toHaveBeenCalledTimes(2);
    const [a, b] = await Promise.all([first.getCompanions!(), second.getCompanions!()]);
    expect(Object.keys(a)).toEqual(['NUS-NSME-USA.usflib']);
    expect(new Uint8Array(a['NUS-NSME-USA.usflib'])).toEqual(new Uint8Array([0x50, 0x53, 0x46, 0x21]));
    expect(b).toEqual(a);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(fetch.mock.calls[2][0]).toMatch(/song\/miniusf\/NUS-NSME-USA\.usflib$/);
  });

  it.each([
    { path: 'miniusf/../wrong.usflib', registered: ['miniusf/../wrong.usflib'] },
    { path: 'miniusf/unknown.usflib', registered: [filename] },
  ])('refuses $path without fetching it', async ({ path, registered }) => {
    const fetch = catalogFetch(catalog([path], registered));
    vi.stubGlobal('fetch', fetch);
    const [track] = await new Library().catalogTracks();

    await expect(track.getCompanions!()).rejects.toMatchObject({ code: 'CORRUPT_FILE' });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('allows a retry after a transient companion request fails', async () => {
    const fetch = catalogFetch()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(new Uint8Array([0x50])));
    vi.stubGlobal('fetch', fetch);
    const [track] = await new Library().catalogTracks();

    await expect(track.getCompanions!()).rejects.toMatchObject({ code: 'NETWORK_FAILED', details: { status: 503 } });
    await expect(track.getCompanions!()).resolves.toHaveProperty('NUS-NSME-USA.usflib');
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it('keeps path punctuation intact and rejects a static HTML rewrite', async () => {
    const fetch = catalogFetch(Response.json({ tracks: [
        { id: 'song', file: 'vgz/Title, A & B.vgz', name: 'Theme.vgz' },
      ] }))
      .mockResolvedValueOnce(new Response('<!doctype html>', { headers: { 'Content-Type': 'text/html' } }));
    vi.stubGlobal('fetch', fetch);
    const [track] = await new Library().catalogTracks();
    await expect(track.getData()).rejects.toMatchObject({ code: 'NETWORK_FAILED' });
    expect(fetch.mock.calls[2][0]).toMatch(/song\/vgz\/Title,%20A%20&%20B\.vgz$/);
  });
});
