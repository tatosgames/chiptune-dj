import { AppError } from '../errors';
import { reportError } from '../error-center';
import type { Player, Track } from '../dj/player';
import type { LibraryArchive } from './archive';
import type { CollectionTrack } from './collection';
import type { MagicDownloads } from './magic-downloads';
import { selectMagicTracks } from './magic-selection';

export type MagicMixAction = 'generate' | 'play' | 'preload' | 'download' | 'cancel' | 'remove' | 'replace';

export interface MagicMixViewState {
  tracks: CollectionTrack[];
  consumed: number;
  active: boolean;
  busy: boolean;
  downloading: boolean;
  savingOffline?: boolean;
  ready: string[];
  offline: string[];
  message?: string;
  lockedId?: string;
  playingId?: string;
}

interface Insertion {
  anchor?: string;
  offset: number;
}

interface Session extends Insertion {
  previousAutoDj: boolean;
  ownsAutoDj: boolean;
  cursor: number;
  lifetime: AbortController;
  prelude: Track[];
}

interface RepairPolicy {
  allowProtected: boolean;
}

interface MagicMixHost {
  changed(): void;
  syncQueue(): void;
  save(tracks: CollectionTrack[]): void;
  measured(track: CollectionTrack): CollectionTrack;
  reference(): CollectionTrack | undefined;
  online(): boolean;
}

const MIX_SIZE = 64;

export class MagicMix {
  private tracks: CollectionTrack[] = [];
  private candidates: CollectionTrack[] = [];
  private session?: Session;
  private bridge?: Insertion & { tracks: Track[] };
  private selection?: AbortController;
  private batch?: AbortController;
  private savingOffline = false;
  private restoreAutoDjAfterTransition = false;
  private automatic?: AbortController;
  private upcomingKey = '';
  private readonly failures = new Set<string>();
  private readonly repairs = new Map<string, { policy: RepairPolicy; result: Promise<CollectionTrack | undefined> }>();
  private failedCurrent?: string;
  private message = '';

  constructor(
    private readonly player: Player,
    private readonly archive: LibraryArchive,
    private readonly downloads: MagicDownloads,
    private readonly host: MagicMixHost,
  ) {}

  async restore(tracks: CollectionTrack[]): Promise<void> {
    this.tracks = tracks.slice(0, MIX_SIZE);
    if (this.tracks.length) await this.downloads.setTracks(this.tracks);
  }

  view(): MagicMixViewState {
    const ready = this.downloads.readyIds();
    const readySet = new Set(ready);
    const online = this.host.online();
    return {
      tracks: this.tracks.map((track) => ({
        ...this.host.measured(track),
        playable: readySet.has(track.id) || online,
      })),
      consumed: Math.max(0, this.session?.cursor ?? 0),
      active: !!this.session,
      busy: !!this.selection,
      downloading: !!this.batch,
      savingOffline: this.savingOffline,
      ready,
      offline: this.downloads.offlineIds(),
      message: this.downloads.waitingForRateLimit()
        ? 'Server limit reached. Downloads will resume automatically.' : this.message || undefined,
      lockedId: this.lockedId(),
      playingId: this.session && this.tracks[this.session.cursor]?.id,
    };
  }

  hasReady(id: string): boolean {
    return this.downloads.readyIds().includes(id);
  }

  contains(id: string): boolean {
    return this.tracks.some((track) => track.id === id);
  }

  playerChanged(): void {
    if (this.session?.ownsAutoDj && !this.player.autoDj) this.session.ownsAutoDj = false;
    if (this.restoreAutoDjAfterTransition && !this.player.mix) {
      this.restoreAutoDjAfterTransition = false;
      if (this.player.autoDj) this.player.setAutoDj(false);
    }
  }

  trackChanged(): void {
    const id = this.player.track?.id;
    if (this.failedCurrent && id !== this.failedCurrent) {
      this.failedCurrent = undefined;
      this.host.syncQueue();
    }
    if (this.session) {
      const index = this.tracks.findIndex((track) => track.id === id);
      if (index >= 0) {
        this.session.cursor = Math.max(this.session.cursor, index);
        this.warmUpcoming();
        this.host.changed();
      } else if (this.session.cursor >= 0 && id !== this.session.anchor) {
        this.remove(false);
      }
    } else if (this.bridge) {
      const remaining = this.bridge.tracks.filter((track) => track.id === id);
      if (remaining.length !== this.bridge.tracks.length) {
        this.bridge = remaining.length ? { ...this.bridge, tracks: remaining } : undefined;
        this.host.syncQueue();
      }
    }
  }

