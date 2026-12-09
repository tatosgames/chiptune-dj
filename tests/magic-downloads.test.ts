import { describe, expect, it, vi } from 'vitest';
import { AppError } from '../src/errors';
import type { CollectionTrack } from '../src/library/collection';
import { MagicDownloads, type MagicAudio } from '../src/library/magic-downloads';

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
  it.each([413, 422])('does not retry a definitive size error (HTTP %s)', async (status) => {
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
      const source = {
        download: vi.fn(async () => { throw new AppError('NETWORK_FAILED', 'Too many requests', {
          details: { status: 429, retryAfterMs: 60_000 },
        }); }),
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
      await Promise.all([...cancelled, playback]);
      expect(readyBeforeRetry).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('pauses requests during Retry-After and then tries the same song again', async () => {
    vi.useFakeTimers();
    try {
      const [one, two] = ['one', 'two'].map(track);
      const source = {
        download: vi.fn(async (_item: CollectionTrack) => new ArrayBuffer(4))
          .mockRejectedValueOnce(new AppError('NETWORK_FAILED', 'Too many requests', {
            details: { status: 429, retryAfterMs: 2000 },
          })),
        companions: vi.fn(async () => ({})),
      };
      const downloads = new MagicDownloads(storage(), source, () => undefined, () => {});
      await downloads.setTracks([one, two]);
      const first = downloads.save(one);
      await vi.advanceTimersByTimeAsync(0);
      expect(downloads.waitingForRateLimit()).toBe(true);
      const second = downloads.save(two);
      await vi.advanceTimersByTimeAsync(1999);
      expect(source.download.mock.calls.map(([item]) => item.id)).toEqual([one.id]);
      await vi.advanceTimersByTimeAsync(1);
      await Promise.all([first, second]);
      expect(source.download.mock.calls.map(([item]) => item.id)).toEqual([one.id, one.id, two.id]);
      expect(downloads.waitingForRateLimit()).toBe(false);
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
    const imminent = downloads.prepare(next, 'high');
    await vi.waitFor(() => expect(source.download.mock.calls.map(([item]) => item.id)).toEqual([one.id, two.id]));
    pending.get(one.id)!.resolve(new Uint8Array([7]).buffer);
    const result = await first;
    structuredClone(result, { transfer: [result.data, result.companions!['bank.pdx']] });
    expect(new Uint8Array((await same).data)[0]).toBe(7);
    expect(new Uint8Array((await same).companions!['bank.pdx'])[0]).toBe(9);
    await vi.waitFor(() => expect(source.download.mock.calls.map(([item]) => item.id)).toEqual([one.id, two.id, next.id]));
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

  it('cancels pending saves without interrupting playback waiting for the same track', async () => {
    const [song, other, queued] = ['song', 'other', 'queued'].map(track);
    const one = deferred<ArrayBuffer>();
    const two = deferred<ArrayBuffer>();
    const source = {
      download: vi.fn((item: CollectionTrack) => item.id === song.id ? one.promise : two.promise),
      companions: vi.fn(async () => ({})),
    };
    const disk = storage();
    const downloads = new MagicDownloads(disk, source, () => undefined, () => {});
    await downloads.setTracks([song, other, queued]);
    const abort = new AbortController();
    const saving = downloads.save(song, abort.signal);
    const blocked = downloads.prepare(other);
    const queueing = downloads.save(queued, abort.signal);
    const canceled = Promise.all([expect(saving).rejects.toMatchObject({ name: 'AbortError' }),
      expect(queueing).rejects.toMatchObject({ name: 'AbortError' })]);
    const playback = downloads.prepare(song, 'high');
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
