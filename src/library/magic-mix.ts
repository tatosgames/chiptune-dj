import { AppError } from '../errors';
import { reportError } from '../error-center';
import type { LibraryArchive } from './archive';
import { favoriteRecord, isShortTrack, type CollectionTrack } from './collection';
import type { MagicDownloads } from './magic-downloads';
import { selectMagicTracks } from './magic-selection';
import type { MagicSelectionRequest } from './magic-selection-worker';

export type MagicMixAction = 'generate' | 'download' | 'cancel';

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

interface DownloadBatch {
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
  private queue: readonly CollectionTrack[] = [];
  private readonly queueAttempted = new Set<string>();
  private queueRequest?: { id: string; controller: AbortController };
  private message = '';
  private generation?: AbortController;
  private disposed = false;

  constructor(
    private readonly archive: Pick<LibraryArchive, 'sampleMagicMix'>,
    private readonly downloads: Pick<MagicDownloads, 'setTracks' | 'readyIds' | 'offlineIds' |
      'waitingForRateLimit' | 'save'>,
    private readonly host: MagicMixHost,
  ) {}

  async restore(tracks: CollectionTrack[]): Promise<void> {
    if (this.disposed) return;
    this.cancelBatch();
    this.tracks = tracks.slice(0, MAGIC_MIX_SIZE);
    await this.downloads.setTracks(this.tracks);
  }

  clearMessage(): void {
    this.message = '';
  }

  dispose(): void {
    this.disposed = true;
    this.generation?.abort();
    this.cancelBatch();
    this.queueRequest?.controller.abort();
    this.queue = [];
    this.queueAttempted.clear();
  }

  syncQueue(tracks: readonly CollectionTrack[]): void {
    if (this.disposed) return;
    this.queue = tracks.filter((track) => track.playable && !track.unavailable &&
      !isShortTrack(this.host.measured(track).durationMs));
    const ids = new Set(this.queue.map(({ id }) => id));
    for (const id of this.queueAttempted) {
      if (!ids.has(id)) this.queueAttempted.delete(id);
    }
    if (this.queueRequest && !ids.has(this.queueRequest.id)) this.queueRequest.controller.abort();
    this.pumpQueue();
    this.host.changed();
  }

  /** Queue saves continue even when a new draft replaces the one shown in the library. */
  downloadProgress(): { saved: number; total: number } {
    const scope = this.batch?.tracks ?? this.queue;
    return { saved: scope.length ? this.downloads.offlineIds(scope).length : 0, total: scope.length };
  }

  private pumpQueue(): void {
    if (this.disposed || this.queueRequest || !this.host.online()) return;
    const track = this.queue.find(({ id }) => !this.queueAttempted.has(id));
    if (!track) return;
    this.queueAttempted.add(track.id);
    const controller = new AbortController();
    this.queueRequest = { id: track.id, controller };
    void this.downloadQueuedTrack(track, controller.signal);
  }

  private async downloadQueuedTrack(track: CollectionTrack, signal: AbortSignal): Promise<void> {
    try {
      await this.downloads.save(track, signal);
    } catch (error) {
      if (!signal.aborted) {
        if (!this.host.online()) this.queueAttempted.delete(track.id);
        else reportError(error, 'library.magicMix.queueDownload', { id: track.id });
      }
    } finally {
      this.queueRequest = undefined;
      this.pumpQueue();
      if (!this.disposed) this.host.changed();
    }
  }

  private get queueDownloading(): boolean {
    return (!!this.queueRequest && !this.queueRequest.controller.signal.aborted) ||
      this.queue.some(({ id }) => !this.queueAttempted.has(id));
  }

  private cancelDownloads(): void {
    if (!this.batch && !this.queueDownloading) return;
    this.cancelBatch();
    for (const { id } of this.queue) this.queueAttempted.add(id);
    this.queueRequest?.controller.abort();
    this.message = 'Download paused.';
    this.host.changed();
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
      downloading: !!this.batch || this.queueDownloading,
      savingOffline: !!this.batch || this.queueDownloading,
      ready,
      offline: this.downloads.offlineIds().filter((id) => ids.has(id)),
      message: this.downloads.waitingForRateLimit()
        ? 'Server limit reached. Downloads will resume automatically.'
        : !online && this.queueDownloading ? 'Waiting for a connection. Downloads will resume automatically.'
          : this.message || undefined,
    };
  }

  private eligibleTracks(): CollectionTrack[] {
    return this.tracks.map((track) => this.host.measured(track)).filter((track) => !isShortTrack(track.durationMs));
  }

  action(action: MagicMixAction, selected?: ReadonlySet<string>): void {
    if (this.disposed) return;
    switch (action) {
      case 'generate': void this.generate(); break;
      case 'download': this.runBatch(selected); break;
      case 'cancel': this.cancelDownloads(); break;
    }
  }

  connectionChanged(): void {
    const online = this.host.online();
    if (online) this.pumpQueue();
    else if (this.queueRequest && !this.queueRequest.controller.signal.aborted) {
      this.queueAttempted.delete(this.queueRequest.id);
      this.queueRequest.controller.abort();
    }
    const batch = this.batch;
    if (batch) {
      if (online) {
        if (!batch.controller) void this.download(batch);
      } else {
        this.waitForConnection(batch, new AppError('NETWORK_FAILED', 'Connection to the download source was lost.'));
      }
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
      this.cancelBatch();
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

  private runBatch(selected?: ReadonlySet<string>): void {
    if (this.batch || this.busy) return;
    const eligible = this.eligibleTracks();
    const tracks = selected ? eligible.filter(({ id }) => selected.has(id)) : eligible;
    if (!tracks.length) return;
    const batch = this.batch = { tracks, completed: new Set<string>(), fullMix: tracks.length === eligible.length };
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
    const { tracks, completed, fullMix } = batch;
    const controller = batch.controller = new AbortController();
    const pending = tracks.filter(({ id }) => !completed.has(id));
    this.message = '';
    this.host.changed();
    try {
      let next = 0;
      const run = async () => {
        while (next < pending.length && !controller.signal.aborted) {
          const track = pending[next++];
          try {
            await this.downloads.save(track, controller.signal);
            if (!controller.signal.aborted) completed.add(track.id);
          } catch (error) {
            if (controller.signal.aborted) return;
            if (!this.host.online() || (error instanceof AppError && error.code === 'STORAGE_FAILED')) throw error;
            reportError(error, 'library.magicMix.batchTrack', { id: track.id });
          }
        }
      };
      await Promise.all([run(), run()]);
      if (controller.signal.aborted) return;
      const available = new Set(this.downloads.offlineIds());
      const count = tracks.filter(({ id }) => available.has(id)).length;
      this.message = count < tracks.length ? 'Some tracks are still missing. Try again to continue.'
        : fullMix ? 'Mix saved for offline listening.' : 'Selection saved for offline listening.';
      if (batch.interruption) {
        reportError(batch.interruption, 'library.magicMix.download', { alternative: 'resume-missing-tracks', ready: count }, 'recovered');
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        if (!this.host.online()) this.waitForConnection(batch, error);
        else this.message = reportError(error, 'library.magicMix.download',
          { ready: completed.size }, 'failed').message;
      }
    } finally {
      if (this.batch === batch && batch.controller === controller) {
        this.cancelBatch();
        this.host.changed();
      }
    }
  }

  private cancelBatch(): void {
    if (!this.batch) return;
    this.batch.controller?.abort();
    this.batch = undefined;
  }
}