  project(queue: Track[]): Track[] {
    const session = this.session;
    const insertion = session ?? this.bridge;
    if (!insertion) return queue;
    const extra = session ? [...session.prelude, ...this.tracks
      .filter((track) => track.id !== session.anchor && !session.prelude.some((prior) => prior.id === track.id))
      .map((track) => this.asTrack(track))] : this.bridge!.tracks;
    const ids = new Set(extra.map((track) => track.id));
    const anchorIndex = queue.findIndex((track) => track.id === insertion.anchor);
    const offset = anchorIndex >= 0 ? anchorIndex + 1 : Math.min(queue.length, insertion.offset);
    return [...queue.slice(0, offset).filter((track) => !ids.has(track.id)), ...extra,
      ...queue.slice(offset).filter((track) => !ids.has(track.id))];
  }

  asTrack(track: CollectionTrack, managePlayback = true): Track {
    const signal = managePlayback ? this.session?.lifetime.signal : undefined;
    const getAudio: NonNullable<Track['getAudio']> = async (priority) => {
      const prepared = await this.downloads.prepare(track, priority === 'high' ? 'high' : 'normal', signal);
      return [prepared.data, prepared.companions];
    };
    return {
      id: track.id, name: track.name, ext: track.ext, source: 'local', bpm: track.bpm,
      getAudio, getData: async (priority = 'high') => (await getAudio(priority))[0],
      ...(managePlayback ? {
        waitAtEnd: true,
        onLoadError: (phase: 'preload' | 'play') => void this.playbackFailed(track.id, phase),
        onEnded: () => { if (this.session) this.remove(false); },
      } : {}),
    };
  }

  action(action: MagicMixAction, id?: string): void {
    switch (action) {
      case 'generate': void this.generate(); break;
      case 'play': this.play(); break;
      case 'preload': void this.runBatch(false); break;
      case 'download': void this.runBatch(true); break;
      case 'cancel': this.cancelBatch(); break;
      case 'remove': this.remove(); break;
      case 'replace': if (id) void this.replaceManually(id); break;
    }
  }

  remove(showMessage = true): void {
    const session = this.session;
    if (!session) return;
    const protectedIds = this.protectedIds();
    const remaining = this.player.playlist.filter((track) =>
      protectedIds.has(track.id) && (this.contains(track.id) || session.prelude.some((prior) => prior.id === track.id)));
    this.bridge = remaining.length ? {
      anchor: session.anchor, offset: session.offset,
      tracks: remaining.map((track) => {
        const source = this.tracks.find(({ id }) => id === track.id);
        return source ? { ...this.asTrack(source, false), waitAtEnd: true } : track;
      }),
    } : undefined;
    this.session = undefined;
    session.lifetime.abort();
    this.automatic?.abort();
    this.upcomingKey = '';
    this.selection?.abort();
    this.selection = undefined;
    if (session.ownsAutoDj) {
      if (this.player.mix) this.restoreAutoDjAfterTransition = true;
      else this.player.setAutoDj(session.previousAutoDj);
    }
    this.message = showMessage ? 'Mix removed from queue.' : 'Magic Mix complete.';
    this.host.syncQueue();
    this.host.changed();
  }

  removeTrack(id: string): boolean {
    if (!this.session || !this.contains(id)) return false;
    const index = this.tracks.findIndex((track) => track.id === id);
    if (index > this.session.cursor && !this.protectedIds().has(id)) {
      void this.useTracks(this.tracks.filter((track) => track.id !== id))
        .catch((error) => this.showError(error, 'removeTrack'));
    }
    return true;
  }

  private protectedIds(): Set<string> {
    const ids = new Set<string>();
    if (this.player.track) ids.add(this.player.track.id);
    if (this.player.mix && !this.player.mix.seek) {
      const incoming = this.player.playlist[this.player.index + 1];
      if (incoming) ids.add(incoming.id);
    }
    return ids;
  }

  private lockedId(): string | undefined {
    if (!this.session) return;
    const protectedIds = this.protectedIds();
    return this.tracks.findLast((track) => protectedIds.has(track.id))?.id;
  }

  private remaining(): CollectionTrack[] {
    return this.tracks.slice((this.session?.cursor ?? -1) + 1);
  }

  private play(): void {
    if (this.session || !this.tracks.length) return;
    if (!this.host.online() && !this.hasReady(this.tracks[0].id)) {
      this.message = 'Connect to download the first track.';
      this.host.changed();
      return;
    }
    const previousAutoDj = this.restoreAutoDjAfterTransition ? false : this.player.autoDj;
    this.restoreAutoDjAfterTransition = false;
    const incoming = this.player.mix && !this.player.mix.seek ? this.player.playlist[this.player.index + 1] : undefined;
    const base = this.bridge;
    this.session = {
      anchor: base ? base.anchor : incoming?.id ?? this.player.track?.id,
      offset: base?.offset ?? Math.max(0, this.player.index + (incoming ? 2 : 1)),
      previousAutoDj, ownsAutoDj: !previousAutoDj, cursor: -1, lifetime: new AbortController(),
      prelude: base?.tracks ?? [],
    };
    this.bridge = undefined;
    this.failures.clear();
    this.message = '';
    if (!this.player.autoDj) this.player.setAutoDj(true);
    this.host.syncQueue();
    this.warmUpcoming();
    if (!this.player.playing && !incoming) {
      const index = this.player.playlist.findIndex((track) => track.id === this.tracks[0].id);
      if (index >= 0) void this.player.playIndex(index);
    }
    this.host.changed();
  }

