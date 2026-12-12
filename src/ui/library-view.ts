import { filterCollection, type CollectionTrack } from '../library/collection';
import type { ArchiveFilters, ArchiveFolderId, ArchivePage } from '../library/archive';
import type { MagicMixAction, MagicMixViewState } from '../library/magic-mix';
import { camelotLabel, keyColor } from '../dj/key';
import { bpmNumber, button, el, setPressed } from './library-dom';
import { renderLibraryTrackRow, type LibraryTrackRow } from './library-track-row';
import { icon } from './icons';
import { LibraryBrowse } from './library-browse';
import { LibraryMagicMixControls, magicMixSummary } from './library-magic-mix';
import type { ManageDownloads } from './library-downloads';
import './library.css';

type Mode = 'tracks' | 'favorites' | 'online' | 'archive' | 'magic';
export interface LibraryViewHandlers {
  onClose(): void;
  onLike(track: CollectionTrack): void;
  onSelect(track: CollectionTrack, scope?: 'magic'): void;
  onPreview(track: CollectionTrack): void;
  onStopPreview(): void;
  onQueue(mode: 'append' | 'replace', scope?: 'magic'): void;
  onRemoteQueryChanged(): void;
  onOnlineSearch(query: string): void;
  onArchiveBrowse(folder: ArchiveFolderId, page: number, filters?: ArchiveFilters): void;
  onOnlineImport(track: CollectionTrack): void;
  onAddFiles(files: File[]): void;
  onExport(): void;
  onImport(file: File): void;
  onMagicMix?(action: MagicMixAction): void;
  manageDownloads?: ManageDownloads;
}

export interface LibraryViewState {
  tracks: readonly CollectionTrack[];
  favorites: readonly CollectionTrack[];
  online: readonly CollectionTrack[];
  favoriteIds: readonly string[];
  selectedIds: readonly string[];
  magicSelectedIds?: readonly string[];
  /** Online tracks being saved and added to the queue. */
  importingIds?: readonly string[];
  referenceBpm: number | null;
  /** Key of the playing track (src/dj/key.ts), or null when unknown. */
  referenceKey?: number | null;
  previewId: string | null;
  previewLoading: boolean;
  onlineAvailable: boolean;
  onlineLoading: boolean;
  onlineTotal: number;
  archive?: ArchivePage;
  archiveLoading?: boolean;
  archiveError?: string;
  magicMix?: MagicMixViewState;
  message?: string;
}

const EMPTY: LibraryViewState = {
  tracks: [], favorites: [], online: [], favoriteIds: [], selectedIds: [],
  referenceBpm: null, previewId: null, previewLoading: false,
  onlineAvailable: false, onlineLoading: false, onlineTotal: 0,
};

