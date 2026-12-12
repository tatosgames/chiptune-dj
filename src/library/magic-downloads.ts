import { AppError, networkErrorKind, retryOnce, type RetryResult } from '../errors';
import { reportError } from '../error-center';
import { collectTrackAudioBuffers, readTrackAudio, trackAudioAvailableOffline, trackAudioByteLength } from '../audio/track-audio';
import { ByteLru, type SharedByteBudget } from './byte-lru';
import type { CollectionTrack } from './collection';
import type { Library, LibraryTrack, MagicAudio } from './library';
import type { OnlineDownloadOptions, OnlineLibrary } from './online';

export type { MagicAudio } from './library';

type Priority = 'high' | 'normal';
type Storage = Pick<Library, 'magicAudioKeys' | 'readMagicAudio' | 'saveMagicAudio'>;
type Source = Pick<OnlineLibrary, 'download' | 'companions'> & Partial<Pick<OnlineLibrary, 'readAudio'>>;

interface Waiter {
  priority: Priority;
  keepReady: boolean;
  resolve(audio: MagicAudio): void;
  reject(error: unknown): void;
  cleanup(): void;
}

interface Preparation {
  track: CollectionTrack;
  waiters: Set<Waiter>;
  running: boolean;
  skipLocal: boolean;
  savedError?: unknown;
  retryAt: { lookup: number; audio: number };
}

const MAX_BACKGROUND = 2;
const MAX_READY = 8;
const MAX_READY_BYTES = 32 * 1024 * 1024;
const keyOf = (track: CollectionTrack) => JSON.stringify([track.id, track.ext.toUpperCase()]);

function copyAudio(audio: MagicAudio): MagicAudio {
  return {
    data: audio.data.slice(0),
    companions: audio.companions && Object.fromEntries(
      Object.entries(audio.companions).map(([name, bytes]) => [name, bytes.slice(0)]),
    ),
  };
}

function urgent(job: Preparation): boolean {
  return [...job.waiters].some(({ priority }) => priority === 'high');
}

/** Shared audio preparation for Magic Mix previews, offline saves and queued remote tracks. */
export class MagicDownloads {
  private readonly pending = new Map<string, Preparation>();
  private readonly writes = new Map<string, { audio: MagicAudio; done: Promise<void> }>();
  private readonly ready: ByteLru<string, MagicAudio>;
  private readonly offline = new Set<string>();
  private tracks = new Map<string, CollectionTrack>();
  private offlineHydration?: Promise<void>;
  private wasPlaying = false;

  constructor(
    private readonly storage: Storage,
    private readonly online: Source,
    private readonly local: (id: string) => LibraryTrack | undefined,
    private readonly changed: () => void,
    private readonly isPlaying: () => boolean = () => false,
    cacheBudget?: SharedByteBudget,
  ) {
    this.ready = new ByteLru(MAX_READY, MAX_READY_BYTES, trackAudioByteLength, cacheBudget);
  }

  playbackChanged(): void {
    const playing = this.isPlaying();
    if (playing === this.wasPlaying) return;
    this.wasPlaying = playing;
    this.pump();
  }

  cacheStats(buffers: Set<ArrayBuffer>) {
    return this.ready.stats((audio) => collectTrackAudioBuffers(audio, buffers));
  }

  async setTracks(tracks: readonly CollectionTrack[]): Promise<void> {
    this.tracks = new Map(tracks.map((track) => [keyOf(track), track]));
    this.changed();
    if (!tracks.length) return;
    this.offlineHydration ??= this.storage.magicAudioKeys().then((keys) => {
      for (const key of keys) this.offline.add(key);
      this.changed();
    }).catch((error: unknown) => {
      this.offlineHydration = undefined;
      throw new AppError('STORAGE_FAILED', 'Saved Magic Mix tracks could not be loaded', { cause: error });
    });
    await this.offlineHydration;
  }

  readyIds(): string[] {
    return [...this.tracks].flatMap(([key, track]) =>
      this.ready.has(key) || this.stored(track, key) ? [track.id] : []);
  }

