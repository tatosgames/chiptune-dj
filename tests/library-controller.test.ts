import { describe, expect, it, vi } from 'vitest';
import type { Mixer } from '../src/audio/mixer';
import type { Player, Track } from '../src/dj/player';
import { LibraryController } from '../src/library/controller';
import type { Library, LibraryTrack, MagicAudio } from '../src/library/library';
import type { CollectionState, CollectionTrack } from '../src/library/collection';
import type { LibraryView } from '../src/ui/library-view';
import { LibraryArchive, type ArchivePage } from '../src/library/archive';
import { OnlineLibrary } from '../src/library/online';

type ViewActions = ConstructorParameters<typeof LibraryView>[0];
const view = vi.hoisted(() => ({ render: vi.fn(), open: vi.fn(), close: vi.fn(), actions: null as ViewActions | null }));

vi.mock('../src/ui/library-view', () => ({
  LibraryView: class {
    render = view.render;
    open = view.open;
    close = view.close;
    dispose = vi.fn();
    constructor(actions: ViewActions) { view.actions = actions; }
  },
}));

vi.mock('../src/error-center', () => ({
  reportError: vi.fn((error: Error) => ({ message: error.message })),
}));

const catalogTrack = (id: string): LibraryTrack => ({
  id, name: id, ext: 'MID', source: 'catalog', playable: true, getData: async () => new ArrayBuffer(4),
});

const onlineTrack = (name: string): CollectionTrack => ({
  id: `chiptune:${name}`, name, ext: 'MID', source: 'online', playable: true,
  description: `MIDI/${name}.mid`, page: `https://chiptune.app/?play=${name}`,
});

function setup() {
  const current = catalogTrack('current');
  const next = catalogTrack('next');
  const other = catalogTrack('other');
  const offline = new Map<string, MagicAudio>();
  let durable: CollectionState | undefined;
  const library = {
    addFiles: vi.fn(async () => 1),
    importOnline: vi.fn(async () => true),
    setTracks: vi.fn(async () => []),
    catalogTracks: vi.fn(async () => [current, next, other]),
    localTracks: vi.fn(async (): Promise<LibraryTrack[]> => []),
    collectionState: vi.fn(async (): Promise<CollectionState> => ({ favorites: [], queue: [current.id, next.id] })),
    saveCollection: vi.fn<(state: CollectionState) => Promise<void>>(async () => {}),
    modifyCollection: vi.fn(async (apply: (state: CollectionState) => CollectionState) => {
      const current = durable ?? await library.collectionState.mock.results[0].value;
      const next = apply(current);
      await library.saveCollection(next);
      return durable = next;
    }),
    magicAudioKeys: vi.fn(async () => [...offline.keys()]),
    readMagicAudio: vi.fn(async (key: string) => offline.get(key)),
    saveMagicAudio: vi.fn(async (key: string, audio: MagicAudio) => { offline.set(key, audio); }),
  };
  const playlist = [current, next].map(({ id, name, ext, getData }): Track => ({ id, name, ext, getData, source: 'set' }));
  const player = {
    active: 0, onChange: vi.fn(() => vi.fn()), onTrackChange: vi.fn(), setPlaylist: vi.fn<(tracks: Track[]) => void>(),
    playIndex: vi.fn(), setAutoDj: vi.fn(),
    playlist, track: playlist[0], mix: null as { seek: boolean } | null, index: 0,
  };
  const mixer = { state: [{ loaded: false }] };
  const controller = new LibraryController(library as unknown as Library, player as unknown as Player, mixer as unknown as Mixer);
  return {
    controller, library, player, current, next, other, offline, actions: view.actions!,
    get durable() { return durable; },
    set durable(state) { durable = state; },
  };
}