/** Tabs. Chiptune.app search ('online') has no tab: Browse offers it when its own search finds nothing. */
const MODES = { tracks: 'Tracks', favorites: 'Favorites', archive: 'Browse', magic: 'Magic Mix' } as const;
const PLATFORM_NAMES: Record<string, string> = {
  NES: 'Nintendo NES', SNS: 'Super Nintendo', N64: 'Nintendo 64', GBY: 'Game Boy',
  GEN: 'Mega Drive', SEG: 'Sega', PSX: 'PlayStation', ARC: 'Arcade',
  DOS: 'DOS', WIN: 'Windows', MID: 'MIDI', TRK: 'Tracker', UNK: 'Unknown',
};
export class LibraryView {
  private readonly dialog = el('dialog', 'library-dialog');
  private readonly modeButtons = new Map<Mode, HTMLButtonElement>();
  private readonly search = el('input', 'library-search');
  private readonly form = el('form', 'library-search-form');
  private readonly clearSearch = button('Clear search', 'library-clear', 'remove');
  private readonly filters = el('div', 'library-filter-row');
  private readonly platforms = el('div', 'library-platforms');
  private readonly match = button('Matching songs', 'library-filter-action library-match', 'metronome');
  private readonly matchReference = el('span', 'library-match-reference');
  private readonly details = el('span', 'library-count');
  private readonly downloadProgress = el('progress', 'library-download-progress');
  private readonly message = el('p', 'library-message');
  private readonly results = el('ul', 'library-results');
  private readonly browse: LibraryBrowse;
  private readonly magicControls: LibraryMagicMixControls;
  private readonly empty = el('p', 'library-empty');
  private readonly onlineFallback = el('a', 'library-source-page library-online-fallback', 'Open Chiptune.app');
  /** Back from Chiptune.app results to Browse. */
  private readonly onlineBack = button('‹ Back to Browse', 'library-text-action library-online-back');
  private readonly scroll = el('div', 'library-scroll');
  private readonly bottom = el('footer', 'library-bottom');
  private readonly preview = el('div', 'library-preview');
  private readonly previewTitle = el('strong');
  private readonly selection = el('div', 'library-selection');
  private readonly selectedCount = el('span');
  private readonly favoritesActions = el('div', 'library-actions');
  private readonly favoritesMenu = el('div', 'library-actions-menu');
  private readonly favoritesMenuButton = button('Favorites actions', 'library-heading-icon', 'more');
  private readonly localActions = el('div', 'library-actions');
  private readonly localFilters = { tracks: new Set<string>(), favorites: new Set<string>(), magic: new Set<string>() };
  private mode: Mode = 'tracks';
  private opener?: HTMLElement;
  private state = EMPTY;
  private localQuery = '';
  private magicQuery = '';
  private generatingFrom?: string;
  private readonly append = button('Add to queue', 'library-append', 'queueAdd');
  private readonly replace = button('Replace upcoming tracks', 'library-replace', 'queueReplace');
  private matching = false;
  private rowKey = '';
  private chipKey = '';
  constructor(private readonly handlers: LibraryViewHandlers, hiddenCollections: Set<string>) {
    this.browse = new LibraryBrowse(this.scroll, {
      onBrowse: (folder, page, filters) => this.handlers.onArchiveBrowse(folder, page, filters),
      onOnlineSearch: () => this.searchOnline(),
      onRootFocus: () => this.modeButtons.get('archive')?.focus({ preventScroll: true }),
      onRefresh: () => this.refreshResults(),
    }, hiddenCollections);
    this.magicControls = new LibraryMagicMixControls((action) => {
      if (action === 'generate') {
        this.magicQuery = '';
        this.localFilters.magic.clear();
        this.setMode('magic');
        this.generatingFrom = this.state.magicMix?.tracks[0]?.id ?? '';
      }
      this.handlers.onMagicMix?.(action);
    }, handlers.manageDownloads);
    this.dialog.setAttribute('aria-labelledby', 'library-title');
    this.dialog.addEventListener('cancel', (event) => {
      event.preventDefault();
      if (this.magicControls.closeMenu(true)) return;
      if (!this.favoritesMenu.hidden) this.setFavoritesMenu(false, true);
      else this.close();
    });
    this.dialog.addEventListener('click', (event) => {
      if (!(event.target instanceof Node)) return;
      if (!this.favoritesActions.contains(event.target)) this.setFavoritesMenu(false);
      if (!this.magicControls.element.contains(event.target)) this.magicControls.closeMenu();
    });

    const frame = el('div', 'library-frame');
    const header = el('header', 'library-header');
    this.dialog.dataset.tutorial = 'library-dialog';
    this.selection.dataset.tutorial = 'selection';
    this.magicControls.element.dataset.tutorial = 'magic-controls';
    const heading = el('div', 'library-heading');
    const title = el('h1', '', 'Library');
    title.id = 'library-title';
    const back = button('Back to player', 'library-back', 'patternBack');
    back.dataset.tutorial = 'return';
    back.onclick = () => this.close();
    heading.append(back, title);

    const tabs = el('nav', 'library-tabs');
    tabs.dataset.tutorial = 'tabs';
    tabs.setAttribute('aria-label', 'Library sections');
    for (const [mode, label] of Object.entries(MODES) as [Exclude<Mode, 'online'>, string][]) {
      const tab = button(label, 'library-tab', mode === 'magic' ? 'transitionAuto' : undefined);
      if (mode === 'magic') tab.append(el('span', '', label));
      tab.onclick = () => this.setMode(mode);
      this.modeButtons.set(mode, tab);
      if (mode === 'magic') tab.dataset.tutorial = 'magic';
      tabs.append(tab);
    }

    this.search.type = 'search';
    this.search.autocomplete = 'off';
    this.search.enterKeyHint = 'search';
    this.search.maxLength = 100;
    this.search.addEventListener('input', (event) => {
      if (!(event instanceof InputEvent && event.isComposing)) this.changeSearch();
    });
    this.search.addEventListener('compositionend', () => this.changeSearch());
    this.clearSearch.onclick = () => {
      this.search.value = '';
      this.changeSearch();
      this.search.focus();
    };
    const searchIcon = icon('search');
    searchIcon.classList.add('library-search-icon');
    this.form.setAttribute('role', 'search');
    this.form.append(searchIcon, this.search, this.clearSearch);
    this.form.onsubmit = (event) => {
      event.preventDefault();
      this.changeSearch(true);
    };

    this.platforms.setAttribute('role', 'group');
    this.platforms.setAttribute('aria-label', 'Filter by platform');
    this.match.onclick = () => {
      this.matching = !this.matching;
      this.scroll.scrollTop = 0;
      if (this.matching) this.platforms.scrollLeft = 0;
      this.refreshResults();
    };
    this.filters.append(this.platforms, this.match);
    const headingActions = el('div', 'library-heading-actions');
    const importLocal = button('Add files', 'library-heading-icon', 'add');
    importLocal.title = 'Add files';
    const tracksInput = this.fileInput(true, '', (files) => this.handlers.onAddFiles(files));
    importLocal.onclick = () => tracksInput.click();
    this.localActions.append(importLocal, tracksInput);
    const exportFavorites = button('Export text', 'library-text-action');
    exportFavorites.prepend(icon('exportFile'));
    exportFavorites.onclick = () => {
      this.setFavoritesMenu(false, true);
      this.handlers.onExport();
    };
    const importFavorites = button('Import text', 'library-text-action');
    importFavorites.prepend(icon('importFile'));
    const favoritesInput = this.fileInput(false, '.txt,.json,text/plain,application/json', ([file]) => this.handlers.onImport(file));
    importFavorites.onclick = () => {
      this.setFavoritesMenu(false, true);
      favoritesInput.click();
    };
    this.favoritesMenu.id = 'library-favorites-actions';
    this.favoritesMenu.setAttribute('role', 'group');
    this.favoritesMenu.setAttribute('aria-label', 'Favorites actions');
    this.favoritesMenu.append(importFavorites, exportFavorites);
    this.favoritesMenuButton.title = 'Favorites actions';
    this.favoritesMenuButton.setAttribute('aria-controls', this.favoritesMenu.id);
    this.favoritesMenuButton.onclick = () => this.setFavoritesMenu(this.favoritesMenu.hidden);
    this.setFavoritesMenu(false);
    this.favoritesActions.append(this.favoritesMenuButton, this.favoritesMenu, favoritesInput);
    headingActions.append(this.localActions, this.favoritesActions, this.magicControls.element);
    heading.append(headingActions);
    this.downloadProgress.setAttribute('aria-label', 'Magic Mix tracks saved offline');
    header.append(heading, tabs, this.form, this.filters, this.downloadProgress);

    this.message.setAttribute('role', 'status');
    this.onlineFallback.href = 'https://chiptune.app/';
    this.onlineFallback.target = '_blank';
    this.onlineFallback.rel = 'noopener noreferrer';
    this.onlineBack.onclick = () => this.setMode('archive');
    this.scroll.append(this.onlineBack, this.browse.nav, this.details, this.message, this.browse.visibility,
      this.browse.folders, this.results, this.empty, this.browse.retry, this.browse.onlineSearch, this.onlineFallback);

    const stop = button('Stop preview', 'library-stop', 'remove');
    stop.onclick = () => {
      if (document.activeElement === stop) {
        const key = `preview:${this.state.previewId}`;
        const audition = this.results.querySelector<HTMLButtonElement>(`[data-library-focus="${CSS.escape(key)}"]:not(:disabled)`);
        (audition ?? this.modeButtons.get(this.mode))?.focus({ preventScroll: true });
      }
      this.handlers.onStopPreview();
    };
    this.preview.setAttribute('aria-label', 'Preview');
    this.preview.append(icon('solo'), this.previewTitle, stop);
    const { append, replace } = this;
    append.append(el('span', '', 'Add to queue'));
    append.title = append.getAttribute('aria-label')!;
    append.onclick = () => this.handlers.onQueue('append', this.mode === 'magic' ? 'magic' : undefined);
    replace.append(el('span', '', 'Replace'));
    replace.title = replace.getAttribute('aria-label')!;
    replace.onclick = () => this.handlers.onQueue('replace', this.mode === 'magic' ? 'magic' : undefined);
    this.selectedCount.setAttribute('aria-live', 'polite');
    this.selection.append(this.selectedCount, append, replace);
    this.bottom.append(this.preview, this.selection);
    frame.append(header, this.scroll, this.bottom);
    this.dialog.append(frame);
    document.body.append(this.dialog);
    this.setMode('tracks');
  }