  offlineIds(scope?: readonly CollectionTrack[]): string[] {
    if (scope) return scope.filter(track => this.stored(track, keyOf(track))).map(track => track.id);
    return [...this.tracks].flatMap(([key, track]) => this.stored(track, key) ? [track.id] : []);
  }

  async refreshOffline(keys: string[]): Promise<void> {
    await this.offlineHydration;
    this.offline.clear();
    for (const key of keys) this.offline.add(key);
    this.changed();
  }

  async availableOffline(track: CollectionTrack): Promise<boolean> {
    const key = keyOf(track);
    if (this.ready.has(key)) return true;
    const local = this.local(track.id);
    if (local?.playable && await trackAudioAvailableOffline(local)) return true;
    try {
      await this.offlineHydration;
      return this.offline.has(key) || !this.offlineHydration && !!(await this.storage.readMagicAudio(key))?.data?.byteLength;
    } catch { return false; }
  }

  waitingForRateLimit(): boolean {
    const now = Date.now();
    return [...this.pending.values()].some(({ waiters, retryAt }) => waiters.size > 0 &&
      (retryAt.lookup > now || retryAt.audio > now));
  }

  async prepare(track: CollectionTrack, priority: Priority = 'normal', signal?: AbortSignal): Promise<MagicAudio> {
    return copyAudio(await this.request(track, priority, signal));
  }

  async save(track: CollectionTrack, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const key = keyOf(track);
    if (this.stored(track, key) && !this.offline.has(key)) return;
    const audio = await this.request(track, 'normal', signal, false);
    signal?.throwIfAborted();
    if (this.stored(track, key)) return;
    const pending = this.writes.get(key);
    if (pending) return pending.done;
    const done = this.persist(track, key, audio);
    this.writes.set(key, { audio, done });
    try {
      await done;
    } finally {
      this.writes.delete(key);
    }
  }

  private async persist(track: CollectionTrack, key: string, audio: MagicAudio): Promise<void> {
    try {
      await this.storage.saveMagicAudio(key, audio, track.name);
    } catch (error) {
      if (error instanceof AppError) throw error;
      if (error instanceof DOMException && error.name === 'QuotaExceededError' && !this.ready.has(key)) {
        this.remember(key, audio);
      }
      throw new AppError('STORAGE_FAILED', 'This Magic Mix track could not be saved for offline playback', { cause: error });
    }
    this.offline.add(key);
    this.changed();
  }

  private stored(track: CollectionTrack, key: string): boolean {
    const local = this.local(track.id);
    return this.offline.has(key) || (local?.source === 'local' && local.playable);
  }

  private async request(track: CollectionTrack, priority: Priority, signal?: AbortSignal, keepReady = true): Promise<MagicAudio> {
    signal?.throwIfAborted();
    const key = keyOf(track);
    const writing = this.writes.get(key);
    if (writing) return writing.audio;
    let savedError: unknown;
    if (!this.ready.has(key) && (!this.offlineHydration || this.stored(track, key))) {
      try {
        const stored = await this.readStored(track, key, priority === 'high' ? 'high' : 'low');
        if (stored) {
          signal?.throwIfAborted();
          return stored;
        }
      } catch (error) {
        if (signal?.aborted || (typeof navigator !== 'undefined' && navigator.onLine === false)) throw error;
        savedError = error;
        if (this.offline.delete(key)) this.changed();
      }
      signal?.throwIfAborted();
    }
    const cached = this.ready.get(key) ?? this.writes.get(key)?.audio;
    if (cached) return cached;

    return new Promise<MagicAudio>((resolve, reject) => {
      const job: Preparation = this.pending.get(key) ?? {
        track, waiters: new Set<Waiter>(), running: false, retryAt: { lookup: 0, audio: 0 },
        skipLocal: !!savedError && this.local(track.id)?.source === 'local',
      };
      job.savedError ??= savedError;
      const cancel = () => {
        job.waiters.delete(waiter);
        if (!job.waiters.size && !job.running) this.pending.delete(key);
        this.pump();
        reject(signal?.reason);
      };
      const waiter: Waiter = {
        priority, keepReady, resolve, reject, cleanup: () => signal?.removeEventListener('abort', cancel),
      };
      job.waiters.add(waiter);
      signal?.addEventListener('abort', cancel, { once: true });
      this.pending.set(key, job);
      this.pump();
    });
  }

