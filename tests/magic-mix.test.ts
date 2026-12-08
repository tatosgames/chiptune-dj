import { describe, expect, it, vi } from 'vitest';
import type { Player, Track } from '../src/dj/player';
import type { LibraryArchive } from '../src/library/archive';
import type { CollectionTrack } from '../src/library/collection';
import type { MagicDownloads } from '../src/library/magic-downloads';
import { MagicMix } from '../src/library/magic-mix';

const remote = (i: number): CollectionTrack => ({
  id: `chiptune:mix-${i}`, name: `Track ${i}`, ext: 'MID', playable: true, source: 'online',
});
const local = (id: string): Track => ({
  id, name: id, ext: 'MID', source: 'local', getData: async () => new ArrayBuffer(4),
});

function setup() {
  const queue = [local('previous'), local('current'), local('next'), local('last')];
  const state = {
    playlist: queue,
    index: 1,
    playing: true,
    autoDj: false,
    mix: null as { seek: boolean } | null,
    get track() { return this.playlist[this.index]; },
    setAutoDj: vi.fn((on: boolean) => { state.autoDj = on; }),
    playIndex: vi.fn(async (index: number) => { state.index = index; }),
  };
  const archive = {
    sampleMagicMix: vi.fn(async () => Array.from({ length: 100 }, (_, i) => remote(i))),
  };
  const downloads = {
    setTracks: vi.fn(async () => {}),
    prepare: vi.fn(async () => ({ data: new ArrayBuffer(4) })),
    preload: vi.fn(async () => {}),
    save: vi.fn(async () => {}),
    retain: vi.fn(),
    readyIds: vi.fn((): string[] => []),
    offlineIds: vi.fn((): string[] => []),
    waitingForRateLimit: vi.fn(() => false),
  };
  const save = vi.fn();
  const online = vi.fn(() => true);
  const mix = new MagicMix(state as unknown as Player, archive as unknown as LibraryArchive,
    downloads as unknown as MagicDownloads, {
      changed: vi.fn(),
      syncQueue: () => {
        const current = state.track;
        state.playlist = mix.project(queue);
        state.index = state.playlist.findIndex((track) => track.id === current?.id);
        // Player retains the current track when an edit removes it from the supplied playlist.
        if (current && state.index < 0) {
          state.playlist = [current, ...state.playlist];
          state.index = 0;
        }
        mix.playerChanged();
      },
      save, reference: () => undefined, measured: (track) => track, online,
    });

  const play = (id: string) => {
    state.index = state.playlist.findIndex((track) => track.id === id);
    mix.trackChanged();
  };
  return { mix, state, downloads, archive, save, play, online };
}

