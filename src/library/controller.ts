import { AppError } from '../errors';
import { LibraryPreview } from '../audio/library-preview';
import type { Mixer } from '../audio/mixer';
import type { Player, Track } from '../dj/player';
import { deckBpm } from '../dj/tempo';
import { LibraryView } from '../ui/library-view';
import { reportError } from '../error-center';
import {
  EMPTY_COLLECTION_STATE, FAVORITES_MAX_BYTES, exportFavorites, favoriteRecord, isShortTrack, parseFavorites, updateQueue,
  type CollectionTrack, type CollectionState,
} from './collection';
import { Library, type LibraryTrack } from './library';
import { OnlineLibrary } from './online';
import { ONLINE_AUDIO_EXTENSIONS } from '../formats/registry';
import { LibraryArchive, type ArchiveFilters, type ArchivePage } from './archive';
import { MagicDownloads } from './magic-downloads';
import { MAGIC_MIX_SIZE, MagicMix } from './magic-mix';
import { hiddenArchiveCollections } from './archive-visibility';

export class LibraryController {
  readonly preview: LibraryPreview;
  /** Online tracks being saved and queued. */
  private readonly importing = new Set<string>();
  private readonly screen: LibraryView;
  private readonly online = new OnlineLibrary();
  private readonly archive = new LibraryArchive();
  private readonly local = new Map<string, LibraryTrack>();
  private readonly downloads: MagicDownloads;
  private readonly magic: MagicMix;
  private catalog: LibraryTrack[] = [];
  private state: CollectionState = EMPTY_COLLECTION_STATE;
  private stateLoaded = false;
  private readonly selection = new Set<string>();
  private readonly magicSelection = new Set<string>();
  private results: CollectionTrack[] = [];
  private onlineTotal = 0;
  private onlineRequest: AbortController | null = null;
  private archiveRequest: AbortController | null = null;
  private archivePage?: ArchivePage;
  private archiveError?: string;
  private writes = Promise.resolve();
  private shortTracksPending = false;
  private referenceBpm: number | null = null;
  private referenceKey: number | null = null;
  private keys = loadNumericCache(KEY_CACHE, (key) => Number.isInteger(key) && key >= 0 && key < 24);
  /** Tempos measured from console tracks' audio, by track id. */
  private bpms = loadNumericCache(BPM_CACHE, (bpm) => bpm >= 40 && bpm <= 300);
  private opened = false;
  private message = '';

