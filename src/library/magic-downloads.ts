import { AppError } from '../errors';
import type { CollectionTrack } from './collection';
import type { Library, LibraryTrack, MagicAudio } from './library';
import type { OnlineDownloadOptions, OnlineLibrary } from './online';

export type { MagicAudio } from './library';

type Priority = 'high' | 'normal';
type Storage = Pick<Library, 'magicAudioKeys' | 'readMagicAudio' | 'saveMagicAudio'>;
type Source = Pick<OnlineLibrary, 'download' | 'companions'>;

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
  retryAt: { lookup: number; audio: number };
}

const MAX_BACKGROUND = 2;
const MAX_READY = 8;
const MAX_READY_BYTES = 32 * 1024 * 1024;
const keyOf = (track: CollectionTrack) => JSON.stringify([track.id, track.ext.toUpperCase()]);

function sizeOf(audio: MagicAudio): number {
  return audio.data.byteLength + Object.values(audio.companions ?? {}).reduce((sum, bytes) => sum + bytes.byteLength, 0);
}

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
  private readonly ready = new Map<string, { audio: MagicAudio; size: number }>();
  private readonly offline = new Set<string>();
  private tracks = new Map<string, CollectionTrack>();
  private offlineHydration?: Promise<void>;
  private readyBytes = 0;
  private wasPlaying = false;

  constructor(
    private readonly storage: Storage,
    private readonly online: Source,
    private readonly local: (id: string) => LibraryTrack | undefined,
    private readonly changed: () => void,
    private readonly isPlaying: () => boolean = () => false,
  ) {}

  playbackChanged(): void {
    const playing = this.isPlaying();
    if (playing === this.wasPlaying) return;
    this.wasPlaying = playing;
    this.pump();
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

  offlineIds(): string[] {
    return [...this.tracks].flatMap(([key, track]) => this.stored(track, key) ? [track.id] : []);
  }

  waitingForRateLimit(): boolean {
    const now = Date.now();
    return [...this.pending.values()].some(({ waiters, retryAt }) => waiters.size > 0 &&
      (retryAt.lookup > now || retryAt.audio > now));
  }

  async prepare(track: CollectionTrack, priority: Priority = 'normal', signal?: AbortSignal): Promise<MagicAudio> {
    return copyAudio(await this.request(track, priority, signal));
  }

  async preload(track: CollectionTrack, priority: Priority = 'normal', signal?: AbortSignal): Promise<void> {
    await this.request(track, priority, signal);
  }

  async save(track: CollectionTrack, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const key = keyOf(track);
    if (this.stored(track, key)) return;
    const audio = await this.request(track, 'normal', signal, false);
    signal?.throwIfAborted();
    if (this.stored(track, key)) return;
    try {
      await this.storage.saveMagicAudio(key, audio);
    } catch (error) {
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
    if (!this.ready.has(key) && (!this.offlineHydration || this.stored(track, key))) {
      const stored = await this.readStored(track, key, priority === 'high' ? 'high' : 'low');
      signal?.throwIfAborted();
      if (stored) return stored;
    }
    const cached = this.ready.get(key);
    if (cached) {
      this.ready.delete(key);
      this.ready.set(key, cached);
      return cached.audio;
    }

    return new Promise<MagicAudio>((resolve, reject) => {
      const job = this.pending.get(key) ?? {
        track, waiters: new Set<Waiter>(), running: false, retryAt: { lookup: 0, audio: 0 },
      };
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
      const audio = await this.load(job, priority);
      if ([...job.waiters].some(({ keepReady }) => keepReady)) this.remember(key, audio);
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
        if (saved) return saved;
        if (this.offline.delete(key)) this.changed();
      }
    } catch (error) {
      if (this.offline.has(key)) {
        throw new AppError('STORAGE_FAILED', 'This saved Magic Mix track could not be loaded', { cause: error });
      }
    }
    const local = this.local(track.id);
    if (local?.source === 'local' && local.playable) {
      const [data, companions] = await Promise.all([local.getData(priority), local.getCompanions?.(priority)]);
      return { data, companions };
    }
  }

  private async load(job: Preparation, priority: RequestPriority): Promise<MagicAudio> {
    const { track } = job;
    const local = this.local(track.id);
    if (local?.playable) {
      const [data, companions] = await Promise.all([local.getData(priority), local.getCompanions?.(priority)]);
      return { data, companions };
    }
    const options: OnlineDownloadOptions = {
      priority: () => job.waiters.size ? (urgent(job) ? 'playback' : 'background') : undefined,
      waiting: (until, group) => {
        if (job.retryAt[group] === until) return;
        job.retryAt[group] = until;
        this.changed();
      },
    };
    let retried = false;
    while (job.waiters.size) {
      try {
        const [data, companions] = await Promise.all([
          this.online.download(track, options), this.online.companions(track, options),
        ]);
        return { data, companions };
      } catch (error) {
        const status = error instanceof AppError ? error.details.status : undefined;
        if (status === 413 || status === 422 || status === 429) throw error;
        if (!retried && (error instanceof TypeError || (error instanceof AppError && error.code === 'NETWORK_FAILED'))) {
          retried = true;
        } else {
          throw error;
        }
      }
    }
    throw new AppError('NETWORK_FAILED', 'Magic Mix download cancelled');
  }

  private remember(key: string, audio: MagicAudio): void {
    const size = sizeOf(audio);
    if (size > MAX_READY_BYTES) return;
    this.ready.set(key, { audio, size });
    this.readyBytes += size;
    for (const oldest of this.ready.keys()) {
      if (this.ready.size <= MAX_READY && this.readyBytes <= MAX_READY_BYTES) break;
      this.forget(oldest);
    }
    this.changed();
  }

  private forget(key: string): void {
    this.readyBytes -= this.ready.get(key)?.size ?? 0;
    this.ready.delete(key);
  }
}