describe('Magic Mix queue', () => {
  it('creates a draft without fetching audio, plays 64 distinct tracks, and resumes the ordinary queue', async () => {
    const { mix, state, downloads, save, play } = setup();
    mix.action('generate');
    await vi.waitFor(() => expect(mix.view().busy).toBe(false));
    const tracks = mix.view().tracks.map((track) => track.id);
    expect(new Set(tracks).size).toBe(64);
    expect(save).toHaveBeenCalledOnce();
    expect(downloads.preload).not.toHaveBeenCalled();

    mix.action('play');
    mix.action('play');
    expect(state.playlist.map((track) => track.id)).toEqual(['previous', 'current', ...tracks, 'next', 'last']);
    expect(state.setAutoDj.mock.calls).toEqual([[true]]);
    expect(state.playIndex).not.toHaveBeenCalled();
    expect(downloads.preload.mock.calls).toHaveLength(3);

    play(tracks.at(-1)!);
    expect(mix.view()).toMatchObject({ active: true, consumed: 63, playingId: tracks.at(-1) });
    play('next');
    expect(state.playlist.map((track) => track.id)).toEqual(['previous', 'current', 'next', 'last']);
    expect(state.track.id).toBe('next');
    expect(state.setAutoDj.mock.calls).toEqual([[true], [false]]);
  });

  it('keeps an incoming deck intact when the mix is removed mid-transition', async () => {
    const { mix, state, play } = setup();
    await mix.restore(Array.from({ length: 64 }, (_, i) => remote(i)));
    mix.action('play');
    play(remote(0).id);
    state.mix = { seek: false };
    mix.action('remove');
    expect(state.setAutoDj.mock.calls).toEqual([[true]]);
    expect(state.playlist.map((track) => track.id)).toEqual(['previous', 'current', remote(0).id, remote(1).id, 'next', 'last']);
    state.mix = null;
    play(remote(1).id);
    mix.playerChanged();
    expect(state.setAutoDj.mock.calls).toEqual([[true], [false]]);
    expect(state.playlist.map((track) => track.id)).toEqual(['previous', 'current', remote(1).id, 'next', 'last']);
    play('next');
    expect(state.playlist.map((track) => track.id)).toEqual(['previous', 'current', 'next', 'last']);
  });

  it('inserts the mix after an ordinary transition that already started', async () => {
    const { mix, state, play } = setup();
    await mix.restore(Array.from({ length: 64 }, (_, i) => remote(i)));
    state.mix = { seek: false };
    mix.action('play');
    expect(state.playlist.slice(0, 4).map((track) => track.id))
      .toEqual(['previous', 'current', 'next', remote(0).id]);
    state.mix = null;
    play('next');
    expect(mix.view().active).toBe(true);
    play(remote(0).id);
    expect(mix.view().playingId).toBe(remote(0).id);
  });

  it('replaces a broken track in place and continues immediately on playback failure', async () => {
    const { mix, state } = setup();
    await mix.restore(Array.from({ length: 64 }, (_, i) => remote(i)));
    mix.action('play');
    state.index = 2;
    state.track.onLoadError?.('play');
    await vi.waitFor(() => expect(state.playIndex).toHaveBeenCalledOnce());
    const tracks = mix.view().tracks;
    expect(tracks).toHaveLength(64);
    expect(tracks[0].id).not.toBe(remote(0).id);
    expect(tracks.slice(1).map(({ id }) => id)).toEqual(Array.from({ length: 63 }, (_, i) => remote(i + 1).id));
    expect(state.track.id).toBe(tracks[0].id);
  });

  it('shares one repair when playback and an offline download fail on the same slot', async () => {
    const { mix, state, downloads, archive } = setup();
    const tracks = Array.from({ length: 64 }, (_, i) => remote(i));
    await mix.restore(tracks);
    mix.action('play');
    let finish!: (tracks: CollectionTrack[]) => void;
    archive.sampleMagicMix.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    downloads.save.mockRejectedValueOnce(new Error('Missing audio'));
    mix.action('download');
    await vi.waitFor(() => expect(archive.sampleMagicMix).toHaveBeenCalledOnce());
    state.playlist[2].onLoadError?.('preload');
    expect(archive.sampleMagicMix).toHaveBeenCalledOnce();
    finish([remote(64)]);
    await vi.waitFor(() => expect(mix.view().downloading).toBe(false));
    expect(mix.view()).toMatchObject({ active: true, tracks: [remote(64), ...tracks.slice(1)] });
    expect(downloads.save).toHaveBeenCalledWith(remote(64), expect.any(AbortSignal));
  });

  it('continues with the ordinary successor when the next Magic Mix file is missing offline', async () => {
    const { mix, state, online } = setup();
    await mix.restore(Array.from({ length: 64 }, (_, i) => remote(i)));
    mix.action('play');
    online.mockReturnValue(false);
    state.index = 2;
    state.track.onLoadError?.('play');
    await vi.waitFor(() => expect(state.track.id).toBe('next'));
    expect(mix.view()).toMatchObject({ active: false, message: expect.stringContaining('Connection lost') });
    expect(state.autoDj).toBe(false);
  });

  it('keeps a track that starts playing while its download replacement is being looked up', async () => {
    const { mix, downloads, archive, play } = setup();
    const tracks = Array.from({ length: 64 }, (_, i) => remote(i));
    await mix.restore(tracks);
    mix.action('play');
    let finish!: (tracks: CollectionTrack[]) => void;
    archive.sampleMagicMix.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    downloads.save.mockRejectedValueOnce(new Error('Missing audio'));
    mix.action('download');
    await vi.waitFor(() => expect(archive.sampleMagicMix).toHaveBeenCalledOnce());
    play(tracks[0].id);
    finish([remote(64)]);
    await vi.waitFor(() => expect(mix.view().downloading).toBe(false));
    expect(mix.view()).toMatchObject({ active: true, playingId: tracks[0].id, tracks });
  });

  it('reports the number of upcoming tracks that fit in the preload buffer', async () => {
    const { mix, downloads } = setup();
    const tracks = Array.from({ length: 64 }, (_, i) => remote(i));
    await mix.restore(tracks);
    downloads.readyIds.mockReturnValue(tracks.slice(0, 5).map(({ id }) => id));
    mix.action('preload');
    await vi.waitFor(() => expect(mix.view().downloading).toBe(false));
    expect(mix.view().message).toBe('5 of 8 upcoming tracks ready.');
  });

  it('plays a saved mix offline and respects a user change to Auto DJ', async () => {
    const { mix, state, downloads, online } = setup();
    await mix.restore(Array.from({ length: 64 }, (_, i) => remote(i)));
    online.mockReturnValue(false);
    downloads.readyIds.mockReturnValue([remote(0).id]);
    state.playing = false;
    mix.action('play');
    expect(state.playIndex).toHaveBeenCalledWith(2);
    state.setAutoDj(false);
    mix.playerChanged();
    state.setAutoDj(true);
    mix.playerChanged();
    mix.action('remove');
    expect(state.autoDj).toBe(true);
  });
});