  private async generate(): Promise<void> {
    if (this.selection) return;
    if (!this.host.online()) {
      this.message = 'Connect to create a new Magic Mix.';
      this.host.changed();
      return;
    }
    const signal = this.beginSelection();
    try {
      this.candidates = await this.archive.sampleMagicMix(signal);
      signal.throwIfAborted();
      const locked = this.lockedId();
      const keep = this.session ? (locked ? this.tracks.findIndex((track) => track.id === locked) + 1
        : this.session.cursor + 1) : 0;
      const prefix = this.tracks.slice(0, keep);
      const selected = this.choose(MIX_SIZE - keep);
      if (prefix.length + selected.length < MIX_SIZE) throw new AppError('CORRUPT_FILE', 'Not enough tracks to create a full mix.');
      this.failures.clear();
      await this.useTracks([...prefix, ...selected]);
      this.message = '';
    } catch (error) {
      if (!signal.aborted) this.showError(error, 'generate');
    } finally {
      this.endSelection(signal);
    }
  }

  private choose(count: number, anchor = this.host.reference()): CollectionTrack[] {
    const excluded = new Set([
      ...this.player.playlist.map((track) => track.id), ...this.tracks.map((track) => track.id), ...this.failures,
    ]);
    return selectMagicTracks(this.candidates.map((track) => this.host.measured(track)), count, anchor, excluded);
  }

  private async useTracks(tracks: CollectionTrack[], keepBatch = false): Promise<void> {
    if (!keepBatch) this.cancelBatch(false);
    this.tracks = tracks;
    this.host.save(tracks);
    if (this.session) this.host.syncQueue();
    try {
      await this.downloads.setTracks(tracks);
    } finally {
      if (this.session) this.warmUpcoming();
      this.host.changed();
    }
  }

  private async replaceManually(id: string): Promise<void> {
    if (this.selection || this.protectedIds().has(id) || !this.remaining().some((track) => track.id === id)) return;
    const signal = this.beginSelection();
    try {
      await this.replace(id, signal);
    } catch (error) {
      if (!signal.aborted) this.showError(error, 'replace');
    } finally {
      this.endSelection(signal);
    }
  }

  private async replace(id: string, signal: AbortSignal, repair?: RepairPolicy): Promise<CollectionTrack | undefined> {
    const position = this.tracks.findIndex((track) => track.id === id);
    if (position < 0) return;
    const anchor = this.tracks[position - 1] ?? this.host.reference();
    let [replacement] = this.choose(1, anchor);
    if (!replacement) {
      this.candidates = await this.archive.sampleMagicMix(signal);
      [replacement] = this.choose(1, anchor);
    }
    signal.throwIfAborted();
    const index = this.tracks.findIndex((track) => track.id === id);
    if (index < 0 || (!repair?.allowProtected && (this.protectedIds().has(id) || index <= (this.session?.cursor ?? -1)))) return;
    if (!replacement) throw new AppError('NETWORK_FAILED', 'No replacement track is available.');
    await this.useTracks(this.tracks.map((track, i) => i === index ? replacement : track), !!repair);
    return replacement;
  }

  private repair(id: string, signal: AbortSignal, allowProtected = false): Promise<CollectionTrack | undefined> {
    const pending = this.repairs.get(id);
    if (pending) {
      if (allowProtected) pending.policy.allowProtected = true;
      return pending.result;
    }
    this.failures.add(id);
    const policy = { allowProtected };
    const result = this.replace(id, this.session?.lifetime.signal ?? signal, policy)
      .finally(() => this.repairs.delete(id));
    this.repairs.set(id, { policy, result });
    return result;
  }

