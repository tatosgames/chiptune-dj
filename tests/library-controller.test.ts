import { describe, expect, it, vi } from 'vitest';
import type { Mixer } from '../src/audio/mixer';
import type { Player, Track } from '../src/dj/player';
import { LibraryController } from '../src/library/controller';
import type { Library, LibraryTrack } from '../src/library/library';
import type { LibraryView } from '../src/ui/library-view';

type ViewActions = ConstructorParameters<typeof LibraryView>[0];
const view = vi.hoisted(() => ({ render: vi.fn(), open: vi.fn(), actions: null as ViewActions | null }));

vi.mock('../src/ui/library-view', () => ({
  LibraryView: class {
    render = view.render;
    open = view.open;
    constructor(actions: ViewActions) { view.actions = actions; }
  },
}));

vi.mock('../src/error-center', () => ({
  reportError: vi.fn((error: Error) => ({ message: error.message })),
}));

const catalogTrack = (id: string): LibraryTrack => ({
  id, name: id, ext: 'MID', source: 'catalog', playable: true, getData: async () => new ArrayBuffer(4),
});

function setup() {
  const current = catalogTrack('current');
  const next = catalogTrack('next');
  const other = catalogTrack('other');
  const library = {
    setTracks: vi.fn(async () => []),
    catalogTracks: vi.fn(async () => [current, next, other]),
    localTracks: vi.fn(async (): Promise<LibraryTrack[]> => []),
    collectionState: vi.fn(async () => ({ favorites: [], queue: [current.id, next.id] })),
    saveCollection: vi.fn(async () => {}),
  };
  const playlist = [current, next].map(({ id, name, ext, getData }): Track => ({ id, name, ext, getData, source: 'set' }));
  const player = {
    active: 0, onChange: vi.fn(), setPlaylist: vi.fn<(tracks: Track[]) => void>(),
    playlist, track: playlist[0], mix: null as { seek: boolean } | null, index: 0,
  };
  const mixer = { state: [{ loaded: false }] };
  const controller = new LibraryController(library as unknown as Library, player as unknown as Player, mixer as unknown as Mixer, vi.fn());
  return { controller, library, player, current, next, other, actions: view.actions! };
}

describe('library controller', () => {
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
});
