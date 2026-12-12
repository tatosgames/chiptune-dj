import { AppError } from '../errors';
import { LibraryPreview } from '../audio/library-preview';
import type { Mixer } from '../audio/mixer';
import type { TrackAudioSource } from '../audio/track-audio';
import type { Player, Track } from '../dj/player';
import { deckBpm } from '../dj/tempo';
import { LibraryView } from '../ui/library-view';
import { reportError } from '../error-center';
import {
  EMPTY_COLLECTION_STATE, FAVORITES_MAX_BYTES, exportFavorites, favoriteRecord, isShortTrack, parseFavorites, updateQueue,
  type CollectionTrack, type CollectionState,
} from './collection';
import { Library, type LibraryTrack } from './library';
import { LibraryRequest } from './library-request';
import { OnlineLibrary } from './online';
import { ONLINE_AUDIO_EXTENSIONS } from '../formats/registry';
import { LibraryArchive, type ArchiveFilters, type ArchiveFolderId, type ArchivePage } from './archive';
import { MagicDownloads } from './magic-downloads';
import { MAGIC_MIX_SIZE, MagicMix } from './magic-mix';
import { hiddenArchiveCollections } from './archive-visibility';

type CollectionEdit = (state: CollectionState) => CollectionState;

export class LibraryController {
  onDownloadProgress?: (saved: number, total: number) => void;
  readonly preview: LibraryPreview;
  /** Online tracks being saved and queued. */
  private readonly importing = new Set<string>();
  private readonly screen: LibraryView;
  private readonly online: OnlineLibrary;
  private readonly archive = new LibraryArchive();
  private readonly local = new Map<string, LibraryTrack>();
  private readonly sessionTracks = new Set<string>();
  private readonly downloads: MagicDownloads;
  private readonly magic: MagicMix;
  private catalog: LibraryTrack[] = [];
  private state: CollectionState = EMPTY_COLLECTION_STATE;
  private stateLoaded = false;
  private readonly selection = new Set<string>();
  private readonly magicSelection = new Set<string>();
  private readonly queuedDownloads = new Set<string>();
  private results: CollectionTrack[] = [];
  private onlineTotal = 0;
  private readonly onlineRequest = new LibraryRequest<string>();
  private readonly archiveRequest = new LibraryRequest<{ folder: ArchiveFolderId; page: number; filters?: ArchiveFilters }>();
  private archivePage?: ArchivePage;
  private archiveError?: string;
  private readonly edits: CollectionEdit[] = [];
  private writing = false;
  private storageFailure?: unknown;
  private storageRetry?: ReturnType<typeof setTimeout>;
  private storageRead?: { state: boolean; files: boolean; failure: unknown; running: boolean };
  private pendingShort?: Map<string, { durationMs: number; fileRevision?: string }>;
  private referenceBpm: number | null = null;
  private referenceKey: number | null = null;
  private keys = loadNumericCache(KEY_CACHE, (key) => Number.isInteger(key) && key >= 0 && key < 24);
  /** Tempos measured from console tracks' audio, by track id. */
  private bpms = loadNumericCache(BPM_CACHE, (bpm) => bpm >= 40 && bpm <= 300);
  private opened = false;
  private message = '';
  private disposed = false;
  private readonly disconnect: (() => void)[] = [];
  private storageReadTimer?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly library: Library, private readonly player: Player, private readonly mixer: Mixer,
  ) {
    const hiddenCollections = hiddenArchiveCollections();
    this.online = new OnlineLibrary({ cacheBudget: library.audioCacheBudget });
    this.downloads = new MagicDownloads(library, this.online, (id) => this.local.get(id), () => this.downloadsChanged(),
      () => player.playing, library.audioCacheBudget);
    this.magic = new MagicMix(this.archive, this.downloads, {
      changed: () => this.downloadsChanged(),
      save: (tracks) => {
        this.editCollection((state) => ({ ...state, magicMix: tracks }));
        this.selectMix(tracks);
      },
      queuedIds: () => this.player.playlist.map(({ id }) => id),
      hiddenCollections: () => hiddenCollections,
      measured: (track) => {
        const local = this.local.get(track.id);
        return this.withMeasured({ ...track, bpm: track.bpm ?? local?.bpm, key: track.key ?? local?.key });
      },
      reference: () => {
        const track = this.player.track;
        if (!track) return;
        const catalogTrack = this.local.get(track.id);
        const bpm = this.referenceBpm;
        return {
          id: track.id, name: track.name, ext: track.ext, source: track.source, playable: true,
          ...catalogTrack, bpm: bpm ? { min: bpm, max: bpm } : catalogTrack?.bpm ?? track.bpm,
          key: this.referenceKey ?? catalogTrack?.key,
        };
      },
      online: () => this.online.available && (typeof navigator === 'undefined' || navigator.onLine !== false),
    });
    this.preview = new LibraryPreview(mixer, () => this.render(), (error) => this.showError(error, 'library.preview'), undefined,
      (id, { bpm, key }) => {
        if (bpm) this.rememberBpm(id, bpm);
        if (key !== undefined) this.rememberKey(key, id);
        this.render();
      });
    this.screen = new LibraryView({
      onClose: () => this.didClose(),
      onLike: (track) => this.toggleLike(track),
      onSelect: (track, scope) => this.toggleSelection(track, scope),
      onPreview: (track) => this.playPreview(track),
      onStopPreview: () => void this.preview.stop(),
      onQueue: (mode, scope) => this.applySelection(mode, scope),
      onRemoteQueryChanged: () => {
        this.onlineRequest.cancel();
        this.archiveRequest.cancel();
        this.message = '';
        this.archiveError = undefined;
        this.render();
      },
      onOnlineSearch: (query) => void this.search(query),
      onArchiveBrowse: (folder, page, filters) => void this.browseArchive(folder, page, filters),
      onOnlineImport: (track) => void this.importTrack(track),
      onAddFiles: (files) => void this.addFiles(files),
      onExport: () => this.downloadFavorites(),
      onImport: (file) => void this.importFavorites(file),
      manageDownloads: async (edit) => {
        if (edit && 'clear' in edit) this.magic.action('cancel');
        const list = await this.library.magicDownloads(edit);
        if (edit && !('limit' in edit)) this.magic.clearMessage();
        await this.downloads.refreshOffline(list.files.map(file => file.key));
        return list;
      },
      onMagicMix: (action) => {
        this.message = '';
        this.magic.action(action, this.magicSelection.size ? this.magicSelection : undefined);
      },
    }, hiddenCollections);
    this.disconnect.push(player.onChange(() => {
      this.downloads.playbackChanged();
      if (!this.preview.busy && this.updateReference()) this.render();
    }));
    if (typeof window !== 'undefined') {
      const browser = window;
      const offline = () => this.magic.connectionChanged();
      const online = () => {
        this.magic.connectionChanged();
        if (this.opened) {
          const search = this.onlineRequest.takeRetry();
          if (search) void this.search(search.input, search);
          const browse = this.archiveRequest.takeRetry();
          if (browse) {
            const { folder, page, filters } = browse.input;
            void this.browseArchive(folder, page, filters, browse);
          }
        }
        if (this.edits.length && isTemporaryStorageError(this.storageFailure)) void this.flushEdits(false);
        void this.retryStorageRead();
      };
      browser.addEventListener('offline', offline);
      browser.addEventListener('online', online);
      this.disconnect.push(() => {
        browser.removeEventListener('offline', offline);
        browser.removeEventListener('online', online);
      });
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.onDownloadProgress = undefined;
    for (const disconnect of this.disconnect.splice(0)) disconnect();
    clearTimeout(this.storageReadTimer);
    clearTimeout(this.storageRetry);
    this.storageRead = undefined;
    this.onlineRequest.cancel();
    this.archiveRequest.cancel();
    this.magic.dispose();
    this.screen.dispose();
    void this.preview.dispose();
  }

  async init(): Promise<void> {
    const [[set, collection], [state, imported]] = await Promise.all([
      Promise.all([this.library.setTracks(), this.library.catalogTracks()]),
      Promise.allSettled([this.library.collectionState(), this.library.localTracks()]),
    ]);
    if (this.disposed) return;
    this.catalog = [...collection, ...set];
    if (state.status === 'fulfilled') {
      this.state = state.value;
      this.stateLoaded = true;
    }
    const failed = [state, imported].find((result) => result.status === 'rejected');
    if (failed) {
      const error = new AppError('STORAGE_FAILED', 'The app storage could not be read', {
        cause: failed.reason,
      });
      if (isTemporaryStorageError(failed.reason)) {
        this.storageRead = { state: state.status === 'rejected', files: imported.status === 'rejected', failure: error, running: false };
        this.storageReadTimer = setTimeout(() => void this.retryStorageRead(), 500);
      } else {
        this.showError(error, 'library.init', 'failed');
      }
    }
    const files = imported.status === 'fulfilled' ? imported.value : [];
    if (!this.state.queue.length && !this.state.queueCleared) {
      const candidates = [...this.catalog, ...files]
        .filter((track) => track.playable && !this.isShort(track, track.fileRevision));
      for (let i = candidates.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [candidates[i], candidates[j]] = [candidates[j], candidates[i]];
      }
      const queue = candidates.slice(0, 4).map(({ id }) => id);
      if (this.stateLoaded) this.editCollection((state) => state.queue.length || state.queueCleared ? state : { ...state, queue });
      else this.state = { ...this.state, queue };
    }
    this.updateFiles(files);
    try {
      const savedMix = this.state.magicMix ?? [];
      const queued = new Set(this.state.queue);
      this.selectMix(savedMix.slice(0, MAGIC_MIX_SIZE).filter(({ id }) => !queued.has(id)));
      await this.magic.restore(savedMix);
    } catch (error) {
      this.showError(error, 'library.magicMix.restore');
    }
  }

  open(opener: HTMLElement): void {
    if (this.disposed) return;
    this.opened = true;
    this.updateReference();
    this.render();
    this.screen.open(opener);
  }

  /** Empties the queue. The playing track keeps playing (the player keeps it) but is no longer queued. */
  clearQueue(): void {
    this.editCollection((state) => ({ ...state, queue: [], queuedOnline: undefined, queueCleared: true }));
    this.syncQueue();
  }

  removeFromQueue(id: string): void {
    this.saveQueue((queue) => queue.filter((entry) => entry !== id));
  }

  async addFiles(files: File[]): Promise<void> {
    try {
      const known = new Map(this.local);
      const added = await this.library.addFiles(files);
      this.message = added ? `${added} ${added === 1 ? 'file' : 'files'} added.` : 'No files added.';
      const imported = await this.library.localTracks();
      if (imported.some((track) => track.sessionOnly && known.get(track.id)?.fileRevision !== track.fileRevision)) {
        this.message += ' Storage is full. Some files are available for this session only.';
      }
      // Files added with "+" go straight into the queue and stay there.
      const fresh = imported.filter((track) => {
        const previous = known.get(track.id);
        const replacesShort = previous && previous.fileRevision !== track.fileRevision && this.isShort(previous, previous.fileRevision);
        return (!previous || replacesShort) && track.playable && !this.isShort(track, track.fileRevision);
      }).map(({ id }) => id);
      if (fresh.length) {
        this.editCollection((state) => ({ ...state, queue: updateQueue(state.queue, fresh, 'append') }));
      }
      this.updateFiles(imported);
    } catch (error) {
      this.showError(error, 'library.addFiles');
    }
  }

  private didClose(): void {
    this.opened = false;
    this.onlineRequest.cancel();
    if (this.archiveRequest.loading) this.archivePage = undefined;
    this.archiveRequest.cancel();
    void this.preview.stop();
  }

  private syncQueue(): void {
    if (this.disposed) return;
    const queuedOnline = new Map(this.state.queuedOnline?.map((track) => [track.id, track]));
    const downloads: CollectionTrack[] = [];
    const tracks = this.state.queue.flatMap((id) => {
      const entry = this.local.get(id);
      const remote = queuedOnline.get(id);
      if (this.isShort(entry) || this.isShort(remote)) return [];
      if (entry?.playable) return [this.asPlayerTrack(entry, entry)];
      if (remote && this.queuedDownloads.has(id)) downloads.push(remote);
      return remote ? [{ ...this.playbackTrack(remote, true), waitAtEnd: true }] : [];
    });
    this.player.setPlaylist(tracks);
    // Only confirmed mixes start downloads. Restoring a queue must not undo storage cleanup.
    if (this.queuedDownloads.size) {
      this.queuedDownloads.clear();
      for (const track of downloads) this.queuedDownloads.add(track.id);
      this.magic.syncQueue(downloads);
    }
  }

  private updateFiles(imported: LibraryTrack[]): void {
    this.sessionTracks.clear();
    for (const track of imported) if (track.sessionOnly) this.sessionTracks.add(track.id);
    this.local.clear();
    for (const track of [...this.catalog, ...imported]) {
      const previous = this.local.get(track.id);
      this.local.set(track.id, previous ? {
        ...previous, ...track, bpm: track.bpm ?? previous.bpm ?? this.measuredBpm(track.id), key: track.key ?? previous.key ?? this.keys[track.id],
        platform: track.platform ?? previous.platform,
        game: track.game ?? previous.game, description: track.description ?? previous.description,
        durationMs: track.durationMs ?? previous.durationMs,
        getCompanions: track.source === 'local' ? track.getCompanions : previous.getCompanions ?? track.getCompanions,
        availableOffline: track.availableOffline ?? previous.availableOffline,
      } : {
        ...track,
        ...(track.key === undefined && this.keys[track.id] !== undefined ? { key: this.keys[track.id] } : {}),
        ...(!track.bpm && this.bpms[track.id] ? { bpm: this.measuredBpm(track.id), estimated: true } : {}),
      });
    }
    this.syncQueue();
    this.render();
  }

  private asPlayerTrack(
    track: CollectionTrack & Pick<LibraryTrack, 'fileRevision'>,
    { getData, getCompanions, getAudio, availableOffline }: TrackAudioSource,
  ): Track {
    return {
      id: track.id, name: track.name, ext: track.ext, bpm: track.bpm, getData, getCompanions, getAudio,
      source: track.source === 'catalog' ? 'set' : track.source,
      availableOffline,
      onDuration: (durationMs) => this.rememberShortDuration(track.id, durationMs, track.fileRevision),
    };
  }

  private onlineAudioSource(track: CollectionTrack): TrackAudioSource {
    return {
      getData: () => this.online.download(track),
      getCompanions: this.online.hasCompanions(track) ? () => this.online.companions(track) : undefined,
    };
  }

  private playbackTrack(track: CollectionTrack, scheduled = false): Track {
    const local = this.local.get(track.id);
    if (local?.playable) return this.asPlayerTrack(local, local);
    const sameTrack = (entry: CollectionTrack) =>
      entry.id === track.id && entry.ext === track.ext && entry.description === track.description;
    if (!scheduled && !this.state.magicMix?.some(sameTrack) && !this.state.queuedOnline?.some(sameTrack)) {
      return this.asPlayerTrack(track, this.onlineAudioSource(track));
    }

    const getAudio: NonNullable<TrackAudioSource['getAudio']> = async (priority, signal) => {
      const { data, companions } = await this.downloads.prepare(track, priority === 'high' ? 'high' : 'normal', signal);
      return [data, companions];
    };
    return this.asPlayerTrack(this.withMeasured(track), {
      getData: async (priority = 'high') => (await getAudio(priority))[0],
      getAudio,
      availableOffline: () => this.downloads.availableOffline(track),
    });
  }

  private updateReference(): boolean {
    const deck = this.mixer.state[this.player.active];
    const meta = this.mixer.meta?.[this.player.active];
    const bpm = deck.loaded ? deckBpm(meta, deck.info, deck.tempoFactor) : 0;
    const reference = bpm > 0 ? Math.round(bpm * 10) / 10 : null;
    const key = deck.loaded ? meta?.analysis?.key?.key ?? null : null;
    this.rememberKey(key);
    // The track's own tempo (tempo factor 1) fills in its rows when the catalog had none.
    const own = deck.loaded ? deckBpm(meta, deck.info, 1) : 0;
    const id = this.player.track?.id;
    if (own > 0 && id) this.rememberBpm(id, Math.round(own * 10) / 10);
    if (reference === this.referenceBpm && key === this.referenceKey) return false;
    this.referenceBpm = reference;
    this.referenceKey = key;
    return true;
  }

  /**
   * A tempo measured when a track plays or is previewed fills in its library, search and Browse rows when the
   * catalog had none.
   */
  private rememberBpm(id: string, bpm: number): void {
    if (this.bpms[id] !== undefined) return;
    const entry = this.local.get(id);
    if (entry?.bpm) return;
    this.bpms[id] = bpm;
    if (entry) this.local.set(id, { ...entry, bpm: { min: bpm, max: bpm }, estimated: true });
    try {
      localStorage.setItem(BPM_CACHE, JSON.stringify(this.bpms));
    } catch {
      // Storage full or unavailable: the tempo is only remembered for this session.
    }
  }

  private observedShortDuration(id: string, fileRevision = this.local.get(id)?.fileRevision): number | undefined {
    if (this.state.shortTrackRevisions?.[id] === fileRevision) return this.state.shortTrackDurations?.[id];
  }

  private knownDuration(track: CollectionTrack, fileRevision?: string): number | undefined {
    return this.observedShortDuration(track.id, fileRevision) ?? track.durationMs ?? this.local.get(track.id)?.durationMs;
  }

  private isShort(track?: CollectionTrack, fileRevision?: string): boolean {
    return !!track && isShortTrack(this.knownDuration(track, fileRevision));
  }

  private rememberShortDuration(id: string, durationMs: number, fileRevision?: string): void {
    if (!isShortTrack(durationMs) || fileRevision !== this.local.get(id)?.fileRevision ||
      isShortTrack(this.observedShortDuration(id))) return;
    this.state = { ...this.state, shortTrackDurations: { ...this.state.shortTrackDurations, [id]: durationMs } };
    if (fileRevision !== undefined) this.state.shortTrackRevisions = { ...this.state.shortTrackRevisions, [id]: fileRevision };
    this.selection.delete(id);
    this.magicSelection.delete(id);
    if (this.pendingShort) {
      this.pendingShort.set(id, { durationMs, fileRevision });
      return;
    }
    this.pendingShort = new Map([[id, { durationMs, fileRevision }]]);
    // Let the player finish its deck-load callback before updating its playlist.
    queueMicrotask(() => {
      const measured = this.pendingShort!;
      this.pendingShort = undefined;
      this.editCollection((state) => {
        const durations = { ...state.shortTrackDurations };
        const revisions = { ...state.shortTrackRevisions };
        for (const [id, { durationMs, fileRevision }] of measured) {
          durations[id] = durationMs;
          if (fileRevision !== undefined) revisions[id] = fileRevision;
        }
        const queue = state.queue.filter((entry) => !measured.has(entry));
        const references = state.queuedOnline?.filter(({ id }) => queue.includes(id));
        return {
          ...state, shortTrackDurations: durations,
          ...(Object.keys(revisions).length ? { shortTrackRevisions: revisions } : {}),
          ...(queue.length !== state.queue.length ? {
            queue, queuedOnline: references?.length ? references : undefined,
            ...(!queue.length ? { queueCleared: true } : {}),
          } : {}),
        };
      });
      this.syncQueue();
      this.render();
    });
  }

  /** A catalog row with any metadata measured locally. */
  private withMeasured(track: CollectionTrack): CollectionTrack {
    const bpm = track.bpm ? undefined : this.measuredBpm(track.id);
    const key = track.key === undefined ? this.keys[track.id] : undefined;
    const durationMs = this.knownDuration(track);
    if (!bpm && key === undefined && durationMs === track.durationMs) return track;
    return {
      ...track, ...(bpm ? { bpm, estimated: true } : {}), ...(key !== undefined ? { key } : {}),
      ...(durationMs === undefined ? {} : { durationMs }),
    };
  }

  private measuredBpm(id: string): { min: number; max: number } | undefined {
    const bpm = this.bpms[id];
    return bpm ? { min: bpm, max: bpm } : undefined;
  }

  /** Keys found when a track is played are kept, so local and imported files can be matched later too. */
  private rememberKey(key: number | null, id = this.player.track?.id): void {
    if (key === null || !id || this.keys[id] === key) return;
    this.keys[id] = key;
    const entry = this.local.get(id);
    if (entry && entry.key === undefined) this.local.set(id, { ...entry, key });
    try {
      localStorage.setItem(KEY_CACHE, JSON.stringify(this.keys));
    } catch {
      // Storage full or unavailable: the key is only remembered for this session.
    }
  }

  private downloadsChanged(): void {
    if (this.onDownloadProgress) {
      const { saved, total } = this.magic.downloadProgress();
      this.onDownloadProgress(saved, total);
    }
    this.render();
  }

  private render(): void {
    if (this.disposed) return;
    if (!this.opened) return;
    this.screen.render({
      tracks: [...this.local.values()].filter((track) => track.playable && !track.unavailable && !this.isShort(track)),
      favorites: this.state.favorites.filter((saved) => !this.isShort(saved)).map((saved) => this.local.get(saved.id) ??
        (saved.id.startsWith('chiptune:') && saved.page ? {
          ...saved, source: 'online', playable: this.online.available && ONLINE_AUDIO_EXTENSIONS.has(saved.ext.toUpperCase()),
        } : { ...saved, unavailable: true, playable: false })),
      online: this.results.filter((track) => !this.isShort(track)).map((track) => this.local.get(track.id) ?? this.withMeasured(track)),
      archive: this.archivePage && {
        ...this.archivePage,
        tracks: this.archivePage.tracks.filter((track) => !this.isShort(track)).map((track) => {
          const local = this.local.get(track.id);
          return local ? { ...local, name: track.name, description: track.description } : this.withMeasured(track);
        }),
      },
      archiveLoading: this.archiveRequest.loading,
      archiveError: this.archiveError,
      favoriteIds: this.state.favorites.map(({ id }) => id),
      selectedIds: [...this.selection],
      magicSelectedIds: [...this.magicSelection],
      importingIds: [...this.importing],
      referenceBpm: this.referenceBpm,
      referenceKey: this.referenceKey,
      previewId: this.preview.id,
      previewLoading: this.preview.loading,
      onlineAvailable: this.online.available,
      onlineLoading: this.onlineRequest.loading,
      onlineTotal: this.onlineTotal,
      message: this.message,
      magicMix: this.magic.view(),
    });
  }

  private toggleLike(track: CollectionTrack): void {
    const matches = this.state.favorites.some(({ id }) => id === track.id);
    const record = favoriteRecord(track);
    this.editCollection((state) => ({
      ...state,
      favorites: matches ? state.favorites.filter(({ id }) => id !== track.id)
        : state.favorites.some(({ id }) => id === track.id) ? state.favorites : [...state.favorites, record],
    }));
    this.render();
  }

  private selectMix(tracks: CollectionTrack[]): void {
    this.magicSelection.clear();
    for (const track of tracks) {
      if (track.playable && !track.unavailable && !this.isShort(track)) this.magicSelection.add(track.id);
    }
  }

  private toggleSelection(track: CollectionTrack, scope?: 'magic'): void {
    const selection = scope === 'magic' ? this.magicSelection : this.selection;
    const available = scope === 'magic'
      ? this.state.magicMix?.some(({ id, playable, unavailable }) => id === track.id && playable && !unavailable)
      : this.local.get(track.id)?.playable;
    if (!available || this.isShort(track)) return;
    if (selection.has(track.id)) selection.delete(track.id);
    else selection.add(track.id);
    this.render();
  }

  private applySelection(mode: 'append' | 'replace', scope?: 'magic'): void {
    const current = this.player.track?.id;
    const incoming = this.player.mix && !this.player.mix.seek
      ? this.player.mix.trackId ?? this.player.playlist[this.player.index + 1]?.id : undefined;
    const magic = scope === 'magic';
    const draft = magic ? (this.state.magicMix ?? []).filter((track) =>
      track.playable && !track.unavailable && !this.isShort(track) &&
      this.magicSelection.has(track.id) && track.id !== current && track.id !== incoming) : [];
    const selected = magic ? draft.map(({ id }) => id)
      : [...this.selection].filter((id) => {
        const track = this.local.get(id);
        return id !== current && id !== incoming && track?.playable && !this.isShort(track);
      });
    if (!selected.length) {
      this.message = 'Select a track that is not already playing.';
      this.render();
      return;
    }
    const retained = magic && mode === 'replace' ? [current, incoming].filter((id): id is string => !!id) : [];
    (magic ? this.magicSelection : this.selection).clear();
    this.message = magic ? '' : 'Queue updated.';
    if (magic) for (const id of selected) this.queuedDownloads.add(id);
    this.saveQueue((queue) => updateQueue(queue, [...retained, ...selected], mode), draft.filter(({ id }) => !this.local.get(id)?.playable));
    if (magic) this.screen.close();
    this.render();
  }

  private saveQueue(update: (queue: string[]) => string[], remote: CollectionTrack[] = []): void {
    const records = remote.map(favoriteRecord);
    this.editCollection((state) => {
      const queue = update(state.queue);
      const ids = new Set(queue);
      const references = new Map(state.queuedOnline?.filter(({ id }) => ids.has(id)).map((track) => [track.id, track]));
      for (const track of records) references.set(track.id, track);
      return { ...state, queue, queuedOnline: references.size ? [...references.values()] : undefined };
    });
    this.syncQueue();
  }

  private playPreview(track: CollectionTrack): void {
    const local = this.local.get(track.id);
    if (this.preview.id === track.id) {
      void this.preview.stop();
      return;
    }
    if (track.unavailable || !track.playable || this.isShort(track) || (!local && track.source !== 'online')) return;
    this.message = '';
    this.updateReference();
    void this.preview.play(this.playbackTrack(track));
  }

  private async search(query: string, retry?: { error: unknown }): Promise<void> {
    const request = this.onlineRequest;
    this.message = '';
    const term = query.trim();
    if (term.length < 2) {
      request.cancel();
      this.results = [];
      this.onlineTotal = 0;
      this.render();
      return;
    }
    const signal = request.begin();
    this.render();
    try {
      const result = await this.online.search(term.slice(0, 100), signal);
      if (!request.isCurrent(signal)) return;
      this.results = result.items;
      this.onlineTotal = result.total;
      if (retry) reportError(retry.error, 'library.search', { alternative: 'retry-on-reconnect' }, 'recovered');
    } catch (error) {
      if (request.isCurrent(signal)) {
        const deferred = request.defer(query, error, !!retry);
        this.showError(error, 'library.search', deferred ? 'deferred' : 'failed');
      }
    } finally {
      if (request.finish(signal)) this.render();
    }
  }

  private async browseArchive(folder: ArchiveFolderId, page: number, filters?: ArchiveFilters, retry?: { error: unknown }): Promise<void> {
    const request = this.archiveRequest;
    const signal = request.begin();
    const searching = filters && (filters.query.trim() || filters.format);
    this.archiveError = undefined;
    this.render();
    try {
      const result = searching
        ? await this.archive.search(filters, page, this.online.available, signal)
        : await this.archive.browse(folder, page, this.online.available, signal);
      if (request.isCurrent(signal)) {
        this.archivePage = result;
        if (retry) reportError(retry.error, 'library.browse', { folder, page, alternative: 'retry-on-reconnect' }, 'recovered');
      }
    } catch (error) {
      if (request.isCurrent(signal)) {
        const deferred = request.defer({ folder, page, filters: filters && { ...filters } }, error, !!retry);
        this.archiveError = reportError(error instanceof AppError ? error : new AppError(
          'NETWORK_FAILED', 'The Chiptune.app catalog could not be loaded.', { cause: error },
        ), 'library.browse', { folder, page, alternative: deferred ? 'last-valid-page' : undefined }, deferred ? 'deferred' : 'failed').message;
      }
    } finally {
      if (request.finish(signal)) this.render();
    }
  }

  /** Online track: save it on this device and add it to the end of the queue, as one action. */
  private async importTrack(track: CollectionTrack): Promise<void> {
    if (!track.playable || this.isShort(track) || this.importing.has(track.id)) return;
    this.importing.add(track.id);
    this.render();
    try {
      let saved = true;
      if (!this.local.get(track.id)?.playable) {
        const source = this.onlineAudioSource(track);
        const data = await source.getData('high');
        const companions = await source.getCompanions?.('high') ?? {};
        saved = await this.library.importOnline(track, data, companions);
        this.updateFiles(await this.library.localTracks());
      }
      this.message = saved ? 'Added to queue.' : 'Added to queue for this session. Storage is full.';
      this.saveQueue((queue) => updateQueue(queue, [track.id], 'append'));
    } catch (error) {
      this.showError(error, 'library.onlineImport');
    } finally {
      this.importing.delete(track.id);
      this.render();
    }
  }

  private downloadFavorites(): void {
    const tracks = this.state.favorites.map((saved) => this.local.get(saved.id) ?? saved);
    const url = URL.createObjectURL(new Blob([exportFavorites(tracks)], { type: 'text/plain;charset=utf-8' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = 'chiptune-dj-favorites.txt';
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  private async importFavorites(file: File): Promise<void> {
    try {
      if (file.size > FAVORITES_MAX_BYTES) throw new AppError('CORRUPT_FILE', 'The favorites file is too large', { details: { sizeBytes: file.size, maxBytes: FAVORITES_MAX_BYTES } });
      const tracks = parseFavorites(await file.text());
      this.editCollection((state) => {
        const merged = new Map(state.favorites.map((track) => [track.id, track]));
        for (const imported of tracks) if (!merged.has(imported.id)) merged.set(imported.id, imported);
        return { ...state, favorites: [...merged.values()] };
      });
      this.message = 'Favorites imported.';
      this.render();
      this.screen.showFavorites();
    } catch (error) {
      this.showError(error, 'library.importFavorites');
    }
  }

  private editCollection(edit: CollectionEdit): void {
    if (this.disposed) return;
    this.state = edit(this.state);
    this.edits.push(edit);
    if (this.storageRetry === undefined) void this.flushEdits(true);
  }

  private async retryStorageRead(): Promise<void> {
    const retry = this.storageRead;
    if (!retry || retry.running) return;
    retry.running = true;
    try {
      const [state, files] = await Promise.all([
        retry.state && !this.stateLoaded ? this.library.collectionState() : undefined,
        retry.files ? this.library.localTracks() : undefined,
      ]);
      if (this.disposed) return;
      if (state && !this.stateLoaded) {
        const starterQueue = this.edits.length ? [] : this.state.queue;
        this.state = this.edits.reduce((value, edit) => edit(value), state);
        this.stateLoaded = true;
        if (starterQueue.length && !this.state.queue.length && !this.state.queueCleared) {
          this.editCollection((value) => value.queue.length || value.queueCleared ? value : { ...value, queue: starterQueue });
        }
        if (this.state.magicMix?.length) {
          this.selectMix(this.state.magicMix);
          await this.magic.restore(this.state.magicMix);
          if (this.disposed) return;
        }
      }
      if (files) this.updateFiles(files);
      else {
        this.syncQueue();
        this.render();
      }
      this.storageRead = undefined;
      reportError(retry.failure, 'library.init', { alternative: 'reopen-storage' }, 'recovered');
      if (this.edits.length && this.storageRetry === undefined) void this.flushEdits(false);
    } catch (error) {
      if (this.disposed) return;
      this.storageRead = undefined;
      this.showError(new AppError('STORAGE_FAILED', 'The app storage could not be read', { cause: error }), 'library.init', 'failed');
    }
  }

  private async flushEdits(canRetry: boolean): Promise<void> {
    if (this.writing || !this.edits.length) return;
    this.writing = true;
    const count = this.edits.length;
    try {
      const saved = await this.library.modifyCollection((baseline) => {
        const edited = this.edits.slice(0, count).reduce((state, apply) => apply(state), baseline);
        return { ...edited, queue: edited.queue.filter((id) => !this.sessionTracks.has(id)) };
      });
      this.edits.splice(0, count);
      const previousQueue = this.state.queue;
      this.state = this.edits.reduce((state, apply) => apply(state), saved);
      if (this.sessionTracks.size) {
        const queue = [...this.state.queue];
        for (const [index, id] of previousQueue.entries()) {
          if (!this.sessionTracks.has(id) || queue.includes(id)) continue;
          const anchor = previousQueue.slice(index + 1).find((next) => queue.includes(next));
          queue.splice(anchor ? queue.indexOf(anchor) : queue.length, 0, id);
        }
        this.state = { ...this.state, queue };
      }
      this.stateLoaded = true;
      if (this.storageFailure) {
        reportError(this.storageFailure, 'library.saveCollection', { alternative: 'replay-edits' }, 'recovered');
        this.storageFailure = undefined;
      }
      if (previousQueue.length !== this.state.queue.length || previousQueue.some((id, i) => id !== this.state.queue[i])) this.syncQueue();
      this.render();
    } catch (error) {
      this.storageFailure ??= error;
      if (!this.disposed && canRetry && isTemporaryStorageError(error)) {
        this.storageRetry = setTimeout(() => {
          this.storageRetry = undefined;
          void this.flushEdits(false);
        }, 500);
      } else {
        this.showError(new AppError('STORAGE_FAILED', 'Changes are available for this session. They could not be saved.', {
          cause: error,
        }), 'library.saveCollection', 'deferred');
      }
      return;
    } finally {
      this.writing = false;
    }
    if (this.edits.length) void this.flushEdits(true);
  }

  private showError(error: unknown, where: string, outcome?: 'deferred' | 'failed'): void {
    const info = reportError(error, where, undefined, outcome);
    this.message = info.message;
    this.render();
  }
}

function isTemporaryStorageError(error: unknown): boolean {
  return error instanceof DOMException && ['AbortError', 'InvalidStateError', 'UnknownError'].includes(error.name);
}

const KEY_CACHE = 'chiptune-dj.keys';
const BPM_CACHE = 'chiptune-dj.bpms';

function loadNumericCache(key: string, isValid: (value: number) => boolean): Record<string, number> {
  try {
    const raw = JSON.parse(localStorage.getItem(key) ?? '{}') as unknown;
    if (!raw || typeof raw !== 'object') return {};
    const entries = Object.entries(raw).filter(
      (entry): entry is [string, number] => typeof entry[1] === 'number' && isValid(entry[1]),
    );
    return Object.fromEntries(entries);
  } catch {
    return {};
  }
}
