import { describe, expect, it, vi } from 'vitest';
import { AppError } from '../src/errors';
import { errorHistory } from '../src/error-center';
import { ByteLru, SharedByteBudget } from '../src/library/byte-lru';
import type { CollectionTrack } from '../src/library/collection';
import { MagicDownloads, type MagicAudio } from '../src/library/magic-downloads';
import type { OnlineDownloadOptions } from '../src/library/online';

const track = (id: string): CollectionTrack => ({
  id: `chiptune:${id}`, name: id, ext: 'XM', playable: true, source: 'online',
});

function storage() {
  const saved = new Map<string, MagicAudio>();
  return {
    saved,
    magicAudioKeys: vi.fn(async () => [...saved.keys()]),
    readMagicAudio: vi.fn(async (key: string) => saved.get(key)),
    saveMagicAudio: vi.fn(async (key: string, audio: MagicAudio) => { saved.set(key, structuredClone(audio)); }),
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

describe('Magic Mix audio downloads', () => {
  it('shares read-only download buffers inside the budget and gives playback independent copies', async () => {
    const budget = new SharedByteBudget(10);
    const other = new ByteLru<string, ArrayBuffer>(1, 10, (buffer) => buffer.byteLength, budget);
    const song = track('shared-audio');
    const data = new Uint8Array([5, 6, 7]).buffer;
    const bank = new Uint8Array([8, 9]).buffer;
    const source = {
      readAudio: vi.fn(async () => ({ data, companions: { 'bank.pdx': bank } })),
      download: vi.fn(),
      companions: vi.fn(),
    };
    const downloads = new MagicDownloads(storage(), source, () => undefined, () => {}, undefined, budget);
    await downloads.setTracks([song]);
    const playback = await downloads.prepare(song);
    structuredClone(playback, { transfer: [playback.data, playback.companions!['bank.pdx']] });
    const buffers = new Set<ArrayBuffer>();
    downloads.cacheStats(buffers);
    expect([...buffers]).toEqual([data, bank]);
    expect(data.byteLength).toBe(3);
    expect(bank.byteLength).toBe(2);
    expect(source.download).not.toHaveBeenCalled();
    expect(downloads.readyIds()).toEqual([song.id]);
    other.set('other', new ArrayBuffer(6));
    expect(downloads.readyIds()).toEqual([]);
    await downloads.prepare(song);
    expect(source.readAudio).toHaveBeenCalledTimes(2);
  });

  it('refreshes offline availability after removing downloads without removing local tracks', async () => {
    const disk = storage();
    const songs = [track('saved'), track('local')];
    disk.saved.set(JSON.stringify([songs[0].id, 'XM']), { data: new ArrayBuffer(4) });
    const downloads = new MagicDownloads(disk, { download: vi.fn(), companions: vi.fn() },
      (id) => id === songs[1].id ? { ...songs[1], source: 'local', getData: vi.fn() } : undefined, vi.fn());
    await downloads.setTracks(songs);
    expect(downloads.offlineIds()).toEqual(songs.map(song => song.id));
    disk.saved.clear();
    await downloads.refreshOffline(await disk.magicAudioKeys());
    expect(downloads.offlineIds()).toEqual([songs[1].id]);
    expect(await downloads.availableOffline(songs[0])).toBe(false);
  });
  it('fetches a verified online copy when a saved track cannot be read', async () => {
    const disk = storage();
    const song = track('song');
    const key = JSON.stringify([song.id, song.ext]);
    disk.saved.set(key, { data: new ArrayBuffer(4) });
    disk.readMagicAudio.mockRejectedValueOnce(new DOMException('Unreadable', 'UnknownError'));
    const data = new Uint8Array([14]).buffer;
    const download = vi.fn(async () => data);
    const downloads = new MagicDownloads(disk, { download, companions: async () => ({}) }, () => undefined, () => {});
    await downloads.setTracks([song]);
    expect(await downloads.prepare(song)).toMatchObject({ data });
    expect(download).toHaveBeenCalledOnce();
    expect(downloads.offlineIds()).toEqual([]);
    expect(downloads.readyIds()).toEqual([song.id]);
  });

  it('reports one recovery when an unreadable copy is replaced after a network retry', async () => {
    const disk = storage();
    const song = track('unreadable-retry');
    disk.saved.set(JSON.stringify([song.id, song.ext]), { data: new ArrayBuffer(4) });
    disk.readMagicAudio.mockRejectedValueOnce(new DOMException('Unreadable', 'UnknownError'));
    const data = new Uint8Array([14]).buffer;
    const download = vi.fn(async () => data).mockRejectedValueOnce(new TypeError('Fetch failed'));
    const downloads = new MagicDownloads(disk, { download, companions: async () => ({}) }, () => undefined, () => {});
    await downloads.setTracks([song]);
    expect(await downloads.prepare(song)).toMatchObject({ data });
    expect(download).toHaveBeenCalledTimes(2);
    expect(errorHistory().filter(({ details }) => details.id === song.id)).toEqual([
      expect.objectContaining({ where: 'library.magicMix.savedAudio', outcome: 'recovered',
        details: expect.objectContaining({ alternative: 'online after retry' }) }),
    ]);
  });

  it.each([413, 422, 429])('leaves size errors and rate limits to the network layer (HTTP %s)', async (status) => {
    const source = {
      download: vi.fn(async () => { throw new AppError('NETWORK_FAILED', 'Unusable audio size', { details: { status } }); }),
      companions: vi.fn(async () => ({})),
    };
    const downloads = new MagicDownloads(storage(), source, () => undefined, () => {});
    await expect(downloads.prepare(track('bad'))).rejects.toMatchObject({ details: { status } });
    expect(source.download).toHaveBeenCalledOnce();
  });

  it('reads an offline track while both network slots wait on Retry-After', async () => {
    vi.useFakeTimers();
    try {
      const disk = storage();
      const [saved, first, second] = ['saved', 'first', 'second'].map(track);
      await disk.saveMagicAudio(JSON.stringify([saved.id, saved.ext]), { data: new ArrayBuffer(4) });
      const network = deferred<ArrayBuffer>();
      const source = {
        download: vi.fn(async (_song: CollectionTrack, options?: OnlineDownloadOptions) => {
          options?.waiting?.(Date.now() + 60_000, 'lookup');
          return network.promise;
        }),
        companions: vi.fn(async () => ({})),
      };
      const downloads = new MagicDownloads(disk, source, () => undefined, () => {});
      await downloads.setTracks([saved, first, second]);
      const cancel = new AbortController();
      const cancelled = [first, second].map((song) => downloads.save(song, cancel.signal).catch(() => undefined));
      await vi.advanceTimersByTimeAsync(0);
      expect(downloads.waitingForRateLimit()).toBe(true);
      let prepared = false;
      const playback = downloads.prepare(saved, 'high').then(() => { prepared = true; });
      await vi.advanceTimersByTimeAsync(0);
      const readyBeforeRetry = prepared;
      cancel.abort();
      network.resolve(new ArrayBuffer(4));
      await Promise.all([...cancelled, playback]);
      expect(readyBeforeRetry).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('limits concurrent preparations, promotes stage playback and shares one download per track', async () => {
    const list = ['one', 'two', 'background', 'next'].map(track);
    const [one, two, background, next] = list;
    const pending = new Map(list.map(({ id }) => [id, deferred<ArrayBuffer>()]));
    const companions = vi.fn(async () => ({ 'bank.pdx': new Uint8Array([9]).buffer }));
    const source = { download: vi.fn((track: CollectionTrack) => pending.get(track.id)!.promise), companions };
    const downloads = new MagicDownloads(storage(), source, () => undefined, () => {});
    await downloads.setTracks(list);

    const first = downloads.prepare(one);
    const same = downloads.prepare(one);
    const second = downloads.prepare(two);
    const spare = downloads.prepare(background);
    await vi.waitFor(() => expect(source.download.mock.calls.map(([item]) => item.id)).toEqual([one.id, two.id]));
    const imminent = downloads.prepare(next, 'high');
    await vi.waitFor(() => expect(source.download.mock.calls.map(([item]) => item.id)).toEqual([one.id, two.id, next.id]));
    pending.get(one.id)!.resolve(new Uint8Array([7]).buffer);
    const result = await first;
    structuredClone(result, { transfer: [result.data, result.companions!['bank.pdx']] });
    expect(new Uint8Array((await same).data)[0]).toBe(7);
    expect(new Uint8Array((await same).companions!['bank.pdx'])[0]).toBe(9);
    pending.get(next.id)!.resolve(new ArrayBuffer(1));
    await imminent;
    pending.get(two.id)!.resolve(new ArrayBuffer(1));
    pending.get(background.id)!.resolve(new ArrayBuffer(1));
    await Promise.all([second, spare]);
    expect(companions).toHaveBeenCalledTimes(4);
    await downloads.setTracks([next]);
    expect(downloads.readyIds()).toEqual([next.id]);
    // Changing the draft only changes the visible ready list. The queue can still reuse preloaded audio.
    expect(new Uint8Array((await downloads.prepare(one)).data)[0]).toBe(7);
    expect(source.download).toHaveBeenCalledTimes(4);
  });

  it('reserves one slot for the next track and restores bulk concurrency when playback stops', async () => {
    const [first, second, next] = ['first', 'second', 'next'].map(track);
    const network = new Map([first, second, next].map(({ id }) => [id, deferred<ArrayBuffer>()]));
    const source = {
      download: vi.fn((song: CollectionTrack, options?: OnlineDownloadOptions) => {
        expect(options?.priority()).toBe(song.id === next.id ? 'playback' : 'background');
        return network.get(song.id)!.promise;
      }),
      companions: vi.fn(async () => ({})),
    };
    let playing = true;
    const downloads = new MagicDownloads(storage(), source, () => undefined, () => {}, () => playing);
    await downloads.setTracks([first, second, next]);
    downloads.playbackChanged();
    const saving = [downloads.save(first), downloads.save(second)];
    const playback = downloads.prepare(next, 'high');
    expect(source.download.mock.calls.map(([song]) => song.id)).toEqual([first.id, next.id]);
    network.get(next.id)!.resolve(new ArrayBuffer(4));
    await playback;
    expect(source.download).toHaveBeenCalledTimes(2);
    playing = false;
    downloads.playbackChanged();
    expect(source.download.mock.calls.map(([song]) => song.id)).toEqual([first.id, next.id, second.id]);
    network.get(first.id)!.resolve(new ArrayBuffer(4));
    network.get(second.id)!.resolve(new ArrayBuffer(4));
    await Promise.all(saving);
  });

  it('recovers offline audio and companions after reopening without a network download', async () => {
    const disk = storage();
    const song = track('song');
    const source = {
      download: vi.fn(async () => new Uint8Array([3]).buffer),
      companions: vi.fn(async () => ({ 'song.gsflib': new Uint8Array([4]).buffer })),
    };
    const downloads = new MagicDownloads(disk, source, () => undefined, () => {});
    await downloads.setTracks([song]);
    await downloads.save(song);
    expect(downloads.offlineIds()).toEqual([song.id]);
    const reopened = new MagicDownloads(disk, source, () => undefined, () => {});
    await reopened.setTracks([song]);
    expect(reopened.readyIds()).toEqual([song.id]);
    const result = await reopened.prepare(song);
    expect(new Uint8Array(result.data)[0]).toBe(3);
    expect(new Uint8Array(result.companions!['song.gsflib'])[0]).toBe(4);
    expect(source.download).toHaveBeenCalledTimes(1);
    expect(disk.saveMagicAudio).toHaveBeenCalledTimes(1);
  });

  it('shares one download and storage write across overlapping saves and playback', async () => {
    const disk = storage();
    const song = track('song');
    const source = {
      download: vi.fn(async () => new Uint8Array([3]).buffer),
      companions: vi.fn(async () => ({})),
    };
    const stored = deferred<void>();
    disk.saveMagicAudio.mockImplementationOnce(() => stored.promise);
    const downloads = new MagicDownloads(disk, source, () => undefined, () => {});
    await downloads.setTracks([song]);
    const background = downloads.save(song);
    const offline = downloads.save(song);
    await vi.waitFor(() => expect(disk.saveMagicAudio).toHaveBeenCalledOnce());
    const audio = await downloads.prepare(song, 'high');
    expect(new Uint8Array(audio.data)[0]).toBe(3);
    stored.resolve();
    await Promise.all([background, offline]);
    expect(source.download).toHaveBeenCalledOnce();
    expect(disk.saveMagicAudio).toHaveBeenCalledOnce();
  });

  it('cancels pending saves without interrupting playback waiting for the same track', async () => {
    const [song, other, queued] = ['song', 'other', 'queued'].map(track);
    const one = deferred<ArrayBuffer>();
    const two = deferred<ArrayBuffer>();
    const source = {
      download: vi.fn((item: CollectionTrack, _options?: OnlineDownloadOptions) => item.id === song.id ? one.promise : two.promise),
      companions: vi.fn(async () => ({})),
    };
    const disk = storage();
    const downloads = new MagicDownloads(disk, source, () => undefined, () => {}, () => true);
    await downloads.setTracks([song, other, queued]);
    const abort = new AbortController();
    const saving = downloads.save(song, abort.signal);
    const shared = source.download.mock.calls[0][1];
    expect(shared?.priority()).toBe('background');
    const blocked = downloads.prepare(other);
    const queueing = downloads.save(queued, abort.signal);
    const canceled = Promise.all([expect(saving).rejects.toMatchObject({ name: 'AbortError' }),
      expect(queueing).rejects.toMatchObject({ name: 'AbortError' })]);
    const playback = downloads.prepare(song, 'high');
    expect(shared?.priority()).toBe('playback');
    abort.abort();
    await canceled;
    one.resolve(new Uint8Array([1]).buffer);
    two.resolve(new ArrayBuffer(1));
    expect(new Uint8Array((await playback).data)[0]).toBe(1);
    await blocked;
    expect(disk.saveMagicAudio).not.toHaveBeenCalled();
    expect(source.download.mock.calls.map(([item]) => item.id)).toEqual([song.id, other.id]);
  });
});