  private async playbackFailed(id: string, phase: 'preload' | 'play'): Promise<void> {
    if (!this.session || !this.contains(id)) return;
    const session = this.session;
    const online = this.host.online();
    let replacement: CollectionTrack | undefined;
    if (online) {
      try {
        replacement = await this.repair(id, session.lifetime.signal, phase === 'play');
      } catch (error) {
        if (!session.lifetime.signal.aborted) this.showError(error, 'replaceFailed');
      }
    }
    if (this.session !== session) return;
    if (!replacement) {
      if (online && (!this.contains(id) || (phase === 'preload' && this.protectedIds().has(id)))) return;
      this.remove(false);
      this.message = online ? 'The next Magic Mix track could not be loaded.'
        : 'Connection lost. Reconnect or download the mix first.';
      this.host.changed();
    }
    if (phase === 'play' && this.player.track?.id === id) {
      const index = replacement ? this.player.playlist.findIndex((track) => track.id === replacement.id) : this.player.index + 1;
      if (index >= 0 && index < this.player.playlist.length) {
        this.failedCurrent = id;
        void this.player.playIndex(index);
      }
    }
  }

  private warmUpcoming(): void {
    const upcoming = this.remaining().slice(0, 3);
    const key = upcoming.map(({ id }) => id).join('|');
    if (key === this.upcomingKey) return;
    this.automatic?.abort();
    this.upcomingKey = key;
    const controller = this.automatic = new AbortController();
    this.downloads.retain(new Set(this.remaining().slice(0, 8).map(({ id }) => id)));
    for (const track of upcoming) {
      void this.downloads.preload(track, 'high', controller.signal).catch(() => {
        // The player handles failures for the upcoming track, with its normal audio error reporting.
      });
    }
  }

  private async runBatch(offline: boolean): Promise<void> {
    if (this.batch || !this.tracks.length) return;
    const controller = this.batch = new AbortController();
    this.savingOffline = offline;
    this.message = '';
    const start = offline ? 0 : (this.session?.cursor ?? -1) + 1;
    const end = offline ? this.tracks.length : Math.min(start + 8, this.tracks.length);
    if (!offline) this.downloads.retain(new Set(this.tracks.slice(start, end).map(({ id }) => id)));
    const prepare = (track: CollectionTrack) => offline
      ? this.downloads.save(track, controller.signal)
      : this.downloads.preload(track, 'normal', controller.signal);
    this.host.changed();
    try {
      let next = start;
      const run = async () => {
        while (next < end && !controller.signal.aborted) {
          const index = next++;
          const track = this.tracks[index];
          try {
            await prepare(track);
            const replacement = this.tracks[index];
            if (!controller.signal.aborted && replacement && replacement.id !== track.id) await prepare(replacement);
          } catch (error) {
            if (controller.signal.aborted) return;
            if (!this.host.online() || (error instanceof AppError && error.code === 'STORAGE_FAILED')) throw error;
            try {
              const replacement = this.repairs.get(track.id)?.result ??
                (!this.protectedIds().has(track.id) && this.remaining().some(({ id }) => id === track.id)
                  ? this.repair(track.id, controller.signal) : undefined);
              const nextTrack = await replacement;
              if (!nextTrack) throw error;
              if (!offline) this.downloads.retain(new Set(this.remaining().slice(0, 8).map(({ id }) => id)));
              await prepare(nextTrack);
            } catch (failure) {
              if (controller.signal.aborted) return;
              if (!this.host.online() || (failure instanceof AppError && failure.code === 'STORAGE_FAILED')) throw failure;
              reportError(failure, 'library.magicMix.batchTrack');
            }
          }
        }
      };
      await Promise.all([run(), run()]);
      if (controller.signal.aborted) return;
      if (offline) {
        const saved = new Set(this.downloads.offlineIds());
        this.message = this.tracks.every(({ id }) => saved.has(id))
          ? 'Mix saved for offline listening.' : 'Some tracks are still missing. Try again to continue.';
      } else {
        const upcoming = this.remaining().slice(0, end - start);
        const ready = new Set(this.downloads.readyIds());
        const count = upcoming.filter(({ id }) => ready.has(id)).length;
        this.message = count === upcoming.length ? 'Upcoming tracks ready.'
          : `${count} of ${upcoming.length} upcoming tracks ready.`;
      }
    } catch (error) {
      if (!controller.signal.aborted) this.showError(error, offline ? 'download' : 'preload');
    } finally {
      if (this.batch === controller) {
        controller.abort();
        this.batch = undefined;
        this.savingOffline = false;
        this.host.changed();
      }
    }
  }

  private cancelBatch(notify = true): void {
    if (!this.batch) return;
    this.batch.abort();
    this.batch = undefined;
    this.savingOffline = false;
    if (notify) {
      this.message = 'Download paused.';
      this.host.changed();
    }
  }

  private beginSelection(): AbortSignal {
    this.selection = new AbortController();
    this.message = '';
    this.host.changed();
    return this.selection.signal;
  }

  private endSelection(signal: AbortSignal): void {
    if (this.selection?.signal !== signal) return;
    this.selection = undefined;
    this.host.changed();
  }

  private showError(error: unknown, action: string): void {
    this.message = reportError(error, `library.magicMix.${action}`).message;
    this.host.changed();
  }
}