  open(opener: HTMLElement): void {
    if (this.dialog.open) return;
    this.opener = opener;
    this.dialog.showModal();
    this.dialog.querySelector<HTMLButtonElement>('.library-back')?.focus();
    if (this.mode === 'archive') this.browse.restoreScroll();
    this.refreshResults();
    this.browse.ensureLoaded();
    if (this.mode === 'archive' && this.browse.hasPendingQuery) this.browse.scheduleSearch();
  }

  private showMagicSelection(): void {
    this.scroll.scrollTo({
      top: this.scroll.scrollHeight,
      behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth',
    });
    this.append.focus({ preventScroll: true });
  }

  close(): void {
    if (!this.dialog.open) return;
    this.generatingFrom = undefined;
    this.browse.rememberScroll();
    this.browse.cancelSearch();
    this.setFavoritesMenu(false);
    this.magicControls.closeMenu();
    this.dialog.close();
    this.opener?.focus();
    this.opener = undefined;
    this.handlers.onClose();
  }

  dispose(): void {
    this.browse.cancelSearch();
    if (this.dialog.open) this.dialog.close();
    this.opener = undefined;
    this.dialog.remove();
  }

  showFavorites(): void {
    this.setMode('favorites');
  }

  render(state: LibraryViewState): void {
    this.state = state;
    if (this.dialog.open) this.refreshResults();
    if (this.generatingFrom !== undefined && !state.magicMix?.busy) {
      const previous = this.generatingFrom;
      this.generatingFrom = undefined;
      if (this.dialog.open && this.mode === 'magic' && !this.selection.hidden &&
          state.magicMix?.tracks[0]?.id !== previous) this.showMagicSelection();
    }
  }