describe('library controller', () => {
  it('detaches network and player callbacks and cancels a storage read retry on disposal', async () => {
    vi.useFakeTimers();
    const network = new EventTarget();
    vi.stubGlobal('window', network);
    try {
      const { controller, player, library } = setup();
      library.collectionState.mockRejectedValueOnce(new DOMException('Connection closed', 'InvalidStateError'));
      await controller.init();
      const unsubscribe = player.onChange.mock.results[0].value;
      const remove = vi.spyOn(network, 'removeEventListener');
      controller.dispose();
      controller.dispose();
      network.dispatchEvent(new Event('online'));
      await vi.advanceTimersByTimeAsync(500);
      expect(unsubscribe).toHaveBeenCalledOnce();
      expect(remove.mock.calls.map(([type]) => type).sort()).toEqual(['offline', 'online']);
      expect(library.collectionState).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });
  it('finishes audio before fetching required companions and leaves failed imports out of the queue', async () => {
    const app = setup();
    const { controller, library, player, actions } = app;
    const track = { ...onlineTrack('needs-bank'), ext: 'MDX' };
    const data = new ArrayBuffer(8);
    let finishAudio!: (value: ArrayBuffer) => void;
    const download = vi.spyOn(OnlineLibrary.prototype, 'download')
      .mockImplementationOnce(() => new Promise((resolve) => { finishAudio = resolve; }));
    const companions = vi.spyOn(OnlineLibrary.prototype, 'companions').mockRejectedValueOnce(new Error('Missing bank'));
    try {
      await controller.init();
      controller.open({} as HTMLElement);
      const currentQueue = player.setPlaylist.mock.lastCall;
      actions.onOnlineImport(track);
      expect(download).toHaveBeenCalledWith(track);
      expect(companions).not.toHaveBeenCalled();
      finishAudio(data);
      await vi.waitFor(() => expect(view.render.mock.lastCall?.[0]).toMatchObject({ message: 'Missing bank' }));
      expect(companions).toHaveBeenCalledWith(track);
      expect(library.importOnline).not.toHaveBeenCalled();
      expect(player.setPlaylist.mock.lastCall).toBe(currentQueue);
    } finally {
      download.mockRestore();
      companions.mockRestore();
    }
  });

  it('replays edits over the durable state after a temporary storage failure', async () => {
    const app = setup();
    const { controller, library, current, next, other, actions } = app;
    await controller.init();
    library.modifyCollection.mockRejectedValueOnce(new DOMException('Connection closed', 'InvalidStateError'));
    controller.removeFromQueue(current.id);
    actions.onLike(next);
    // Another tab writes while this tab's connection is unavailable.
    app.durable = { favorites: [other], queue: [current.id, next.id, other.id] };
    await vi.waitFor(() => expect(app.durable).toEqual({
      favorites: [other, expect.objectContaining({ id: next.id })],
      queue: [next.id, other.id], queuedOnline: undefined,
    }));
    expect(library.modifyCollection).toHaveBeenCalledTimes(2);
  });

  it('restores favorites and queue after a temporary initial storage read failure', async () => {
    const { controller, library, player, next, other } = setup();
    library.collectionState.mockRejectedValueOnce(new DOMException('Connection closed', 'InvalidStateError'));
    library.collectionState.mockResolvedValue({ favorites: [other], queue: [next.id] });
    await controller.init();
    controller.open({} as HTMLElement);
    await vi.waitFor(() => {
      expect(player.setPlaylist.mock.lastCall?.[0].map(({ id }) => id)).toEqual([next.id]);
      expect(view.render).toHaveBeenLastCalledWith(expect.objectContaining({ favorites: [other] }));
    });
    expect(library.collectionState).toHaveBeenCalledTimes(2);
  });

  it('omits metadata-only releases from Tracks while preserving saved credits', async () => {
    const { controller, library, current, next } = setup();
    const linked = {
      ...catalogTrack('catalog:chipdisk'), playable: false, unavailable: true, page: 'https://demozoo.org/music/182179/',
    };
    library.catalogTracks.mockResolvedValue([current, next, linked]);
    library.collectionState.mockResolvedValue({ favorites: [linked], queue: [current.id, next.id] });
    await controller.init();
    controller.open({} as HTMLElement);
    expect(view.render).toHaveBeenLastCalledWith(expect.objectContaining({
      tracks: [current, next],
      favorites: [linked],
    }));
  });

  it('omits known short tracks from Tracks and Favorites and picks from the remaining queue candidates', async () => {
    const { controller, library, player, current, next, other } = setup();
    const short = { ...current, durationMs: 19_999 };
    const atLimit = { ...next, durationMs: 20_000 };
    const favorites = [short, atLimit, other];
    library.catalogTracks.mockResolvedValue(favorites);
    library.collectionState.mockResolvedValue({ favorites, queue: [] });
    await controller.init();
    controller.open({} as HTMLElement);

    expect(view.render).toHaveBeenLastCalledWith(expect.objectContaining({
      tracks: [atLimit, other],
      favorites: [atLimit, other],
    }));
    expect(player.setPlaylist.mock.lastCall?.[0].map(({ id }) => id)).toEqual(expect.arrayContaining([next.id, other.id]));
    expect(library.saveCollection).toHaveBeenCalledWith({ favorites, queue: expect.arrayContaining([next.id, other.id]) });
  });

  it('starts a new queue with four random playable tracks and saves the selection', async () => {
    const { controller, library, player } = setup();
    const candidates = ['a', 'b', 'c', 'd', 'e', 'f'].map(catalogTrack);
    library.catalogTracks.mockResolvedValue(candidates);
    library.collectionState.mockResolvedValue({ favorites: [], queue: [] });

    await controller.init();

    const queued = player.setPlaylist.mock.lastCall?.[0].map(({ id }) => id) ?? [];
    expect(queued).toHaveLength(4);
    expect(new Set(queued).size).toBe(4);
    expect(queued.every((id) => candidates.some((track) => track.id === id))).toBe(true);
    expect(library.saveCollection).toHaveBeenCalledWith({ favorites: [], queue: queued });
  });

  it('remembers a decoded short track and prunes the queue after the deck callback', async () => {
    const { controller, library, player, current, next, other } = setup();
    library.collectionState.mockResolvedValue({ favorites: [next], queue: [current.id, next.id] });
    await controller.init();
    controller.open({} as HTMLElement);
    const [, queued] = player.setPlaylist.mock.lastCall![0];

    queued.onDuration?.(0);
    queued.onDuration?.(20_000);
    expect(player.setPlaylist).toHaveBeenCalledTimes(1);
    queued.onDuration?.(12_300);
    expect(player.setPlaylist).toHaveBeenCalledTimes(1);

    await vi.waitFor(() => expect(library.saveCollection).toHaveBeenCalledWith({
      favorites: [next], queue: [current.id], queuedOnline: undefined, shortTrackDurations: { [next.id]: 12_300 },
    }));
    expect(player.setPlaylist.mock.lastCall?.[0].map(({ id }) => id)).toEqual([current.id]);
    expect(view.render).toHaveBeenLastCalledWith(expect.objectContaining({ tracks: [current, other], favorites: [] }));
  });

  it('excludes previously measured short tracks from saved queues and archive rows', async () => {
    const { controller, library, player, current, next, other, actions } = setup();
    const unknownOnlineTrack = onlineTrack('unknown');
    const knownShortOnlineTrack = onlineTrack('short');
    library.collectionState.mockResolvedValue({
      favorites: [next], queue: [current.id, next.id, knownShortOnlineTrack.id],
      queuedOnline: [knownShortOnlineTrack],
      shortTrackDurations: { [next.id]: 1_000, [knownShortOnlineTrack.id]: 18_000 },
    });
    const search = vi.spyOn(LibraryArchive.prototype, 'search').mockResolvedValue({
      path: '', page: 0, pages: 1, total: 2, directories: [], tracks: [knownShortOnlineTrack, unknownOnlineTrack], matches: 2,
    });
    try {
      await controller.init();
      controller.open({} as HTMLElement);
      actions.onArchiveBrowse(0, 0, { query: 'music', format: '' });
      await vi.waitFor(() => expect(view.render).toHaveBeenLastCalledWith(expect.objectContaining({
        tracks: [current, other],
        favorites: [],
        archive: expect.objectContaining({ tracks: [unknownOnlineTrack] }),
      })));
      expect(player.setPlaylist.mock.lastCall?.[0].map(({ id }) => id)).toEqual([current.id]);
    } finally {
      search.mockRestore();
    }
  });

  it('requeues a local replacement and ignores duration callbacks from the old bytes', async () => {
    const { controller, library, player } = setup();
    const local = { ...catalogTrack('local:same.mod:1'), source: 'local' as const, fileRevision: 'old' };
    const replacement = { ...local, fileRevision: 'new' };
    library.catalogTracks.mockResolvedValue([]);
    library.localTracks.mockResolvedValue([local]);
    library.collectionState.mockResolvedValue({ favorites: [local], queue: [local.id] });
    await controller.init();
    controller.open({} as HTMLElement);
    const oldTrack = player.setPlaylist.mock.lastCall![0][0];
    oldTrack.onDuration?.(1_000);
    await vi.waitFor(() => expect(player.setPlaylist.mock.lastCall?.[0]).toEqual([]));

    library.localTracks.mockResolvedValue([replacement]);
    await controller.addFiles([new File([Uint8Array.of(2)], 'same.mod')]);
    const newTrack = player.setPlaylist.mock.lastCall![0][0];
    expect(newTrack.id).toBe(local.id);
    oldTrack.onDuration?.(1_100);
    await Promise.resolve();
    expect(view.render).toHaveBeenLastCalledWith(expect.objectContaining({ tracks: [replacement], favorites: [replacement] }));

    newTrack.onDuration?.(1_200);
    await vi.waitFor(() => expect(library.saveCollection).toHaveBeenLastCalledWith(expect.objectContaining({
      queue: [], shortTrackDurations: { [local.id]: 1_200 }, shortTrackRevisions: { [local.id]: 'new' },
    })));
  });

  it('uses only valid numeric BPM and key cache values for catalog tracks', async () => {
    const saved: Record<string, string> = {
      'chiptune-dj.bpms': JSON.stringify({ current: 40, next: 300, other: '120' }),
      'chiptune-dj.keys': JSON.stringify({ current: 0, next: 23, other: 12.5 }),
    };
    vi.stubGlobal('localStorage', { getItem: (key: string) => saved[key] ?? null });
    try {
      const { controller, current, next, other } = setup();
      await controller.init();
      controller.open({} as HTMLElement);
      expect(view.render).toHaveBeenLastCalledWith(expect.objectContaining({
        tracks: [
          { ...current, bpm: { min: 40, max: 40 }, estimated: true, key: 0 },
          { ...next, bpm: { min: 300, max: 300 }, estimated: true, key: 23 },
          other,
        ],
      }));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps archive search rows on screen until the next search finishes', async () => {
    const { controller, current, other, actions } = setup();
    const page = (track: LibraryTrack): ArchivePage => ({
      path: '', page: 0, pages: 1, total: 2, directories: [], tracks: [track], matches: 1,
    });
    let finish!: (value: ArchivePage) => void;
    const pending = new Promise<ArchivePage>((resolve) => { finish = resolve; });
    const search = vi.spyOn(LibraryArchive.prototype, 'search')
      .mockResolvedValueOnce(page(current)).mockReturnValueOnce(pending);
    try {
      await controller.init();
      controller.open({} as HTMLElement);
      actions.onArchiveBrowse(0, 0, { query: 'first', format: '' });
      await Promise.resolve();
      actions.onArchiveBrowse(0, 0, { query: 'second', format: '' });
      expect(view.render).toHaveBeenLastCalledWith(expect.objectContaining({
        archiveLoading: true, archive: expect.objectContaining({ tracks: [current] }),
      }));
      finish(page(other));
      await Promise.resolve();
      expect(view.render).toHaveBeenLastCalledWith(expect.objectContaining({
        archiveLoading: false, archive: expect.objectContaining({ tracks: [other] }),
      }));
    } finally {
      search.mockRestore();
    }
  });

  it('ignores a superseded archive result even when the source ignores abort', async () => {
    const { controller, current, other, actions } = setup();
    const page = (track: LibraryTrack): ArchivePage => ({
      path: '', page: 0, pages: 1, total: 1, directories: [], tracks: [track], matches: 1,
    });
    let finish!: (value: ArchivePage) => void;
    const pending = new Promise<ArchivePage>((resolve) => { finish = resolve; });
    const search = vi.spyOn(LibraryArchive.prototype, 'search')
      .mockReturnValueOnce(pending).mockResolvedValueOnce(page(other));
    try {
      await controller.init();
      controller.open({} as HTMLElement);
      actions.onArchiveBrowse(0, 0, { query: 'first', format: '' });
      actions.onArchiveBrowse(0, 0, { query: 'second', format: '' });
      await Promise.resolve();
      expect(search.mock.calls[0][3].aborted).toBe(true);
      expect(view.render).toHaveBeenLastCalledWith(expect.objectContaining({
        archiveLoading: false, archive: expect.objectContaining({ tracks: [other] }),
      }));
      finish(page(current));
      await pending;
      expect(view.render).toHaveBeenLastCalledWith(expect.objectContaining({
        archiveLoading: false, archive: expect.objectContaining({ tracks: [other] }),
      }));
    } finally {
      search.mockRestore();
    }
  });

  it('discards deferred archive queries on new input and after closing the library', async () => {
    const network = new EventTarget();
    vi.stubGlobal('window', network);
    const search = vi.spyOn(LibraryArchive.prototype, 'search').mockRejectedValue(new TypeError('Network unavailable'));
    try {
      const { controller, actions } = setup();
      await controller.init();
      controller.open({} as HTMLElement);
      actions.onArchiveBrowse(0, 0, { query: 'first', format: '' });
      await Promise.resolve();
      expect(view.render).toHaveBeenLastCalledWith(expect.objectContaining({ archiveError: expect.any(String) }));
      // The input changed, but Browse has not yet submitted the debounced query.
      actions.onRemoteQueryChanged();
      expect(view.render).toHaveBeenLastCalledWith(expect.objectContaining({ archiveError: undefined }));
      network.dispatchEvent(new Event('online'));
      expect(search).toHaveBeenCalledTimes(1);

      actions.onArchiveBrowse(0, 0, { query: 'second', format: '' });
      await Promise.resolve();
      network.dispatchEvent(new Event('online'));
      network.dispatchEvent(new Event('online'));
      await Promise.resolve();
      expect(search).toHaveBeenCalledTimes(3);
      network.dispatchEvent(new Event('online'));
      expect(search).toHaveBeenCalledTimes(3);

      actions.onArchiveBrowse(0, 0, { query: 'third', format: '' });
      await Promise.resolve();
      actions.onClose();
      controller.open({} as HTMLElement);
      network.dispatchEvent(new Event('online'));
      expect(search).toHaveBeenCalledTimes(4);
    } finally {
      search.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('keeps archive and online loading independent, then cancels both when closed', async () => {
    const { controller, current, actions } = setup();
    const page: ArchivePage = { path: '', page: 0, pages: 1, total: 1, directories: [], tracks: [current] };
    let finish!: (value: { items: CollectionTrack[]; total: number }) => void;
    const pending = new Promise<{ items: CollectionTrack[]; total: number }>((resolve) => { finish = resolve; });
    let finishArchive!: (value: ArchivePage) => void;
    const pendingArchive = new Promise<ArchivePage>((resolve) => { finishArchive = resolve; });
    const online = vi.spyOn(OnlineLibrary.prototype, 'search').mockReturnValueOnce(pending);
    const archive = vi.spyOn(LibraryArchive.prototype, 'browse').mockResolvedValueOnce(page).mockReturnValueOnce(pendingArchive);
    try {
      await controller.init();
      controller.open({} as HTMLElement);
      actions.onOnlineSearch('live');
      actions.onArchiveBrowse(0, 0);
      await Promise.resolve();
      expect(view.render).toHaveBeenLastCalledWith(expect.objectContaining({ archiveLoading: false, onlineLoading: true }));

      actions.onArchiveBrowse(0, 1);
      actions.onClose();
      expect(online.mock.calls[0][1]?.aborted).toBe(true);
      expect(archive.mock.calls[1][3].aborted).toBe(true);
      finish({ items: [onlineTrack('stale')], total: 1 });
      finishArchive(page);
      await Promise.all([pending, pendingArchive]);
      controller.open({} as HTMLElement);
      expect(view.render).toHaveBeenLastCalledWith(expect.objectContaining({
        archive: undefined, archiveLoading: false, onlineLoading: false, online: [],
      }));
    } finally {
      archive.mockRestore();
      online.mockRestore();
    }
  });

  it('opens the bundled catalog even when browser storage is unavailable', async () => {
    const { controller, library, current, actions } = setup();
    library.collectionState.mockRejectedValue(new Error('blocked'));
    library.localTracks.mockRejectedValue(new Error('blocked'));
    await controller.init();
    controller.open({} as HTMLElement);
    expect(view.render).toHaveBeenLastCalledWith(expect.objectContaining({
      tracks: expect.arrayContaining([current]), message: expect.stringMatching(/storage/i),
    }));
    actions.onLike(current);
    await Promise.resolve();
    expect(library.saveCollection).not.toHaveBeenCalled();
  });

  it.each(['current', 'incoming'] as const)('leaves the upcoming queue intact when replacing with only the %s track', async (phase) => {
    const { controller, current, next, actions, player, library } = setup();
    if (phase === 'incoming') player.mix = { seek: false };
    await controller.init();
    actions.onSelect(phase === 'incoming' ? next : current);
    actions.onQueue('replace');
    await Promise.resolve();
    expect(player.setPlaylist).toHaveBeenCalledOnce();
    expect(player.setPlaylist.mock.lastCall?.[0].map((t) => t.id)).toEqual([current.id, next.id]);
    expect(library.saveCollection).not.toHaveBeenCalled();
  });

  it('replaces upcoming tracks when the selection contains a usable track', async () => {
    const { controller, current, other, actions, player } = setup();
    await controller.init();
    actions.onSelect(current);
    actions.onSelect(other);
    actions.onQueue('replace');
    expect(player.setPlaylist.mock.lastCall?.[0].map((t) => t.id)).toEqual([other.id]);
  });

  it('queues the chosen Magic Mix tracks in draft order and restores them as ordinary offline-capable entries', async () => {
    view.close.mockClear();
    const download = vi.spyOn(OnlineLibrary.prototype, 'readAudio').mockResolvedValue({ data: new ArrayBuffer(8) });
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    vi.stubEnv('VITE_LIBRARY_WORKER_URL', '/api');
    try {
      const { controller, library, player, current, next, actions } = setup();
      const [first, skipped, last] = ['first', 'skipped', 'last'].map(onlineTrack);
      library.collectionState.mockResolvedValue({ favorites: [], queue: [current.id, next.id], magicMix: [first, skipped, last] });
      await controller.init();
      controller.open({} as HTMLElement);
      expect(view.render).toHaveBeenLastCalledWith(expect.objectContaining({
        magicSelectedIds: [first.id, skipped.id, last.id],
      }));

      // Reinserting a deselected item still follows the draft, rather than click order.
      actions.onSelect(first, 'magic');
      actions.onSelect(skipped, 'magic');
      actions.onSelect(first, 'magic');
      actions.onQueue('append', 'magic');
      expect(view.close).toHaveBeenCalledOnce();
      await vi.waitFor(() => expect(library.saveMagicAudio).toHaveBeenCalledTimes(2));
      expect(download.mock.calls.map(([track]) => track.id)).toEqual([first.id, last.id]);
      await vi.waitFor(() => expect(library.saveCollection).toHaveBeenCalledOnce());
      const saved = library.saveCollection.mock.lastCall![0];
      expect(saved.queue).toEqual([current.id, next.id, first.id, last.id]);
      expect(saved.queuedOnline?.map(({ id }) => id)).toEqual([first.id, last.id]);
      expect(player.setPlaylist.mock.lastCall?.[0].map(({ id }) => id)).toEqual(saved.queue);
      expect(player.playIndex).not.toHaveBeenCalled();
      expect(player.setAutoDj).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();

      vi.stubGlobal('navigator', { onLine: false });
      const restored = setup();
      const data = Uint8Array.of(1, 2, 3).buffer;
      const companion = Uint8Array.of(4, 5).buffer;
      restored.offline.set(JSON.stringify([first.id, first.ext]), { data, companions: { 'fixture.lib': companion } });
      restored.library.collectionState.mockResolvedValue({ ...saved, magicMix: [onlineTrack('new-draft')] });
      await restored.controller.init();
      const queue = restored.player.setPlaylist.mock.lastCall![0];
      expect(queue.map(({ id }) => id)).toEqual(saved.queue);
      await expect(queue[2].getAudio?.('high')).resolves.toEqual([data, { 'fixture.lib': companion }]);
      expect(download).toHaveBeenCalledTimes(2);
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      download.mockRestore();
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    }
  });

  it('replaces only the upcoming queue with the Magic Mix selection during a transition', async () => {
    view.close.mockClear();
    const download = vi.spyOn(OnlineLibrary.prototype, 'readAudio').mockResolvedValue({ data: new ArrayBuffer(8) });
    vi.stubEnv('VITE_LIBRARY_WORKER_URL', '/api');
    try {
      const { controller, library, player, current, next, other, actions } = setup();
      const picked = onlineTrack('replacement');
      library.collectionState.mockResolvedValue({
        favorites: [], queue: [current.id, next.id, other.id], magicMix: [picked],
      });
      await controller.init();
      player.mix = { seek: false };
      actions.onQueue('replace', 'magic');
      expect(view.close).toHaveBeenCalledOnce();
      await vi.waitFor(() => expect(library.saveMagicAudio).toHaveBeenCalledOnce());
      expect(download.mock.calls.map(([track]) => track.id)).toEqual([picked.id]);
      await vi.waitFor(() => expect(library.saveCollection).toHaveBeenCalledOnce());
      expect(library.saveCollection.mock.lastCall?.[0].queue).toEqual([current.id, next.id, picked.id]);
      expect(player.setPlaylist.mock.lastCall?.[0].map(({ id }) => id)).toEqual([current.id, next.id, picked.id]);
      expect(player.playIndex).not.toHaveBeenCalled();
      expect(player.setAutoDj).not.toHaveBeenCalled();
    } finally {
      download.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it('preselects a fresh mix without changing the existing Library selection or queue', async () => {
    vi.stubEnv('VITE_LIBRARY_WORKER_URL', '/api');
    const sample = vi.spyOn(LibraryArchive.prototype, 'sampleMagicMix')
      .mockResolvedValue(Array.from({ length: 64 }, (_, i) => onlineTrack(`pick-${i}`)));
    try {
      const { controller, library, player, current, next, other, actions } = setup();
      await controller.init();
      controller.open({} as HTMLElement);
      actions.onSelect(other);
      actions.onMagicMix?.('generate');
      await vi.waitFor(() => expect(library.saveCollection).toHaveBeenCalledOnce());
      const saved = library.saveCollection.mock.lastCall![0];
      const picks = saved.magicMix?.map(({ id }) => id);
      expect(picks).toHaveLength(64);
      expect(view.render).toHaveBeenLastCalledWith(expect.objectContaining({
        selectedIds: [other.id], magicSelectedIds: picks,
      }));
      expect(saved.queue).toEqual([current.id, next.id]);
      expect(player.setPlaylist).toHaveBeenCalledOnce();
      expect(player.playIndex).not.toHaveBeenCalled();
      expect(player.setAutoDj).not.toHaveBeenCalled();
    } finally {
      sample.mockRestore();
      vi.unstubAllEnvs();
    }
  });
});