  constructor(
    private readonly library: Library, private readonly player: Player, private readonly mixer: Mixer,
  ) {
    const hiddenCollections = hiddenArchiveCollections();
    this.downloads = new MagicDownloads(library, this.online, (id) => this.local.get(id), () => this.render(),
      () => player.playing);
    this.magic = new MagicMix(this.archive, this.downloads, {
      changed: () => this.render(),
      save: (tracks) => {
        this.state = { ...this.state, magicMix: tracks };
        this.selectMix(tracks);
        this.persist();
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
      onOnlineSearch: (query) => void this.search(query),
      onArchiveBrowse: (folder, page, filters) => void this.browseArchive(folder, page, filters),
      onOnlineImport: (track) => void this.importTrack(track),
      onAddFiles: (files) => void this.addFiles(files),
      onExport: () => this.downloadFavorites(),
      onImport: (file) => void this.importFavorites(file),
      onMagicMix: (action) => {
        this.message = '';
        this.magic.action(action, this.magicSelection.size ? this.magicSelection : undefined);
      },
    }, hiddenCollections);
    player.onChange(() => {
      this.downloads.playbackChanged();
      if (!this.preview.busy && this.updateReference()) this.render();
    });
  }

  async init(): Promise<void> {
    const [[set, collection], [state, imported]] = await Promise.all([
      Promise.all([this.library.setTracks(), this.library.catalogTracks()]),
      Promise.allSettled([this.library.collectionState(), this.library.localTracks()]),
    ]);
    this.catalog = [...collection, ...set];
    if (state.status === 'fulfilled') {
      this.state = state.value;
      this.stateLoaded = true;
    }
    const failed = [state, imported].find((result) => result.status === 'rejected');
    if (failed) {
      this.showError(new AppError('STORAGE_FAILED', 'The app storage could not be read', {
        cause: failed.reason,
      }), 'library.init');
    }
    const files = imported.status === 'fulfilled' ? imported.value : [];
    if (!this.state.queue.length && !this.state.queueCleared) {
      const candidates = [...this.catalog, ...files]
        .filter((track) => track.playable && !this.isShort(track, track.fileRevision));
      for (let i = candidates.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [candidates[i], candidates[j]] = [candidates[j], candidates[i]];
      }
      this.state = { ...this.state, queue: candidates.slice(0, 4).map(({ id }) => id) };
      if (this.stateLoaded) this.persist();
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
    this.opened = true;
    this.updateReference();
    this.render();
    this.screen.open(opener);
  }

  /** Empties the queue. The playing track keeps playing (the player keeps it) but is no longer queued. */
  clearQueue(): void {
    this.state = { ...this.state, queue: [], queuedOnline: undefined, queueCleared: true };
    this.persist();
    this.syncQueue();
  }

  removeFromQueue(id: string): void {
    this.saveQueue(this.state.queue.filter((entry) => entry !== id));
  }

  async addFiles(files: File[]): Promise<void> {
    try {
      const known = new Map(this.local);
      const added = await this.library.addFiles(files);
      this.message = added ? `${added} ${added === 1 ? 'file' : 'files'} added.` : 'No files added.';
      const imported = await this.library.localTracks();
      // Files added with "+" go straight into the queue and stay there.
      const fresh = imported.filter((track) => {
        const previous = known.get(track.id);
        const replacesShort = previous && previous.fileRevision !== track.fileRevision && this.isShort(previous, previous.fileRevision);
        return (!previous || replacesShort) && track.playable && !this.isShort(track, track.fileRevision);
      }).map(({ id }) => id);
      if (fresh.length) {
        this.state = { ...this.state, queue: [...new Set([...this.state.queue, ...fresh])] };
        this.persist();
      }
      this.updateFiles(imported);
    } catch (error) {
      this.showError(error, 'library.addFiles');
    }
  }

  private didClose(): void {
    this.opened = false;
    this.onlineRequest?.abort();
    if (this.archiveRequest) {
      this.archiveRequest.abort();
      this.archiveRequest = null;
      this.archivePage = undefined;
    }
    void this.preview.stop();
  }

  private syncQueue(): void {
    const queuedOnline = new Map(this.state.queuedOnline?.map((track) => [track.id, track]));
    const tracks = this.state.queue.flatMap((id) => {
      const entry = this.local.get(id);
      const remote = queuedOnline.get(id);
      if (this.isShort(entry) || this.isShort(remote)) return [];
      if (entry?.playable) return [this.asPlayerTrack(entry, entry.getData)];
      return remote ? [{ ...this.asRemotePlayerTrack(remote), waitAtEnd: true }] : [];
    });
    this.player.setPlaylist(tracks);
  }

  private updateFiles(imported: LibraryTrack[]): void {
    this.local.clear();
    for (const track of [...this.catalog, ...imported]) {
      const previous = this.local.get(track.id);
      this.local.set(track.id, previous ? {
        ...previous, ...track, bpm: track.bpm ?? previous.bpm ?? this.measuredBpm(track.id), key: track.key ?? previous.key ?? this.keys[track.id],
        platform: track.platform ?? previous.platform,
        game: track.game ?? previous.game, description: track.description ?? previous.description,
        durationMs: track.durationMs ?? previous.durationMs,
        getCompanions: previous.getCompanions ?? track.getCompanions,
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
    track: CollectionTrack & Pick<LibraryTrack, 'getCompanions' | 'fileRevision'>, getData: Track['getData'],
  ): Track {
    return {
      id: track.id, name: track.name, ext: track.ext, bpm: track.bpm, getData, getCompanions: track.getCompanions,
      source: track.source === 'catalog' ? 'set' : track.source,
      onDuration: (durationMs) => this.rememberShortDuration(track.id, durationMs, track.fileRevision),
    };
  }

  private asRemotePlayerTrack(track: CollectionTrack): Track {
    const getAudio: NonNullable<Track['getAudio']> = async (priority) => {
      const { data, companions } = await this.downloads.prepare(track, priority === 'high' ? 'high' : 'normal');
      return [data, companions];
    };
    return { ...this.asPlayerTrack(this.withMeasured(track), async (priority = 'high') => (await getAudio(priority))[0]), getAudio };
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
    if (this.shortTracksPending) return;
    this.shortTracksPending = true;
    // Let the player finish its deck-load callback before updating its playlist.
    queueMicrotask(() => {
      this.shortTracksPending = false;
      const queue = this.state.queue.filter((entry) => !isShortTrack(this.observedShortDuration(entry)));
      if (queue.length !== this.state.queue.length) {
        if (!queue.length) this.state = { ...this.state, queueCleared: true };
        this.saveQueue(queue);
      } else {
        this.persist();
      }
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

  private render(): void {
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
      archiveLoading: !!this.archiveRequest,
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
      onlineLoading: !!this.onlineRequest,
      onlineTotal: this.onlineTotal,
      message: this.message,
      magicMix: this.magic.view(),
    });
  }

  private toggleLike(track: CollectionTrack): void {
    const matches = this.state.favorites.some(({ id }) => id === track.id);
    const favorites = matches ? this.state.favorites.filter(({ id }) => id !== track.id)
      : [...this.state.favorites, favoriteRecord(track)];
    this.state = { ...this.state, favorites };
    this.persist();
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
    const incoming = this.player.mix && !this.player.mix.seek ? this.player.playlist[this.player.index + 1]?.id : undefined;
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
    const queue = updateQueue(this.state.queue, [...retained, ...selected], mode);
    (magic ? this.magicSelection : this.selection).clear();
    this.message = 'Queue updated.';
    this.saveQueue(queue, draft.filter(({ id }) => !this.local.get(id)?.playable));
    this.render();
  }

  private saveQueue(queue: string[], remote: CollectionTrack[] = []): void {
    const ids = new Set(queue);
    const references = new Map(this.state.queuedOnline?.filter(({ id }) => ids.has(id)).map((track) => [track.id, track]));
    for (const track of remote) references.set(track.id, favoriteRecord(track));
    this.state = { ...this.state, queue, queuedOnline: references.size ? [...references.values()] : undefined };
    this.persist();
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
    if (local?.playable) {
      void this.preview.play(this.asPlayerTrack(local, local.getData));
      return;
    }
    const sameTrack = (entry: CollectionTrack) =>
      entry.id === track.id && entry.ext === track.ext && entry.description === track.description;
    if (this.state.magicMix?.some(sameTrack) || this.state.queuedOnline?.some(sameTrack)) {
      void this.preview.play(this.asRemotePlayerTrack(track));
      return;
    }
    const getCompanions = this.online.hasCompanions(track) ? () => this.online.companions(track) : undefined;
    void this.preview.play(this.asPlayerTrack({ ...track, getCompanions }, () => this.online.download(track)));
  }

  private async search(query: string): Promise<void> {
    this.onlineRequest?.abort();
    this.onlineRequest = null;
    this.message = '';
    const term = query.trim();
    if (term.length < 2) {
      this.results = [];
      this.onlineTotal = 0;
      this.render();
      return;
    }
    const request = new AbortController();
    this.onlineRequest = request;
    this.render();
    try {
      const result = await this.online.search(term.slice(0, 100), request.signal);
      if (this.onlineRequest !== request || request.signal.aborted) return;
      this.results = result.items;
      this.onlineTotal = result.total;
    } catch (error) {
      if (!request.signal.aborted) this.showError(error, 'library.search');
    } finally {
      if (this.onlineRequest === request) {
        this.onlineRequest = null;
        this.render();
      }
    }
  }

  private async browseArchive(folder: number, page: number, filters?: ArchiveFilters): Promise<void> {
    this.archiveRequest?.abort();
    const request = new AbortController();
    this.archiveRequest = request;
    const searching = filters && (filters.query.trim() || filters.format);
    if (!searching) this.archivePage = undefined;
    this.archiveError = undefined;
    this.render();
    try {
      const result = searching
        ? await this.archive.search(filters, page, this.online.available, request.signal)
        : await this.archive.browse(folder, page, this.online.available, request.signal);
      if (!request.signal.aborted) this.archivePage = result;
    } catch (error) {
      if (!request.signal.aborted) this.archiveError = error instanceof AppError
        ? error.message : 'The Chiptune.app catalog could not be loaded.';
    } finally {
      if (this.archiveRequest === request) {
        this.archiveRequest = null;
        this.render();
      }
    }
  }

  /** Online track: save it on this device and add it to the end of the queue, as one action. */
  private async importTrack(track: CollectionTrack): Promise<void> {
    if (!track.playable || this.isShort(track) || this.importing.has(track.id)) return;
    this.importing.add(track.id);
    this.render();
    try {
      if (!this.local.get(track.id)?.playable) {
        const data = await this.online.download(track);
        await this.library.importOnline(track, data, await this.online.companions(track));
        this.updateFiles(await this.library.localTracks());
      }
      this.message = 'Added to queue.';
      this.saveQueue(updateQueue(this.state.queue, [track.id], 'append'));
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
      const merged = new Map(this.state.favorites.map((track) => [track.id, track]));
      for (const imported of tracks) if (!merged.has(imported.id)) merged.set(imported.id, imported);
      this.state = { ...this.state, favorites: [...merged.values()] };
      this.message = 'Favorites imported.';
      this.persist();
      this.render();
      this.screen.showFavorites();
    } catch (error) {
      this.showError(error, 'library.importFavorites');
    }
  }

  private persist(): void {
    if (!this.stateLoaded) {
      this.showError(new AppError('STORAGE_FAILED', 'Changes are temporary because saved data could not be read'), 'library.saveCollection');
      return;
    }
    const snapshot = this.state;
    this.writes = this.writes.then(() => this.library.saveCollection(snapshot)).catch((error) => {
      this.showError(error, 'library.saveCollection');
    });
  }

  private showError(error: unknown, where: string): void {
    const info = reportError(error, where);
    this.message = info.message;
    this.render();
  }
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
