import { AppError } from '../errors';
import { reportError } from '../error-center';
import type { LibraryArchive } from './archive';
import { favoriteRecord, isShortTrack, type CollectionTrack } from './collection';
import type { MagicDownloads } from './magic-downloads';
import { selectMagicTracks } from './magic-selection';
import type { MagicSelectionRequest } from './magic-selection-worker';

export type MagicMixAction = 'generate' | 'preload' | 'download' | 'cancel';

export interface MagicMixViewState {
  tracks: CollectionTrack[];
  busy: boolean;
  downloading: boolean;
  savingOffline?: boolean;
  ready: string[];
  offline: string[];
  message?: string;
}

interface MagicMixHost {
  changed(): void;
  save(tracks: CollectionTrack[]): void;
  measured(track: CollectionTrack): CollectionTrack;
  reference(): CollectionTrack | undefined;
  online(): boolean;
  queuedIds(): readonly string[];
  hiddenCollections?(): ReadonlySet<string>;
}

export const MAGIC_MIX_SIZE = 64;
const PRELOAD_SIZE = 8;

async function rankTracks(request: MagicSelectionRequest): Promise<CollectionTrack[]> {
  if (typeof Worker === 'undefined') {
    const { candidates, count, anchor, excluded } = request;
    return selectMagicTracks(candidates, count, anchor, excluded);
  }
  const worker = new Worker(new URL('./magic-selection-worker.ts', import.meta.url), { type: 'module' });
  try {
    return await new Promise<CollectionTrack[]>((resolve, reject) => {
      worker.onmessage = ({ data }: MessageEvent<CollectionTrack[]>) => resolve(data);
      worker.onerror = (event) => {
        event.preventDefault();
        reject(new AppError('UNEXPECTED', 'Magic Mix selection could not be completed.', {
          details: { message: event.message },
        }));
      };
      worker.onmessageerror = () => reject(new AppError('UNEXPECTED', 'Magic Mix selection could not be completed.'));
      // The current track can carry local playback methods in addition to its metadata.
      worker.postMessage({ ...request, anchor: request.anchor && favoriteRecord(request.anchor) });
    });
  } finally {
    worker.terminate();
  }
}

export class MagicMix {
  private tracks: CollectionTrack[] = [];
  private busy = false;
  private batch?: { controller: AbortController; offline: boolean };
  private message = '';

  constructor(
    private readonly archive: Pick<LibraryArchive, 'sampleMagicMix'>,
    private readonly downloads: Pick<MagicDownloads, 'setTracks' | 'readyIds' | 'offlineIds' |
      'waitingForRateLimit' | 'preload' | 'save'>,
    private readonly host: MagicMixHost,
  ) {}

  async restore(tracks: CollectionTrack[]): Promise<void> {
    this.tracks = tracks.slice(0, MAGIC_MIX_SIZE);
    await this.downloads.setTracks(this.tracks);
  }

  view(): MagicMixViewState {
    const tracks = this.eligibleTracks();
    const ids = new Set(tracks.map(({ id }) => id));
    const ready = this.downloads.readyIds().filter((id) => ids.has(id));
    const readySet = new Set(ready);
    const online = this.host.online();
    return {
      tracks: tracks.map((track) => ({
        ...track,
        playable: track.playable && (online || readySet.has(track.id)),
      })),
      busy: this.busy,
      downloading: !!this.batch,
      savingOffline: this.batch?.offline ?? false,
      ready,
      offline: this.downloads.offlineIds().filter((id) => ids.has(id)),
      message: this.downloads.waitingForRateLimit()
        ? 'Server limit reached. Downloads will resume automatically.' : this.message || undefined,
    };
  }

  private eligibleTracks(): CollectionTrack[] {
    return this.tracks.map((track) => this.host.measured(track)).filter((track) => !isShortTrack(track.durationMs));
  }