  private fileInput(multiple: boolean, accept: string, onFiles: (files: File[]) => void): HTMLInputElement {
    const input = el('input');
    input.type = 'file';
    input.hidden = true;
    input.multiple = multiple;
    input.accept = accept;
    input.onchange = () => {
      const files = Array.from(input.files ?? []);
      input.value = '';
      if (files.length) onFiles(files);
    };
    return input;
  }

  private setFavoritesMenu(open: boolean, restoreFocus = false): void {
    this.favoritesMenu.hidden = !open;
    this.favoritesMenuButton.setAttribute('aria-expanded', String(open));
    if (restoreFocus) this.favoritesMenuButton.focus();
  }

  private changeSearch(immediate = false): void {
    const value = this.search.value;
    this.clearSearch.hidden = !value;
    if (this.mode === 'tracks' || this.mode === 'favorites' || this.mode === 'magic') {
      if (this.mode === 'magic') this.magicQuery = value;
      else this.localQuery = value;
      this.scroll.scrollTop = 0;
      this.refreshResults();
      return;
    }
    if (this.browse.setQuery(value)) this.handlers.onRemoteQueryChanged();
    if (this.mode === 'archive' && value.trim() !== this.browse.applied.query) this.browse.onlineSearch.hidden = true;
    this.browse.scheduleSearch(immediate || !value.trim(), () => {
      if (this.mode === 'online') this.setMode('archive');
    });
  }

