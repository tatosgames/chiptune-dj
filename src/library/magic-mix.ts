import { AppError } from '../errors';
import { reportError } from '../error-center';
import type { LibraryArchive } from './archive';
import type { CollectionTrack } from './collection';
import type { MagicDownloads } from './magic-downloads';
import { selectMagicTracks } from './magic-selection';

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
}

export const MAGIC_MIX_SIZE = 64;
const PRELOAD_SIZE = 8;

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
    const ready = this.downloads.readyIds();
    const readySet = new Set(ready);
    const online = this.host.online();
    return {
      tracks: this.tracks.map((track) => ({
        ...this.host.measured(track),
        playable: track.playable && (online || readySet.has(track.id)),
      })),
      busy: this.busy,
      downloading: !!this.batch,
      savingOffline: this.batch?.offline ?? false,
      ready,
      offline: this.downloads.offlineIds(),
      message: this.downloads.waitingForRateLimit()
        ? 'Server limit reached. Downloads will resume automatically.' : this.message || undefined,
    };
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
      const candidates = await this.archive.sampleMagicMix(new AbortController().signal);
      const excluded = new Set([...this.host.queuedIds(), ...this.tracks.map(({ id }) => id)]);
      const tracks = selectMagicTracks(candidates.map((track) => this.host.measured(track)), MAGIC_MIX_SIZE, this.host.reference(), excluded);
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
    const scoped = selected ? this.tracks.filter(({ id }) => selected.has(id)) : this.tracks;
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
          : tracks.length === this.tracks.length ? 'Mix saved for offline listening.' : 'Selection saved for offline listening.';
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
