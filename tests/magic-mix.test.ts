import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CollectionTrack } from '../src/library/collection';
import { MagicMix } from '../src/library/magic-mix';
import type { MagicSelectionRequest } from '../src/library/magic-selection-worker';

const remote = (i: number): CollectionTrack => ({
  id: `chiptune:mix-${i}`, name: `Track ${i}`, ext: 'MID', playable: true, source: 'online',
});
const draft = (count: number) => Array.from({ length: count }, (_, i) => remote(i));

function stubSelectionWorkers() {
  const workers: SelectionWorker[] = [];
  class SelectionWorker {
    request?: MagicSelectionRequest;
    onmessage?: (event: Pick<MessageEvent<CollectionTrack[]>, 'data'>) => void;
    onerror?: (event: Pick<ErrorEvent, 'preventDefault' | 'message'>) => void;
    terminate = vi.fn();

    constructor() { workers.push(this); }
    postMessage(request: MagicSelectionRequest) { this.request = structuredClone(request); }
    reply(tracks: CollectionTrack[]) { this.onmessage?.({ data: tracks }); }
    fail() { this.onerror?.({ message: 'Worker failed to load', preventDefault() {} }); }
  }
  vi.stubGlobal('Worker', SelectionWorker);
  return workers;
}

afterEach(() => vi.unstubAllGlobals());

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
  const reference = vi.fn((): CollectionTrack | undefined => undefined);
  const measured = vi.fn((track: CollectionTrack) => track);
  const mix = new MagicMix(archive, downloads, {
    changed: vi.fn(), save, reference, measured, online, queuedIds,
  });
  return { mix, downloads, archive, save, online, queuedIds, reference, measured };
}

describe('Magic Mix selection', () => {
  it('omits short tracks from the saved draft view, preload and fresh mix', async () => {
    const { mix, downloads, archive, save, measured } = setup();
    const short = remote(0);
    const atLimit = { ...remote(1), durationMs: 20_000 };
    measured.mockImplementation((track) => track.id === short.id ? { ...track, durationMs: 19_999 } : track);
    await mix.restore([short, atLimit]);
    expect(mix.view().tracks).toEqual([atLimit]);
    mix.action('preload');
    await vi.waitFor(() => expect(mix.view().downloading).toBe(false));
    expect(downloads.preload.mock.calls.map(([track]) => track.id)).toEqual([atLimit.id]);
    await mix.restore([]);
    archive.sampleMagicMix.mockResolvedValueOnce(draft(65));
    mix.action('generate');
    await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());
    expect(mix.view().tracks).toHaveLength(64);
    expect(mix.view().tracks.map(({ id }) => id)).not.toContain(short.id);
  });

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

  it('finishes ranking off-thread and rechecks queue exclusions when a new track is queued during ranking', async () => {
    const workers = stubSelectionWorkers();
    const { mix, save, queuedIds } = setup();
    mix.action('generate');
    await vi.waitFor(() => expect(workers[0]?.request).toBeDefined());
    const initial = draft(64);
    expect(mix.view().busy).toBe(true);
    expect(save).not.toHaveBeenCalled();
    queuedIds.mockReturnValue([initial[0].id]);
    workers[0].reply(initial);
    await vi.waitFor(() => expect(workers[1]?.request?.excluded.has(initial[0].id)).toBe(true));
    const next = draft(65).slice(1);
    workers[1].reply(next);
    await vi.waitFor(() => expect(mix.view().busy).toBe(false));
    expect(save).toHaveBeenCalledExactlyOnceWith(next);
    for (const worker of workers) expect(worker.terminate).toHaveBeenCalledOnce();
  });

  it('releases the failed ranking worker and ranks the same candidates locally', async () => {
    const workers = stubSelectionWorkers();
    const { mix, save } = setup();
    const previous = draft(64);
    await mix.restore(previous);
    mix.action('generate');
    await vi.waitFor(() => expect(workers[0]?.request).toBeDefined());
    workers[0].fail();
    await vi.waitFor(() => expect(mix.view().busy).toBe(false));
    expect(workers[0].terminate).toHaveBeenCalledOnce();
    const selected = mix.view().tracks.map(({ id }) => id);
    expect(selected).toHaveLength(64);
    expect(selected.some((id) => previous.some((track) => track.id === id))).toBe(false);
    expect(save).toHaveBeenCalledOnce();
  });

  it('sends cloneable ranking metadata when the current local track includes playback methods', async () => {
    const workers = stubSelectionWorkers();
    const { mix, reference } = setup();
    const anchor = { ...remote(159), source: 'local' as const, bpm: { min: 128, max: 128 }, key: 4, game: 'Test' };
    const localTrack = { ...anchor, getData: async () => new ArrayBuffer(0), getCompanions: async () => ({}) };
    reference.mockReturnValue(localTrack);
    mix.action('generate');
    await vi.waitFor(() => expect(workers[0]?.request?.anchor).toMatchObject(anchor));
    expect(workers[0].request?.anchor).not.toHaveProperty('getData');
    expect(workers[0].request?.anchor).not.toHaveProperty('getCompanions');
    workers[0].reply(draft(64));
    await vi.waitFor(() => expect(mix.view().busy).toBe(false));
    expect(mix.view().tracks).toHaveLength(64);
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

  it('resumes only missing downloads after going offline', async () => {
    const { mix, downloads, online } = setup();
    const tracks = draft(3);
    const saved: string[] = [];
    let reconnecting = false;
    downloads.offlineIds.mockImplementation(() => [...saved]);
    downloads.save.mockImplementation(async ({ id }, signal) => {
      if (id === tracks[0].id || reconnecting) {
        saved.push(id);
        return;
      }
      await new Promise<void>((_resolve, reject) => signal?.addEventListener('abort', () => reject(signal.reason), { once: true }));
    });
    await mix.restore(tracks);
    mix.action('download');
    await vi.waitFor(() => expect(downloads.save).toHaveBeenCalledTimes(3));
    online.mockReturnValue(false);
    mix.connectionChanged();
    expect(mix.view()).toMatchObject({ downloading: true, message: 'Waiting for a connection. Downloads will resume automatically.' });
    reconnecting = true;
    online.mockReturnValue(true);
    mix.connectionChanged();
    await vi.waitFor(() => expect(mix.view().downloading).toBe(false));
    expect(downloads.save.mock.calls.slice(3).map(([{ id }]) => id)).toEqual([tracks[1].id, tracks[2].id]);
    expect(mix.view().offline).toEqual(tracks.map(({ id }) => id));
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
