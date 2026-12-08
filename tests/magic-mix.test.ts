import { describe, expect, it, vi } from 'vitest';
import type { CollectionTrack } from '../src/library/collection';
import { MagicMix } from '../src/library/magic-mix';

const remote = (i: number): CollectionTrack => ({
  id: `chiptune:mix-${i}`, name: `Track ${i}`, ext: 'MID', playable: true, source: 'online',
});
const draft = (count: number) => Array.from({ length: count }, (_, i) => remote(i));

function setup() {
  const archive = {
    sampleMagicMix: vi.fn(async () => draft(160)),
  };
  const downloads = {
    setTracks: vi.fn(async (_tracks: readonly CollectionTrack[]) => {}),
    preload: vi.fn(async (_track: CollectionTrack, _priority?: 'normal' | 'high', _signal?: AbortSignal) => {}),
    save: vi.fn(async (_track: CollectionTrack, _signal?: AbortSignal) => {}),
    readyIds: vi.fn((): string[] => []),
    offlineIds: vi.fn((): string[] => []),
    waitingForRateLimit: vi.fn(() => false),
  };
  const save = vi.fn();
  const online = vi.fn(() => true);
  const queuedIds = vi.fn((): string[] => []);
  const mix = new MagicMix(archive, downloads, {
    changed: vi.fn(), save, reference: () => undefined, measured: (track) => track, online, queuedIds,
  });
  return { mix, downloads, archive, save, online, queuedIds };
}

describe('Magic Mix selection', () => {
  it('creates and saves 64 distinct tracks without fetching audio, excluding the existing queue and prior draft', async () => {
    const { mix, downloads, archive, save, queuedIds } = setup();
    const previous = draft(64);
    const queued = [remote(75).id, remote(76).id];
    queuedIds.mockReturnValue(queued);
    await mix.restore(previous);
    mix.action('generate');
    mix.action('generate');
    await vi.waitFor(() => expect(mix.view().busy).toBe(false));

    const tracks = mix.view().tracks;
    const ids = new Set(tracks.map(({ id }) => id));
    expect(ids.size).toBe(64);
    for (const id of [...queued, ...previous.map(({ id }) => id)]) expect(ids.has(id)).toBe(false);
    expect(archive.sampleMagicMix).toHaveBeenCalledOnce();
    expect(save).toHaveBeenCalledExactlyOnceWith(tracks);
    expect(downloads.setTracks).toHaveBeenLastCalledWith(tracks);
    expect(downloads.preload).not.toHaveBeenCalled();
    expect(downloads.save).not.toHaveBeenCalled();
  });

  it('restores a draft offline and only offers playback for available tracks', async () => {
    const { mix, downloads, online } = setup();
    const tracks = draft(64);
    online.mockReturnValue(false);
    downloads.readyIds.mockReturnValue([tracks[1].id]);
    downloads.offlineIds.mockReturnValue([tracks[1].id]);
    await mix.restore(tracks);
    expect(mix.view()).toMatchObject({
      offline: [tracks[1].id],
      ready: [tracks[1].id],
      tracks: tracks.map((track, i) => ({ ...track, playable: i === 1 })),
    });
  });

  it('preloads up to eight selected tracks in draft order', async () => {
    const { mix, downloads } = setup();
    const tracks = draft(64);
    await mix.restore(tracks);
    const selected = tracks.filter((_, i) => i % 2).slice(0, 10);
    const targeted = selected.slice(0, 8);
    downloads.readyIds.mockReturnValue(targeted.slice(0, 5).map(({ id }) => id));
    mix.action('preload', new Set(selected.map(({ id }) => id).reverse()));
    await vi.waitFor(() => expect(mix.view().downloading).toBe(false));
    expect(downloads.preload.mock.calls.map(([track]) => track)).toEqual(targeted);
    expect(mix.view().message).toBe('5 of 8 upcoming tracks ready.');
  });

  it('downloads the selected tracks and leaves unavailable entries in the draft for retry', async () => {
    const { mix, downloads, archive } = setup();
    const tracks = draft(64);
    await mix.restore(tracks);
    mix.action('download', new Set());
    expect(downloads.save).not.toHaveBeenCalled();
    downloads.save.mockRejectedValueOnce(new Error('Missing audio'));
    downloads.offlineIds.mockReturnValue([tracks[8].id]);
    mix.action('download', new Set([tracks[8].id, tracks[3].id]));
    await vi.waitFor(() => expect(mix.view().downloading).toBe(false));

    expect(downloads.save.mock.calls.map(([track]) => track)).toEqual([tracks[3], tracks[8]]);
    expect(archive.sampleMagicMix).not.toHaveBeenCalled();
    expect(mix.view()).toMatchObject({
      tracks,
      message: 'Some tracks are still missing. Try again to continue.',
    });
  });

  it('reports the server retry delay while downloads are waiting', async () => {
    const { mix, downloads } = setup();
    await mix.restore(draft(1));
    downloads.waitingForRateLimit.mockReturnValue(true);
    expect(mix.view().message).toBe('Server limit reached. Downloads will resume automatically.');
  });

  it('keeps a new preload active when the cancelled offline download finishes late', async () => {
    const { mix, downloads } = setup();
    const track = remote(0);
    await mix.restore([track]);
    let finishDownload!: () => void;
    let finishPreload!: () => void;
    downloads.save.mockImplementationOnce(() => new Promise((resolve) => { finishDownload = resolve; }));
    downloads.preload.mockImplementationOnce(() => new Promise((resolve) => { finishPreload = resolve; }));

    mix.action('download');
    expect(mix.view()).toMatchObject({ downloading: true, savingOffline: true });
    mix.action('cancel');
    expect(mix.view()).toMatchObject({ downloading: false, savingOffline: false, message: 'Download paused.' });
    mix.action('preload');
    expect(mix.view()).toMatchObject({ downloading: true, savingOffline: false });

    finishDownload();
    // Let the cancelled batch finish before releasing the replacement batch.
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(mix.view()).toMatchObject({ downloading: true, savingOffline: false });
    expect(mix.view().message).toBeUndefined();

    downloads.readyIds.mockReturnValue([track.id]);
    finishPreload();
    await vi.waitFor(() => expect(mix.view()).toMatchObject({
      downloading: false, savingOffline: false, message: 'Upcoming tracks ready.',
    }));
  });
});
