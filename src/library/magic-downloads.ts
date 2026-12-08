import { AppError } from '../errors';
import type { CollectionTrack } from './collection';
import type { Library, LibraryTrack, MagicAudio } from './library';
import type { OnlineLibrary } from './online';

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
  wake?: () => void;
}

const MAX_ACTIVE = 2;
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

/** Audio for Magic Mix, independent of the regular Library and queue. */
export class MagicDownloads {
  private readonly pending = new Map<string, Preparation>();
  private readonly ready = new Map<string, { audio: MagicAudio; size: number }>();
  private readonly offline = new Set<string>();
  private tracks = new Map<string, CollectionTrack>();
  private retained?: ReadonlySet<string>;
  private offlineHydration?: Promise<void>;
  private readyBytes = 0;
  private active = 0;
  private retryAt = 0;

  constructor(
    private readonly storage: Storage,
    private readonly online: Source,
    private readonly local: (id: string) => LibraryTrack | undefined,
    private readonly changed: () => void,
  ) {}

  async setTracks(tracks: readonly CollectionTrack[]): Promise<void> {
    this.tracks = new Map(tracks.map((track) => [keyOf(track), track]));
    this.retained = undefined;
    for (const key of this.ready.keys()) {
      if (!this.tracks.has(key)) this.forget(key);
    }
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

  retain(ids: ReadonlySet<string>): void {
    this.retained = new Set(ids);
    let updated = false;
    for (const key of this.ready.keys()) {
      const track = this.tracks.get(key);
      if (track && !ids.has(track.id)) {
        this.forget(key);
        updated = true;
      }
    }
    if (updated) this.changed();
  }

  readyIds(): string[] {
    return [...this.tracks].flatMap(([key, track]) =>
      this.ready.has(key) || this.stored(track, key) ? [track.id] : []);
  }

  offlineIds(): string[] {
    return [...this.tracks].flatMap(([key, track]) => this.stored(track, key) ? [track.id] : []);
  }

  waitingForRateLimit(): boolean {
    return this.pending.size > 0 && Date.now() < this.retryAt;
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
      const job = this.pending.get(key) ?? { track, waiters: new Set<Waiter>(), running: false };
      const cancel = () => {
        job.waiters.delete(waiter);
        if (!job.waiters.size) {
          if (!job.running) this.pending.delete(key);
          job.wake?.();
        }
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
    while (this.active < MAX_ACTIVE) {
      const waiting = [...this.pending].filter(([, job]) => !job.running);
      const next = waiting.find(([, job]) => [...job.waiters].some(({ priority }) => priority === 'high')) ?? waiting[0];
      if (!next) return;
      const [key, job] = next;
      this.active++;
      job.running = true;
      void this.run(key, job);
    }
  }

  private async run(key: string, job: Preparation): Promise<void> {
    try {
      const priority = [...job.waiters].some((waiter) => waiter.priority === 'high') ? 'high' : 'low';
      const audio = await this.load(job, priority);
      if ([...job.waiters].some(({ keepReady }) => keepReady)) this.remember(key, job.track.id, audio);
      for (const waiter of job.waiters) waiter.resolve(audio);
    } catch (error) {
      for (const waiter of job.waiters) waiter.reject(error);
    } finally {
      for (const waiter of job.waiters) waiter.cleanup();
      this.pending.delete(key);
      this.active--;
      this.pump();
      if (Date.now() < this.retryAt && !this.pending.size) this.changed();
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
    let retried = false;
    while (job.waiters.size) {
      await this.waitForRateLimit(job);
      if (!job.waiters.size) break;
      try {
        const [data, companions] = await Promise.all([this.online.download(track), this.online.companions(track)]);
        return { data, companions };
      } catch (error) {
        const retryAfter = error instanceof AppError ? error.details.retryAfterMs : undefined;
        if (typeof retryAfter === 'number' && error instanceof AppError && error.details.status === 429) {
          this.retryAt = Math.max(this.retryAt, Date.now() + retryAfter);
          this.changed();
        } else if (!retried && (error instanceof TypeError || (error instanceof AppError && error.code === 'NETWORK_FAILED'))) {
          retried = true;
        } else {
          throw error;
        }
      }
    }
    throw new AppError('NETWORK_FAILED', 'Magic Mix download cancelled');
  }

  private async waitForRateLimit(job: Preparation): Promise<void> {
    const waiting = Date.now() < this.retryAt;
    while (job.waiters.size && Date.now() < this.retryAt) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => job.wake?.(), Math.min(60_000, this.retryAt - Date.now()));
        job.wake = () => {
          clearTimeout(timer);
          job.wake = undefined;
          resolve();
        };
      });
    }
    if (waiting) this.changed();
  }

  private remember(key: string, id: string, audio: MagicAudio): void {
    const size = sizeOf(audio);
    if (size > MAX_READY_BYTES || !this.tracks.has(key) || (this.retained && !this.retained.has(id))) return;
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