  action(action: MagicMixAction, selected?: ReadonlySet<string>): void {
    switch (action) {
      case 'generate': void this.generate(); break;
      case 'preload': void this.runBatch(false, selected); break;
      case 'download': void this.runBatch(true, selected); break;
      case 'cancel': this.cancelBatch(); break;
    }
  }

  private async generate(): Promise<void> {
    if (this.busy) return;
    if (!this.host.online()) {
      this.message = 'Connect to create a new Magic Mix.';
      this.host.changed();
      return;
    }
    this.busy = true;
    this.message = '';
    this.host.changed();
    try {
      const sampled = await this.archive.sampleMagicMix(new AbortController().signal, this.host.hiddenCollections?.() ?? new Set());
      const candidates = sampled.map((track) => this.host.measured(track)).filter((track) => !isShortTrack(track.durationMs));
      const anchor = this.host.reference();
      const previous = this.tracks.map(({ id }) => id);
      let queued = new Set(this.host.queuedIds());
      let tracks: CollectionTrack[];
      do {
        tracks = await rankTracks({ candidates, count: MAGIC_MIX_SIZE, anchor, excluded: new Set([...queued, ...previous]) });
        queued = new Set(this.host.queuedIds());
        // Adding to the queue while the worker runs must not commit an already queued track.
      } while (tracks.some(({ id }) => queued.has(id)));
      if (tracks.length < MAGIC_MIX_SIZE) throw new AppError('CORRUPT_FILE', 'Not enough tracks to create a full mix.');
      this.cancelBatch(false);
      this.tracks = tracks;
      this.host.save(tracks);
      await this.downloads.setTracks(tracks);
    } catch (error) {
      this.message = reportError(error, 'library.magicMix.generate').message;
    } finally {
      this.busy = false;
      this.host.changed();
    }
  }

  private async runBatch(offline: boolean, selected?: ReadonlySet<string>): Promise<void> {
    if (this.batch || this.busy) return;
    const eligible = this.eligibleTracks();
    const scoped = selected ? eligible.filter(({ id }) => selected.has(id)) : eligible;
    const tracks = offline ? scoped : scoped.slice(0, PRELOAD_SIZE);
    if (!tracks.length) return;
    const controller = new AbortController();
    const batch = this.batch = { controller, offline };
    this.message = '';
    this.host.changed();
    const prepare = (track: CollectionTrack) => offline
      ? this.downloads.save(track, controller.signal)
      : this.downloads.preload(track, 'normal', controller.signal);
    try {
      let next = 0;
      const run = async () => {
        while (next < tracks.length && !controller.signal.aborted) {
          const track = tracks[next++];
          try {
            await prepare(track);
          } catch (error) {
            if (controller.signal.aborted) return;
            if (!this.host.online() || (error instanceof AppError && error.code === 'STORAGE_FAILED')) throw error;
            reportError(error, 'library.magicMix.batchTrack', { id: track.id, offline });
          }
        }
      };
      await Promise.all([run(), run()]);
      if (controller.signal.aborted) return;
      const available = new Set(offline ? this.downloads.offlineIds() : this.downloads.readyIds());
      const count = tracks.filter(({ id }) => available.has(id)).length;
      if (offline) {
        this.message = count < tracks.length ? 'Some tracks are still missing. Try again to continue.'
          : tracks.length === eligible.length ? 'Mix saved for offline listening.' : 'Selection saved for offline listening.';
      } else {
        this.message = count === tracks.length ? 'Upcoming tracks ready.' : `${count} of ${tracks.length} upcoming tracks ready.`;
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        this.message = reportError(error, `library.magicMix.${offline ? 'download' : 'preload'}`).message;
      }
    } finally {
      if (this.batch === batch) {
        this.cancelBatch(false);
        this.host.changed();
      }
    }
  }

  private cancelBatch(notify = true): void {
    if (!this.batch) return;
    this.batch.controller.abort();
    this.batch = undefined;
    if (notify) {
      this.message = 'Download paused.';
      this.host.changed();
    }
  }
}