  private setMode(mode: Mode): void {
    if (mode === this.mode && mode === 'archive') return;
    this.browse.rememberScroll();
    this.browse.cancelSearch();
    this.setFavoritesMenu(false);
    this.magicControls.closeMenu();
    this.mode = mode;
    if (mode !== 'magic') this.generatingFrom = undefined;
    this.platforms.scrollLeft = 0;
    for (const [key, tab] of this.modeButtons) {
      if (key === (mode === 'online' ? 'archive' : mode)) tab.setAttribute('aria-current', 'page');
      else tab.removeAttribute('aria-current');
    }
    this.localActions.hidden = mode !== 'tracks';
    this.favoritesActions.hidden = mode !== 'favorites';
    this.filters.hidden = mode === 'online';
    this.magicControls.element.hidden = mode !== 'magic';
    this.results.setAttribute('aria-label', mode === 'magic' ? 'Magic Mix tracks' : 'Track list');
    if (mode === 'magic') this.details.setAttribute('aria-live', 'polite');
    else this.details.removeAttribute('aria-live');
    this.search.value = mode === 'archive' ? this.browse.query : mode === 'online' ? this.browse.applied.query
      : mode === 'magic' ? this.magicQuery : this.localQuery;
    this.search.placeholder = mode === 'archive' ? 'Search tracks or folders'
      : mode === 'online' ? 'Search Chiptune.app' : mode === 'favorites' ? 'Search favorites'
      : mode === 'magic' ? 'Search Magic Mix' : 'Search tracks';
    this.search.setAttribute('aria-label', this.search.placeholder);
    this.clearSearch.hidden = !this.search.value;
    if (mode === 'archive') this.browse.restoreScroll();
    else this.scroll.scrollTop = 0;
    this.refreshResults();
    this.browse.ensureLoaded();
    if (mode === 'archive' && this.browse.hasPendingQuery) this.browse.scheduleSearch();
  }

  /** Runs the current Browse words on the live Chiptune.app (for songs added after the published snapshot). */
  private searchOnline(): void {
    const query = this.browse.applied.query.trim();
    if (!this.state.onlineAvailable || query.length < 2) return;
    this.setMode('online');
    this.handlers.onOnlineSearch(query);
    this.onlineBack.focus({ preventScroll: true });
  }

  private refreshFilterChips(tracks: readonly CollectionTrack[], local: Set<string> | undefined): void {
    const archive = this.mode === 'archive';
    this.match.hidden = !local || this.mode === 'magic';
    if (!archive && !local) return;
    const options = new Map<string, { label: string; description: string }>();
    options.set('', { label: 'All', description: archive ? 'All formats' : 'All tracks' });
    if (archive) {
      for (const format of this.browse.formats) {
        options.set(format, { label: format.toUpperCase(), description: `Format: ${format.toUpperCase()}` });
      }
    } else {
      const tags = new Map([...local ?? []].map((id) => [id, id.slice(id.indexOf(':') + 1)]));
      for (const { platform, ext } of tracks) {
        if (platform && platform !== 'UNK') tags.set(`platform:${platform}`, platform);
        else if (ext) tags.set(`format:${ext.toUpperCase()}`, ext.toUpperCase());
        else tags.set('platform:UNK', 'UNK');
      }
      for (const [id, label] of [...tags].sort((a, b) => a[1].localeCompare(b[1]))) {
        options.set(id, id.startsWith('format:') ? { label, description: `Format: ${label}` }
          : { label: label === 'UNK' ? 'Unknown' : label, description: PLATFORM_NAMES[label] ?? label });
      }
    }
    const key = `${this.mode}:${[...options.keys()].join('|')}`;
    if (key !== this.chipKey) {
      this.chipKey = key;
      this.platforms.setAttribute('aria-label', archive ? 'Filter by format' : 'Filter by platform or format');
      this.platforms.replaceChildren(this.matchReference, ...[...options].map(([id, { label, description }]) => {
        const chip = button(label, 'library-platform');
        chip.setAttribute('aria-label', description);
        chip.title = description;
        chip.dataset.filter = id;
        chip.onclick = () => {
          if (archive) this.browse.applyFilters(this.browse.applied.format === id ? '' : id);
          else if (local) {
            if (!id) local.clear();
            else if (!local.delete(id)) local.add(id);
            this.scroll.scrollTop = 0;
            this.refreshResults();
          }
        };
        return chip;
      }));
    }
    for (const chip of this.platforms.querySelectorAll<HTMLButtonElement>('[data-filter]')) {
      const id = chip.dataset.filter ?? '';
      setPressed(chip, archive ? id === this.browse.applied.format : id ? !!local?.has(id) : !local?.size);
    }
  }

