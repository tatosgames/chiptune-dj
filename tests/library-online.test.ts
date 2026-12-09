import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CollectionTrack } from '../src/library/collection';
import { OnlineLibrary } from '../src/library/online';

const saved: CollectionTrack = {
  id: 'chiptune:42', name: 'Theme', ext: 'MID', source: 'online',
  playable: true, description: 'DOS/Game/Theme.mid',
};
const item = { id: '42', name: 'Theme.mid', file: saved.description, ext: 'MID', ticket: 'fresh' };

describe('online ticket renewal', () => {
  const request = vi.fn<(url: string | URL, init?: RequestInit) => Promise<Response>>();

  beforeEach(() => {
    request.mockReset();
    vi.stubEnv('VITE_LIBRARY_WORKER_URL', '/api');
    vi.stubGlobal('window', { location: { origin: 'https://dj.example' } });
    vi.stubGlobal('fetch', request);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('renews an expired ticket by exact path before downloading again', async () => {
    request.mockResolvedValueOnce(new Response(null, { status: 410 }))
      .mockResolvedValueOnce(Response.json(item))
      .mockResolvedValueOnce(new Response('midi'));
    expect((await new OnlineLibrary().download({ ...saved, ticket: 'expired' })).byteLength).toBe(4);
    expect(request.mock.calls.map(([url]) => new URL(url).pathname)).toEqual(['/api/audio', '/api/track', '/api/audio']);
    expect(new URL(request.mock.calls[1][0]).searchParams.get('path')).toBe(saved.description);
  });

  it.each([saved.description, undefined])('recovers compatible favorites with missing exact matches (%s)', async (description) => {
    if (description) request.mockResolvedValueOnce(new Response(null, { status: 404 }));
    request.mockResolvedValueOnce(Response.json({ items: [{ ...item, id: '43', ticket: 'other' }, item], total: 2 }))
      .mockResolvedValueOnce(new Response('midi'));
    expect((await new OnlineLibrary().download({ ...saved, description })).byteLength).toBe(4);
    const [search, audio] = request.mock.calls.slice(description ? 1 : 0);
    expect(new URL(search[0]).searchParams.get('q')).toBe(saved.name);
    expect(new URL(audio[0]).searchParams.get('ticket')).toBe('fresh');
  });

  it.each([429, 503])('surfaces exact lookup HTTP %s without making an extra search', async (status) => {
    request.mockResolvedValueOnce(new Response(null, { status }))
      .mockResolvedValueOnce(Response.json({ items: [], total: 0 }));
    await expect(new OnlineLibrary().download(saved)).rejects.toMatchObject({
      code: 'NETWORK_FAILED', details: { status },
    });
    expect(request).toHaveBeenCalledOnce();
  });

  it('distinguishes a large source directory, an empty track and an oversized audio download', async () => {
    request.mockResolvedValueOnce(new Response(null, { status: 413 }))
      .mockResolvedValueOnce(new Response(null, { status: 422 }))
      .mockResolvedValueOnce(new Response(null, { status: 413 }));
    const library = new OnlineLibrary();
    await expect(library.download(saved)).rejects.toMatchObject({ message: expect.stringContaining('catalog folder') });
    await expect(library.download(saved)).rejects.toMatchObject({ message: expect.stringContaining('empty') });
    await expect(library.download({ ...saved, ticket: 'valid' })).rejects.toMatchObject({
      message: expect.stringContaining('8 MiB'),
    });
    expect(request.mock.calls.map(([url]) => new URL(url).pathname)).toEqual(['/api/track', '/api/track', '/api/audio']);
  });

  it('retains Retry-After when a download falls back from an exact lookup to search', async () => {
    request.mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '20' } }));
    await expect(new OnlineLibrary().download(saved)).rejects.toMatchObject({
      code: 'NETWORK_FAILED', details: { status: 429, retryAfterMs: 20000 },
    });
    expect(request.mock.calls.map(([url]) => new URL(url).pathname)).toEqual(['/api/track', '/api/search']);
  });

  it('shares concurrent and recent downloads while giving the audio worklet its own buffer', async () => {
    request.mockResolvedValueOnce(new Response('midi'));
    const library = new OnlineLibrary();
    const preview = library.download({ ...saved, ticket: 'preview-ticket' });
    const imported = library.download({ ...saved, ticket: 'import-ticket' });
    const previewBuffer = await preview;
    structuredClone(previewBuffer, { transfer: [previewBuffer] });

    expect(new TextDecoder().decode(await imported)).toBe('midi');
    expect(new TextDecoder().decode(await library.download(saved))).toBe('midi');
    expect(request).toHaveBeenCalledOnce();
  });

  it('keeps different paths apart and retries a failed request', async () => {
    request.mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response('original'))
      .mockResolvedValueOnce(new Response('alias'));
    const library = new OnlineLibrary();
    const track = { ...saved, ticket: 'original' };
    const alias = { ...track, description: 'DOS/Other/Theme.mid', ticket: 'alias' };
    const failed = await Promise.allSettled([library.download(track), library.download(track)]);
    expect(failed.map(({ status }) => status)).toEqual(['rejected', 'rejected']);
    expect(request).toHaveBeenCalledOnce();
    expect(new TextDecoder().decode(await library.download(track))).toBe('original');
    expect(new TextDecoder().decode(await library.download(alias))).toBe('alias');
    expect(request).toHaveBeenCalledTimes(3);
  });

  it('evicts the least recently used audio at the entry limit', async () => {
    request.mockImplementation(async () => new Response('midi'));
    const library = new OnlineLibrary();
    const tracks = Array.from({ length: 9 }, (_, i) => ({ ...saved, id: `chiptune:${i}`, ticket: `ticket-${i}` }));
    for (const track of tracks.slice(0, 8)) await library.download(track);
    await library.download(tracks[0]);
    await library.download(tracks[8]);
    await library.download(tracks[0]);
    await library.download(tracks[1]);
    expect(request.mock.calls.map(([url]) => new URL(url).searchParams.get('ticket')))
      .toEqual([...tracks.map(({ ticket }) => ticket), 'ticket-1']);
  });

  it('evicts older audio when a few large tracks exceed the byte limit', async () => {
    const bytes = new Uint8Array(8 * 1024 * 1024);
    request.mockImplementation(async () => new Response(bytes));
    const library = new OnlineLibrary();
    const [first, second, third] = [1, 2, 3].map((id) => ({
      ...saved, id: `chiptune:${id}`, ticket: `ticket-${id}`,
    }));
    await library.download(first);
    await library.download(second);
    await library.download(third);
    await library.download(second);
    await library.download(first);
    expect(request.mock.calls.map(([url]) => new URL(url).searchParams.get('ticket')))
      .toEqual(['ticket-1', 'ticket-2', 'ticket-3', 'ticket-1']);
  });
});
