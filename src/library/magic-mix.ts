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

interface DownloadBatch {
  offline: boolean;
  tracks: CollectionTrack[];
  completed: Set<string>;
  fullMix: boolean;
  controller?: AbortController;
  interruption?: unknown;
}

async function rankTracks(request: MagicSelectionRequest, signal: AbortSignal): Promise<CollectionTrack[]> {
  signal.throwIfAborted();
  const { candidates, count, anchor, excluded } = request;
  if (typeof Worker === 'undefined') {
    return selectMagicTracks(candidates, count, anchor, excluded);
  }
  let worker: Worker | undefined;
  let abort: (() => void) | undefined;
  try {
    const active = worker = new Worker(new URL('./magic-selection-worker.ts', import.meta.url), { type: 'module' });
    return await new Promise<CollectionTrack[]>((resolve, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      active.onmessage = ({ data }: MessageEvent<CollectionTrack[]>) => resolve(data);
      active.onerror = (event) => {
        event.preventDefault();
        reject(new AppError('UNEXPECTED', 'Magic Mix selection could not be completed.', {
          details: { message: event.message },
        }));
      };
      active.onmessageerror = () => reject(new AppError('UNEXPECTED', 'Magic Mix selection could not be completed.'));
      // The current track can carry local playback methods in addition to its metadata.
      active.postMessage({ ...request, anchor: request.anchor && favoriteRecord(request.anchor) });
    });
  } catch (error) {
    signal.throwIfAborted();
    const tracks = selectMagicTracks(candidates, count, anchor, excluded);
    if (tracks.length < count) throw error;
    reportError(error, 'library.magicMix.rank', { alternative: 'local-ranking' }, 'recovered');
    return tracks;
  } finally {
    if (abort) signal.removeEventListener('abort', abort);
    worker?.terminate();
  }
}

export class MagicMix {
  private tracks: CollectionTrack[] = [];
  private busy = false;
  private batch?: DownloadBatch;
  private message = '';
  private generation?: AbortController;
  private disposed = false;

  constructor(
    private readonly archive: Pick<LibraryArchive, 'sampleMagicMix'>,
    private readonly downloads: Pick<MagicDownloads, 'setTracks' | 'readyIds' | 'offlineIds' |
      'waitingForRateLimit' | 'preload' | 'save'>,
    private readonly host: MagicMixHost,
  ) {}

  async restore(tracks: CollectionTrack[]): Promise<void> {
    if (this.disposed) return;
    this.cancelBatch(false);
    this.tracks = tracks.slice(0, MAGIC_MIX_SIZE);
    await this.downloads.setTracks(this.tracks);
  }

  clearMessage(): void {
    this.message = '';
  }

  dispose(): void {
    this.disposed = true;
    this.generation?.abort();
    this.cancelBatch(false);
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
    if (this.disposed) return;
    switch (action) {
      case 'generate': void this.generate(); break;
      case 'preload': void this.runBatch(false, selected); break;
      case 'download': void this.runBatch(true, selected); break;
      case 'cancel': this.cancelBatch(); break;
    }
  }

  connectionChanged(): void {
    const batch = this.batch;
    if (!batch) return;
    if (this.host.online()) {
      if (!batch.controller) void this.download(batch);
    } else {
      this.waitForConnection(batch, new AppError('NETWORK_FAILED', 'Connection to the download source was lost.'));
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
    const generation = this.generation = new AbortController();
    const { signal } = generation;
    this.message = '';
    this.host.changed();
    try {
      const sampled = await this.archive.sampleMagicMix(signal, new Set(this.host.hiddenCollections?.()));
      signal.throwIfAborted();
      const candidates = sampled.map((track) => this.host.measured(track)).filter((track) => !isShortTrack(track.durationMs));
      const anchor = this.host.reference();
      const previous = this.tracks.map(({ id }) => id);
      let queued = new Set(this.host.queuedIds());
      let tracks: CollectionTrack[];
      do {
        tracks = await rankTracks({ candidates, count: MAGIC_MIX_SIZE, anchor, excluded: new Set([...queued, ...previous]) }, signal);
        signal.throwIfAborted();
        queued = new Set(this.host.queuedIds());
        // Adding to the queue while the worker runs must not commit an already queued track.
      } while (tracks.some(({ id }) => queued.has(id)));
      if (tracks.length < MAGIC_MIX_SIZE) throw new AppError('CORRUPT_FILE', 'Not enough tracks to create a full mix.');
      this.cancelBatch(false);
      this.tracks = tracks;
      this.host.save(tracks);
      await this.downloads.setTracks(tracks);
    } catch (error) {
      if (!signal.aborted) this.message = reportError(error, 'library.magicMix.generate').message;
    } finally {
      this.generation = undefined;
      this.busy = false;
      if (!this.disposed) this.host.changed();
    }
  }

  private runBatch(offline: boolean, selected?: ReadonlySet<string>): void {
    if (this.batch || this.busy) return;
    const eligible = this.eligibleTracks();
    const scoped = selected ? eligible.filter(({ id }) => selected.has(id)) : eligible;
    const tracks = offline ? scoped : scoped.slice(0, PRELOAD_SIZE);
    if (!tracks.length) return;
    const batch = this.batch = { offline, tracks, completed: new Set<string>(), fullMix: tracks.length === eligible.length };
    this.message = '';
    this.host.changed();
    if (this.host.online()) void this.download(batch);
    else this.waitForConnection(batch, new AppError('NETWORK_FAILED', 'The download source is offline.'));
  }

  private waitForConnection(batch: DownloadBatch, error: unknown): void {
    batch.interruption ??= error;
    batch.controller?.abort();
    batch.controller = undefined;
    this.message = 'Waiting for a connection. Downloads will resume automatically.';
    this.host.changed();
  }

  private async download(batch: DownloadBatch): Promise<void> {
    const { offline, tracks, completed, fullMix } = batch;
    const controller = batch.controller = new AbortController();
    const pending = tracks.filter(({ id }) => !completed.has(id));
    this.message = '';
    this.host.changed();
    const prepare = (track: CollectionTrack) => offline
      ? this.downloads.save(track, controller.signal)
      : this.downloads.preload(track, 'normal', controller.signal);
    try {
      let next = 0;
      const run = async () => {
        while (next < pending.length && !controller.signal.aborted) {
          const track = pending[next++];
          try {
            await prepare(track);
            if (!controller.signal.aborted) completed.add(track.id);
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
          : fullMix ? 'Mix saved for offline listening.' : 'Selection saved for offline listening.';
      } else {
        this.message = count === tracks.length ? 'Upcoming tracks ready.' : `${count} of ${tracks.length} upcoming tracks ready.`;
      }
      if (batch.interruption) {
        reportError(batch.interruption, 'library.magicMix.download', { alternative: 'resume-missing-tracks', ready: count }, 'recovered');
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        if (!this.host.online()) this.waitForConnection(batch, error);
        else this.message = reportError(error, `library.magicMix.${offline ? 'download' : 'preload'}`,
          { ready: completed.size }, 'failed').message;
      }
    } finally {
      if (this.batch === batch && batch.controller === controller) {
        this.cancelBatch(false);
        this.host.changed();
      }
    }
  }

  private cancelBatch(notify = true): void {
    if (!this.batch) return;
    this.batch.controller?.abort();
    this.batch = undefined;
    if (notify) {
      this.message = 'Download paused.';
      this.host.changed();
    }
  }
}
