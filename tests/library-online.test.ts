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
});