  private pump(): void {
    const waiting = [...this.pending].filter(([, job]) => !job.running);
    const running = [...this.pending.values()].filter((job) => job.running);
    const foreground = waiting.find(([, job]) => urgent(job));
    if (foreground && !running.some(urgent)) this.start(...foreground);
    let remaining = (this.isPlaying() ? 1 : MAX_BACKGROUND) - running.filter((job) => !urgent(job)).length;
    for (const [key, job] of waiting) {
      if (remaining <= 0) break;
      if (urgent(job)) continue;
      remaining--;
      this.start(key, job);
    }
  }

  private start(key: string, job: Preparation): void {
    job.running = true;
    void this.run(key, job);
  }

  private async run(key: string, job: Preparation): Promise<void> {
    try {
      const priority = urgent(job) ? 'high' : 'low';
      const { value: audio, retry } = await this.load(job, priority);
      if ([...job.waiters].some(({ keepReady }) => keepReady)) this.remember(key, audio);
      if (job.waiters.size && (job.savedError || retry)) {
        const where = job.savedError ? 'library.magicMix.savedAudio' : 'library.magicMix.trackDownload';
        const alternative = job.savedError ? (retry ? 'online after retry' : 'online') : 'retry';
        reportError(job.savedError ?? retry?.cause, where, { id: job.track.id, alternative }, 'recovered');
      }
      for (const waiter of job.waiters) waiter.resolve(audio);
    } catch (error) {
      for (const waiter of job.waiters) waiter.reject(error);
    } finally {
      for (const waiter of job.waiters) waiter.cleanup();
      this.pending.delete(key);
      this.pump();
      if (job.retryAt.lookup || job.retryAt.audio) this.changed();
    }
  }

  private async readStored(track: CollectionTrack, key: string, priority: RequestPriority): Promise<MagicAudio | undefined> {
    try {
      await this.offlineHydration;
      if (this.offline.has(key) || !this.offlineHydration) {
        const saved = await this.storage.readMagicAudio(key);
        if (saved?.data?.byteLength) return saved;
        if (this.offline.has(key)) throw new Error('Stored audio is missing or empty');
      }
    } catch (error) {
      if (this.offline.has(key)) {
        throw new AppError('STORAGE_FAILED', 'This saved Magic Mix track could not be loaded', { cause: error });
      }
    }
    const local = this.local(track.id);
    if (local?.source === 'local' && local.playable) {
      return readTrackAudio(local, priority);
    }
  }

  private async load(job: Preparation, priority: RequestPriority): Promise<RetryResult<MagicAudio>> {
    const { track } = job;
    const local = job.skipLocal ? undefined : this.local(track.id);
    if (local?.playable) {
      return { value: await readTrackAudio(local, priority) };
    }
    const options: OnlineDownloadOptions = {
      priority: () => job.waiters.size ? (urgent(job) ? 'playback' : 'background') : undefined,
      waiting: (until, group) => {
        if (job.retryAt[group] === until) return;
        job.retryAt[group] = until;
        this.changed();
      },
    };
    if (!job.waiters.size) throw new AppError('NETWORK_FAILED', 'Magic Mix download cancelled');
    return retryOnce(
      () => this.online.readAudio?.(track, options) ?? readTrackAudio({
        getData: () => this.online.download(track, options),
        getCompanions: () => this.online.companions(track, options),
      }, priority),
      (error) => job.waiters.size > 0 && networkErrorKind(error) === 'transient',
    );
  }

  private remember(key: string, audio: MagicAudio): void {
    if (this.ready.set(key, audio)) this.changed();
  }
}