  private refreshResults(): void {
    const s = this.state;
    const online = this.mode === 'online';
    const archive = this.mode === 'archive';
    const magic = this.mode === 'magic';
    const mix = magic ? s.magicMix : undefined;
    const source = magic ? (mix?.tracks ?? []) : archive ? (s.archive?.tracks ?? []) : online ? s.online
      : this.mode === 'favorites' ? s.favorites : s.tracks;
    const local = this.mode === 'tracks' || this.mode === 'favorites' || this.mode === 'magic'
      ? this.localFilters[this.mode] : undefined;
    this.browse.refresh({ active: archive, archive: s.archive, loading: s.archiveLoading, error: s.archiveError });
    const selected = new Set(magic ? s.magicSelectedIds : s.selectedIds);
    if (magic) this.magicControls.render(mix, s.onlineAvailable, selected);
    this.downloadProgress.hidden = !mix?.tracks.length || !(mix.savingOffline || mix.offline.length);
    if (mix && !this.downloadProgress.hidden) {
      this.downloadProgress.max = mix.tracks.length;
      this.downloadProgress.value = mix.offline.length;
    }
    this.refreshFilterChips(source, local);
    if (s.referenceBpm === null) this.matching = false;
    this.match.disabled = s.referenceBpm === null;
    setPressed(this.match, this.matching);
    const refKey = s.referenceKey ?? null;
    const matchLabel = s.referenceBpm === null ? ''
      : `${bpmNumber.format(s.referenceBpm)} BPM${refKey !== null ? ` · ${camelotLabel(refKey)}` : ''}`;
    this.matchReference.hidden = !local || magic || !this.matching;
    if (this.matchReference.textContent !== matchLabel) this.matchReference.textContent = matchLabel;
    this.match.style.setProperty('--key-color', refKey !== null && this.matching ? keyColor(refKey) : 'transparent');
    this.match.title = this.matching ? `Matching songs · ${matchLabel}` : 'Matching songs';
    this.match.setAttribute('aria-label', this.matching
      ? `Songs close to ${matchLabel}, harmonic keys first` : 'Show songs that match the current track’s BPM and key');

    const tracks = !local ? source : filterCollection([...source], {
      query: magic ? this.magicQuery : this.localQuery,
      platforms: [...local ?? []].filter((filter) => filter.startsWith('platform:')).map((filter) => filter.slice('platform:'.length)),
      formatsWithoutPlatform: [...local ?? []].filter((filter) => filter.startsWith('format:')).map((filter) => filter.slice('format:'.length)),
      bpm: !magic && this.matching ? s.referenceBpm : null,
      key: !magic && this.matching ? refKey : null,
    });
    const count = tracks.length;
    const onlineTotal = online ? ` on Chiptune.app${s.onlineTotal > source.length ? ` · ${s.onlineTotal} found` : ''}` : '';
    const countText = magic
      ? magicMixSummary(mix, count)
      : archive
      ? s.archive ? `${(s.archive.matches ?? s.archive.total).toLocaleString('en')} ${s.archive.matches === undefined
        ? 'tracks' : s.archive.matches === 1 ? 'matching track' : 'matching tracks'}` : ''
      : `${count} ${count === 1 ? 'track' : 'tracks'}${onlineTotal}`;
    const searching = (online && s.onlineLoading) || (archive && !!s.archiveLoading && this.browse.filtered);
    const status = searching && countText ? `${countText} · Searching…` : countText;
    this.details.hidden = archive || (magic && !count);
    if (this.details.textContent !== status) this.details.textContent = status;
    if (archive) this.browse.setStatus(status);
    const message = magic ? s.message || mix?.message || '' : (archive && count > 0 ? s.archiveError : undefined) ?? s.message ?? '';
    if (this.message.textContent !== message) this.message.textContent = message;
    this.message.hidden = !message;
    this.results.hidden = count === 0;
    this.scroll.setAttribute('aria-busy', String((online && s.onlineLoading) || (archive && !!s.archiveLoading) || !!mix?.busy));
    this.empty.hidden = count > 0 || (archive && !this.browse.filtered && !!s.archive?.directories.length);
    this.onlineFallback.hidden = !online || s.onlineAvailable || count > 0;
    this.onlineBack.hidden = !online;
    const query = this.browse.applied.query.trim();
    this.browse.onlineSearch.hidden = !archive || count > 0 || !!s.archiveLoading || !s.onlineAvailable ||
      query.length < 2 || this.browse.query.trim() !== query;
    const onlineLabel = `Search Chiptune.app for “${query}”`;
    if (!this.browse.onlineSearch.hidden && this.browse.onlineSearch.textContent !== onlineLabel) this.browse.onlineSearch.textContent = onlineLabel;
    if (count === 0) this.empty.textContent = this.emptyText();

    const favorites = new Set(s.favoriteIds);
    const importing = new Set(s.importingIds ?? []);
    const available = new Map(s.tracks.map((track) => [track.id, track]));
    const rows: LibraryTrackRow[] = tracks.map((track) => ({
      track,
      aliases: archive ? s.archive?.aliases?.[track.id] : undefined,
      liked: favorites.has(track.id),
      selected: selected.has(track.id),
      previewing: s.previewId === track.id,
      available: available.has(track.id),
      importing: importing.has(track.id),
      queueable: magic && !track.unavailable,
    }));
    const rowsKey = JSON.stringify([this.mode, rows]);
    if (rowsKey !== this.rowKey) {
      const focused = document.activeElement;
      const focusKey = focused instanceof HTMLElement ? focused.dataset.libraryFocus : undefined;
      const previousIndex = focusKey
        ? Array.from(this.results.children).indexOf(focused?.closest('.library-track') ?? this.results) : -1;
      this.rowKey = rowsKey;
      const handlers = magic ? { ...this.handlers, onSelect: (track: CollectionTrack) => this.handlers.onSelect(track, 'magic') }
        : this.handlers;
      this.results.replaceChildren(...rows.map((row) => renderLibraryTrackRow(row, s.referenceKey, handlers)));
      if (focusKey) {
        const buttons = Array.from(this.results.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'));
        const replacement = buttons.find((element) => element.dataset.libraryFocus === focusKey);
        const nearby = this.results.children[Math.min(previousIndex, count - 1)]
          ?.querySelector<HTMLButtonElement>('button:not(:disabled)');
        (replacement ?? nearby ?? this.modeButtons.get(this.mode))?.focus({ preventScroll: true });
      }
    }

    const active = s.previewId !== null || s.previewLoading;
    this.preview.hidden = !active;
    if (magic && !selected.size && this.selection.contains(document.activeElement)) {
      this.modeButtons.get('magic')?.focus({ preventScroll: true });
    }
    this.selection.hidden = selected.size === 0;
    this.selection.classList.toggle('magic-selection', magic);
    this.append.disabled = this.replace.disabled = !!mix?.busy;
    this.bottom.hidden = !active && this.selection.hidden;
    const selectedText = `${selected.size} selected`;
    if (this.selectedCount.textContent !== selectedText) this.selectedCount.textContent = selectedText;
    const current = [...s.tracks, ...s.favorites, ...s.online, ...(s.archive?.tracks ?? []), ...(s.magicMix?.tracks ?? [])]
      .find((track) => track.id === s.previewId);
    const previewTitle = s.previewLoading ? 'Loading preview…' : (current?.name ?? 'Preview playing');
    if (this.previewTitle.textContent !== previewTitle) this.previewTitle.textContent = previewTitle;
    this.browse.finishRender();
  }

  private emptyText(): string {
    if (this.mode === 'magic') {
      if (this.state.magicMix?.busy) return 'Preparing mix…';
      if (this.state.magicMix?.tracks.length) return 'No matching tracks.';
      return this.state.onlineAvailable ? 'Generate a mix from the online catalog.' : 'The online catalog is unavailable.';
    }
    if (this.mode === 'archive') {
      if (this.state.archiveError) return this.state.archiveError;
      if (this.state.archiveLoading || !this.state.archive) return this.browse.filtered ? 'Searching…' : 'Loading catalog…';
      if (this.browse.filtered && this.state.archive.matches) return 'No playable matches on this page.';
      return this.browse.filtered ? 'No matching tracks.' : 'This folder is empty.';
    }
    if (this.mode === 'online') {
      if (!this.state.onlineAvailable) return 'Online search is unavailable.';
      if (this.state.onlineLoading) return 'Searching…';
      return 'Nothing found on Chiptune.app either.';
    }
    if (this.mode === 'favorites' && !this.state.favorites.length) return 'Save a track to see it here.';
    if (this.mode === 'tracks' && !this.state.tracks.length) return 'Add a file to get started.';
    return 'No matching tracks.';
  }
}
