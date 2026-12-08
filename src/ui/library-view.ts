import { filterCollection, type CollectionTrack } from '../library/collection';
import type { ArchiveDirectory, ArchiveFilters, ArchivePage } from '../library/archive';
import type { MagicMixAction, MagicMixViewState } from '../library/magic-mix';
import { camelotLabel, keyColor, keyCompatibility, keyName } from '../dj/key';
import { icon, type IconName } from './icons';
import './library.css';

type Mode = 'tracks' | 'favorites' | 'online' | 'archive' | 'magic';
type MagicMixControl = Exclude<MagicMixAction, 'replace'>;
interface MagicMixRow {
  position: number;
  playing: boolean;
  played: boolean;
  ready: boolean;
  offline: boolean;
  replace: boolean;
}

interface ArchivePosition {
  page: number;
  scroll: number;
}

interface ArchiveLocation extends ArchivePosition {
  id: number;
  name: string;
}

export interface LibraryViewHandlers {
  onClose(): void;
  onLike(track: CollectionTrack): void;
  onSelect(track: CollectionTrack): void;
  onPreview(track: CollectionTrack): void;
  onStopPreview(): void;
  onQueue(mode: 'append' | 'replace'): void;
  onOnlineSearch(query: string): void;
  onArchiveBrowse(folder: number, page: number, filters?: ArchiveFilters): void;
  onOnlineImport(track: CollectionTrack): void;
  onAddFiles(files: File[]): void;
  onExport(): void;
  onImport(file: File): void;
  onMagicMix?(action: MagicMixAction, id?: string): void;
}

export interface LibraryViewState {
  tracks: readonly CollectionTrack[];
  favorites: readonly CollectionTrack[];
  online: readonly CollectionTrack[];
  favoriteIds: readonly string[];
  selectedIds: readonly string[];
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
interface ArchiveGroupAppearance {
  icon: IconName;
  color: string;
}

const ARCHIVE_GROUPS = [
  ['Nintendo', ['Famicompo', 'Famitracker Forum Archive (NSF)', 'Nintendo 3DS', 'Nintendo 64', 'Nintendo DS',
    'Nintendo Game Boy', 'Nintendo Game Boy Advance', 'Nintendo GameCube', 'Nintendo NES', 'Nintendo SNES',
    'Nintendo Switch', 'Nintendo Virtual Boy', 'Nintendo Wii', 'Nintendo Wii U'], { icon: 'folderNintendo', color: '#ff808d' }],
  ['Sega', ['Sega 32X', 'Sega CD', 'Sega Dreamcast', 'Sega Game Gear', 'Sega Genesis', 'Sega Master System',
    'Sega Pico', 'Sega Saturn', 'Sega SG-1000'],
    { icon: 'folderSega', color: '#79b5ff' }],
  ['Home Computers', ['Amstrad CPC', 'Apple II', 'Apple IIgs', 'Apple Macintosh', 'Atari 8-bit', 'Atari ST',
    'Commodore 64-128', 'Commodore Amiga', 'Fujitsu FM Towns', 'High Voltage SID Collection', 'MSX',
    'NEC PC-88', 'NEC PC-98', 'PC DOS', 'PC DOS & Windows', 'Project AY', 'Sharp X1', 'Sharp X68000',
    'Sinclair ZX Spectrum', 'Tomy Tutor'],
    { icon: 'folderComputer', color: '#74ddb0' }],
  ['MIDI', ['Classical MIDI', 'Contemporary', 'Demo MIDI', 'Game MIDI', 'Jazz MIDI', 'MIDI', 'MIDI Datasets',
    'OnlyMIDIs', 'Piano E-Competition MIDI', 'Roland SMF MIDI Disks', 'Sound Canvas MIDI Collection',
    'Theme MIDI', 'Tune 1000 SMF MIDI Disks', 'VGMusic Medleys', 'VGMusic Piano Arrangements'],
    { icon: 'folderMidi', color: '#d2a7ff' }],
  ['Trackers & Demoscene', ['Battle of the Bits', 'Farbrausch V2', 'Modland', 'The Module Collection',
    'Ultimate Mod Collection', 'keygenmusic.org', 'modarchive.org'], { icon: 'folderTracker', color: '#ffd076' }],
  ['Mixed Archives', [], { icon: 'folderMixed', color: '#68d7e8' }],
] satisfies [string, string[], ArchiveGroupAppearance][];
const ARCHIVE_COLLECTION_GROUP = new Map(ARCHIVE_GROUPS.flatMap(([group, names]) =>
  names.map((name): [string, string] => [name, group])));
const ARCHIVE_HIDDEN_KEY = 'chiptune-dj.browse.hidden-collections';
const DEFAULT_HIDDEN_ARCHIVE_COLLECTIONS = [
  'Classical MIDI', 'Demo MIDI', 'Jazz MIDI', 'MIDI', 'MIDI Datasets', 'Sound Canvas MIDI Collection',
];

function hiddenArchiveCollections(): Set<string> {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(ARCHIVE_HIDDEN_KEY) ?? 'null');
    if (Array.isArray(saved)) {
      const names = new Set(saved.filter((name): name is string => typeof name === 'string'));
      if (names.delete('Nintendo')) names.add('Nintendo NES');
      if (names.delete('Sharp X68000 MDX')) names.add('Sharp X68000');
      if (names.delete('vgmusic.com MIDI')) {
        names.add('VGMusic Medleys');
        names.add('VGMusic Piano Arrangements');
      }
      return names;
    }
  } catch {
    // Browse also works with storage disabled.
  }
  return new Set(DEFAULT_HIDDEN_ARCHIVE_COLLECTIONS);
}

const PLATFORM_NAMES: Record<string, string> = {
  NES: 'Nintendo NES', SNS: 'Super Nintendo', N64: 'Nintendo 64', GBY: 'Game Boy',
  GEN: 'Mega Drive', SEG: 'Sega', PSX: 'PlayStation', ARC: 'Arcade',
  DOS: 'DOS', WIN: 'Windows', MID: 'MIDI', TRK: 'Tracker', UNK: 'Unknown',
};
const bpmNumber = new Intl.NumberFormat('en', { maximumFractionDigits: 1 });

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', value = ''): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (value) element.textContent = value;
  return element;
}

function button(label: string, className = '', glyph?: IconName | 'heart'): HTMLButtonElement {
  const element = el('button', className);
  element.type = 'button';
  if (glyph) {
    const shape = glyph === 'heart' ? el('span', 'library-heart', '♡') : icon(glyph);
    shape.setAttribute('aria-hidden', 'true');
    element.append(shape);
    element.setAttribute('aria-label', label);
  } else {
    element.textContent = label;
  }
  return element;
}

function setPressed(element: HTMLButtonElement, value: boolean) {
  element.setAttribute('aria-pressed', String(value));
}

function tempoLabel(track: CollectionTrack): string {
  if (!track.bpm) return '';
  const min = bpmNumber.format(track.bpm.min);
  const max = bpmNumber.format(track.bpm.max);
  return `${track.estimated ? '≈ ' : ''}${min === max ? min : `${min}-${max}`} BPM`;
}

function httpsLink(value?: string): URL | undefined {
  if (!value) return;
  try {
    const url = new URL(value);
    if (url.protocol === 'https:') return url;
  } catch {
    return;
  }
}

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
  private readonly message = el('p', 'library-message');
  private readonly results = el('ul', 'library-results');
  private readonly archiveNav = el('div', 'library-archive-nav');
  private readonly archiveUp = button('Parent folder', 'library-text-action', 'patternBack');
  private readonly archivePath = el('div', 'library-archive-path');
  private readonly archivePrevious = button('Previous page', 'library-text-action', 'patternBack');
  private readonly archivePage = el('span', 'library-archive-page');
  private readonly archiveNext = button('Next page', 'library-text-action', 'patternForward');
  private readonly archiveRetry = button('Retry', 'library-text-action');
  private readonly archiveFolders = el('div', 'library-archive-folders');
  private readonly archiveVisibility = el('div', 'library-archive-visibility');
  private readonly archiveVisibilityMessage = el('span');
  private readonly archiveUndo = button('Undo', 'library-text-action');
  private readonly magicToolbar = el('div', 'library-magic-toolbar');
  private readonly magicButtons = new Map<MagicMixControl, HTMLButtonElement>();
  private readonly empty = el('p', 'library-empty');
  private readonly onlineFallback = el('a', 'library-source-page library-online-fallback', 'Open Chiptune.app');
  /** Shown under an empty Browse search: runs the same words on the live Chiptune.app. */
  private readonly onlineSearch = button('Search Chiptune.app', 'library-text-action library-online-search');
  /** Back from Chiptune.app results to Browse. */
  private readonly onlineBack = button('‹ Back to Browse', 'library-text-action library-online-back');
  private readonly scroll = el('div', 'library-scroll');
  private readonly bottom = el('footer', 'library-bottom');
  private readonly preview = el('div', 'library-preview');
  private readonly previewTitle = el('strong');
  private readonly selection = el('div', 'library-selection');
  private readonly selectedCount = el('span');
  private readonly favoritesActions = el('div', 'library-actions');
  private readonly favoritesMenu = el('div', 'library-favorites-menu');
  private readonly favoritesMenuButton = button('Favorites actions', 'library-heading-icon', 'more');
  private readonly localActions = el('div', 'library-actions');
  private readonly localFilters = { tracks: new Set<string>(), favorites: new Set<string>() };
  private mode: Mode = 'tracks';
  private opener?: HTMLElement;
  private state = EMPTY;
  private localQuery = '';
  private onlineQuery = '';
  private searchedOnline = false;
  private matching = false;
  private rowKey = '';
  private chipKey = '';
  private archiveTrail: ArchiveLocation[] = [{ id: 0, name: 'Chiptune.app', page: 0, scroll: 0 }];
  private archiveSearchPosition: ArchivePosition = { page: 0, scroll: 0 };
  private archiveQuery = '';
  private archiveSearchTimer?: ReturnType<typeof setTimeout>;
  private archiveApplied: ArchiveFilters = { query: '', format: '' };
  private archiveScrollTarget?: number;
  private archiveFormats: string[] = [];
  private archivePathKey = '';
  private archiveFolderKey = '';
  private readonly archiveHidden = hiddenArchiveCollections();
  private readonly archiveExpanded = new Set<string>();
  private lastVisibilityChange?: { name: string; hidden: boolean };

  constructor(private readonly handlers: LibraryViewHandlers) {
    this.dialog.setAttribute('aria-labelledby', 'library-title');
    this.dialog.addEventListener('cancel', (event) => {
      event.preventDefault();
      if (this.favoritesMenu.hidden) this.close();
      else this.setFavoritesMenu(false, true);
    });
    this.dialog.addEventListener('click', (event) => {
      if (event.target instanceof Node && !this.favoritesActions.contains(event.target)) this.setFavoritesMenu(false);
    });

    const frame = el('div', 'library-frame');
    const header = el('header', 'library-header');
    const heading = el('div', 'library-heading');
    const title = el('h1', '', 'Library');
    title.id = 'library-title';
    const back = button('Back to player', 'library-back', 'patternBack');
    back.onclick = () => this.close();
    heading.append(back, title);

    const tabs = el('nav', 'library-tabs');
    tabs.setAttribute('aria-label', 'Library sections');
    for (const [mode, label] of Object.entries(MODES) as [Exclude<Mode, 'online'>, string][]) {
      const tab = button(label, 'library-tab', mode === 'magic' ? 'transitionAuto' : undefined);
      if (mode === 'magic') tab.append(el('span', '', label));
      tab.onclick = () => this.setMode(mode);
      this.modeButtons.set(mode, tab);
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
    headingActions.append(this.localActions, this.favoritesActions);
    heading.append(headingActions);
    this.magicToolbar.setAttribute('role', 'group');
    this.magicToolbar.setAttribute('aria-label', 'Magic Mix controls');
    this.magicToolbar.append(
      this.magicButton('generate', 'New Mix', 'transitionAuto'),
      this.magicButton('play', 'Play Mix', 'play'),
      this.magicButton('remove', 'Remove Mix', 'remove'),
      this.magicButton('preload', 'Preload 8', 'importFile'),
      this.magicButton('download', 'Download for offline', 'download'),
      this.magicButton('cancel', 'Cancel download', 'remove'),
    );
    header.append(heading, tabs, this.form, this.filters, this.magicToolbar);

    this.archiveUp.onclick = () => {
      this.openArchiveAncestor(this.archiveTrail.length - 2);
    };
    this.archivePrevious.onclick = () => this.loadArchive(this.archivePosition.page - 1);
    this.archiveNext.onclick = () => this.loadArchive(this.archivePosition.page + 1);
    this.archiveRetry.onclick = () => this.loadArchive(this.archivePosition.page, this.archivePosition.scroll);
    this.archiveNav.setAttribute('role', 'navigation');
    this.archiveNav.setAttribute('aria-label', 'Catalog folders and pages');
    this.archivePath.setAttribute('aria-live', 'polite');
    this.archiveNav.append(this.archiveUp, this.archivePath, this.archivePrevious, this.archivePage, this.archiveNext);

    this.message.setAttribute('role', 'status');
    this.onlineFallback.href = 'https://chiptune.app/';
    this.onlineFallback.target = '_blank';
    this.onlineFallback.rel = 'noopener noreferrer';
    this.onlineSearch.onclick = () => this.searchOnline();
    this.onlineBack.onclick = () => this.setMode('archive');
    this.archiveVisibilityMessage.setAttribute('role', 'status');
    this.archiveVisibility.append(this.archiveVisibilityMessage, this.archiveUndo);
    this.archiveUndo.onclick = () => {
      const change = this.lastVisibilityChange;
      if (!change) return;
      this.setArchiveVisibility(change.name, !change.hidden, false);
      this.archiveFolders.querySelector<HTMLButtonElement>(`[data-collection-visibility="${CSS.escape(change.name)}"]`)
        ?.focus({ preventScroll: true });
    };
    this.scroll.append(this.onlineBack, this.archiveNav, this.details, this.message, this.archiveVisibility, this.archiveFolders, this.results,
      this.empty, this.archiveRetry, this.onlineSearch, this.onlineFallback);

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
    const append = button('Add to queue', 'library-append', 'queueAdd');
    append.title = append.getAttribute('aria-label')!;
    append.onclick = () => this.handlers.onQueue('append');
    const replace = button('Replace upcoming tracks', 'library-replace', 'queueReplace');
    replace.title = replace.getAttribute('aria-label')!;
    replace.onclick = () => this.handlers.onQueue('replace');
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
    if (this.mode === 'archive') this.archiveScrollTarget = this.archivePosition.scroll;
    this.refreshResults();
    this.ensureArchive();
    if (this.mode === 'archive' && this.archiveQuery.trim() !== this.archiveApplied.query) this.scheduleArchiveSearch();
  }

  close(): void {
    if (!this.dialog.open) return;
    this.rememberArchiveScroll();
    clearTimeout(this.archiveSearchTimer);
    this.setFavoritesMenu(false);
    this.dialog.close();
    this.opener?.focus();
    this.opener = undefined;
    this.handlers.onClose();
  }

  showFavorites(): void {
    this.setMode('favorites');
  }

  render(state: LibraryViewState): void {
    this.state = state;
    if (this.dialog.open) this.refreshResults();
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

  private magicButton(action: MagicMixControl, label: string, glyph: IconName): HTMLButtonElement {
    const control = button(label, `library-magic-action library-magic-${action}`, glyph);
    control.append(el('span', '', label));
    control.onclick = () => this.handlers.onMagicMix?.(action);
    this.magicButtons.set(action, control);
    return control;
  }

  private refreshMagic(mix: MagicMixViewState | undefined): void {
    const current = mix?.tracks.length ?? 0;
    const remaining = current - (mix?.active ? mix.consumed + Number(!!mix.playingId) : 0);
    const busy = !!mix?.busy;
    for (const [action, control] of this.magicButtons) {
      control.hidden = action === 'cancel' ? !mix?.downloading
        : action === 'remove' ? !mix?.active : !current && action !== 'generate';
      if (action === 'generate') control.disabled = busy || !this.state.onlineAvailable;
      if (action === 'play') control.disabled = busy || !!mix?.active;
      if (action === 'preload') control.disabled = busy || !!mix?.downloading || !remaining || !this.state.onlineAvailable;
      if (action === 'download') control.disabled = busy || !!mix?.downloading || !this.state.onlineAvailable ||
        (mix?.offline.length ?? 0) >= current;
    }
  }

  private changeSearch(immediate = false): void {
    if (this.mode === 'magic') return;
    const value = this.search.value;
    this.clearSearch.hidden = !value;
    if (this.mode === 'tracks' || this.mode === 'favorites') {
      this.localQuery = value;
      this.scroll.scrollTop = 0;
      this.refreshResults();
      return;
    }
    if (this.mode === 'online') this.onlineQuery = value;
    this.archiveQuery = value;
    if (this.mode === 'archive' && value.trim() !== this.archiveApplied.query) this.onlineSearch.hidden = true;
    this.scheduleArchiveSearch(immediate || !value.trim());
  }

  private scheduleArchiveSearch(immediate = false): void {
    clearTimeout(this.archiveSearchTimer);
    const search = () => {
      if (this.mode === 'online') this.setMode('archive');
      if (this.mode === 'archive') this.applyArchiveFilters();
    };
    if (immediate) search();
    else this.archiveSearchTimer = setTimeout(search, 300);
  }

  private setMode(mode: Mode): void {
    if (mode === this.mode && mode === 'archive') return;
    this.rememberArchiveScroll();
    clearTimeout(this.archiveSearchTimer);
    this.setFavoritesMenu(false);
    this.mode = mode;
    this.platforms.scrollLeft = 0;
    for (const [key, tab] of this.modeButtons) {
      if (key === (mode === 'online' ? 'archive' : mode)) tab.setAttribute('aria-current', 'page');
      else tab.removeAttribute('aria-current');
    }
    this.localActions.hidden = mode !== 'tracks';
    this.favoritesActions.hidden = mode !== 'favorites';
    this.form.hidden = mode === 'magic';
    this.filters.hidden = mode === 'online' || mode === 'magic';
    this.magicToolbar.hidden = mode !== 'magic';
    this.results.setAttribute('aria-label', mode === 'magic' ? 'Magic Mix tracks' : 'Track list');
    if (mode === 'magic') this.details.setAttribute('aria-live', 'polite');
    else this.details.removeAttribute('aria-live');
    this.search.value = mode === 'archive' ? this.archiveQuery : mode === 'online' ? this.onlineQuery : this.localQuery;
    this.search.placeholder = mode === 'archive' ? 'Search tracks or folders'
      : mode === 'online' ? 'Search Chiptune.app' : mode === 'favorites' ? 'Search favorites' : 'Search tracks';
    this.search.setAttribute('aria-label', this.search.placeholder);
    this.clearSearch.hidden = !this.search.value;
    if (mode === 'archive') this.archiveScrollTarget = this.archivePosition.scroll;
    else this.scroll.scrollTop = 0;
    this.refreshResults();
    this.ensureArchive();
    if (mode === 'archive' && this.archiveQuery.trim() !== this.archiveApplied.query) this.scheduleArchiveSearch();
  }

  /** Runs the current Browse words on the live Chiptune.app (for songs added after the published snapshot). */
  private searchOnline(): void {
    const query = this.archiveApplied.query.trim();
    if (!this.state.onlineAvailable || query.length < 2) return;
    this.onlineQuery = query;
    this.searchedOnline = true;
    this.setMode('online');
    this.handlers.onOnlineSearch(query);
    this.onlineBack.focus({ preventScroll: true });
  }

  private ensureArchive(): void {
    if (this.mode === 'archive' && !this.state.archive && !this.state.archiveLoading && !this.state.archiveError) {
      this.loadArchive(this.archivePosition.page, this.archivePosition.scroll);
    }
  }

  private get archiveIsFiltered(): boolean {
    return !!(this.archiveApplied.query || this.archiveApplied.format);
  }

  private get archivePosition(): ArchivePosition {
    return this.archiveIsFiltered ? this.archiveSearchPosition : this.archiveTrail.at(-1)!;
  }

  private rememberArchiveScroll(): void {
    if (this.mode === 'archive' && this.state.archive && !this.state.archiveLoading) {
      this.archivePosition.scroll = this.scroll.scrollTop;
    }
  }

  private applyArchiveFilters(format = this.archiveApplied.format): void {
    clearTimeout(this.archiveSearchTimer);
    this.rememberArchiveScroll();
    const filters = { format, query: this.archiveQuery.trim() };
    if (filters.query === this.archiveApplied.query && filters.format === this.archiveApplied.format && !this.state.archiveError) {
      this.refreshResults();
      return;
    }
    this.archiveApplied = filters;
    this.archiveSearchPosition = { page: 0, scroll: 0 };
    this.loadArchive(this.archivePosition.page, this.archivePosition.scroll);
  }

  private openArchiveAncestor(index: number): void {
    if (index < 0 || index >= this.archiveTrail.length - 1 || this.archiveIsFiltered) return;
    this.archiveTrail.length = index + 1;
    this.loadArchive(this.archivePosition.page, this.archivePosition.scroll);
    (this.archiveUp.disabled ? this.modeButtons.get('archive') : this.archiveUp)?.focus({ preventScroll: true });
  }

  private loadArchive(page: number, scroll = 0): void {
    this.archivePosition.page = page;
    this.archivePosition.scroll = scroll;
    this.archiveScrollTarget = scroll;
    this.handlers.onArchiveBrowse(this.archiveTrail.at(-1)!.id, page, this.archiveIsFiltered ? this.archiveApplied : undefined);
  }

  private refreshArchive(): void {
    const active = this.mode === 'archive';
    const { archive, archiveLoading, archiveError } = this.state;
    this.archiveNav.hidden = this.archiveFolders.hidden = !active;
    this.archiveRetry.hidden = !active || !archiveError;
    const root = active && !this.archiveIsFiltered && this.archiveTrail.length === 1;
    this.archiveVisibility.hidden = !root || !this.lastVisibilityChange || !!archiveLoading;
    if (!active) return;
    if (archive?.formats) this.archiveFormats = archive.formats;
    this.archiveUp.disabled = this.archiveIsFiltered || this.archiveTrail.length === 1;
    this.archiveUp.hidden = this.archiveUp.disabled;
    this.archivePrevious.disabled = !!archiveLoading || !archive || archive.page === 0;
    this.archiveNext.disabled = !!archiveLoading || !archive || archive.page + 1 >= archive.pages;
    this.archivePrevious.hidden = this.archiveNext.hidden = this.archivePage.hidden = !archive || archive.pages < 2;
    const pageLabel = archive ? `${archive.page + 1} / ${archive.pages}` : '';
    if (this.archivePage.textContent !== pageLabel) this.archivePage.textContent = pageLabel;
    const pathKey = this.archiveIsFiltered ? 'results' : this.archiveTrail.map(({ id }) => id).join('/');
    if (this.archivePathKey !== pathKey) {
      this.archivePathKey = pathKey;
      this.archivePath.replaceChildren(...(this.archiveIsFiltered ? [el('strong', '', 'Search results')]
        : this.archiveTrail.map(({ name }, index) => {
          if (index === this.archiveTrail.length - 1) {
            const current = el('strong', '', name);
            current.setAttribute('aria-current', 'page');
            return current;
          }
          const crumb = button(name, 'library-archive-crumb');
          crumb.onclick = () => this.openArchiveAncestor(index);
          return crumb;
        })));
      this.archivePath.scrollLeft = this.archivePath.scrollWidth;
    }
    const folders = this.archiveIsFiltered ? [] : archive?.directories ?? [];
    const key = JSON.stringify([root, folders, root ? [...this.archiveHidden] : []]);
    if (key !== this.archiveFolderKey) {
      this.archiveFolderKey = key;
      this.archiveFolders.replaceChildren(...(root ? this.archiveRootGroups(folders)
        : folders.map((folder) => this.archiveFolderButton(folder))));
    }
    this.archiveFolders.hidden = !folders.length || !!archiveLoading;
  }

  private archiveFolderButton(folder: ArchiveDirectory): HTMLButtonElement {
    const action = button(folder.name, 'library-text-action');
    action.append(el('span', '', folder.count.toLocaleString('en')));
    action.onclick = () => {
      this.rememberArchiveScroll();
      this.archiveTrail.push({ id: folder.id, name: folder.name, page: 0, scroll: 0 });
      this.loadArchive(0);
      this.archiveUp.focus();
    };
    return action;
  }

  private archiveRootGroups(folders: ArchiveDirectory[]): HTMLDetailsElement[] {
    const groups = new Map(ARCHIVE_GROUPS.map(([name]) => [name, [] as ArchiveDirectory[]]));
    const hidden: ArchiveDirectory[] = [];
    for (const folder of folders) {
      const group = this.archiveHidden.has(folder.name) ? hidden
        : groups.get(ARCHIVE_COLLECTION_GROUP.get(folder.name) ?? 'Mixed Archives')!;
      group.push(folder);
    }
    return [
      ...ARCHIVE_GROUPS.flatMap(([name, , appearance]) => {
        const group = groups.get(name)!;
        return group.length ? [this.archiveGroup(name, group, appearance)] : [];
      }),
      ...(hidden.length ? [this.archiveGroup('Hidden', hidden)] : []),
    ];
  }

  private archiveGroup(name: string, folders: ArchiveDirectory[], appearance?: ArchiveGroupAppearance): HTMLDetailsElement {
    const hidden = appearance === undefined;
    const details = el('details', 'library-archive-group');
    details.open = this.archiveExpanded.has(name);
    details.ontoggle = () => {
      if (!details.isConnected) return;
      if (details.open) this.archiveExpanded.add(name);
      else this.archiveExpanded.delete(name);
    };
    const summary = el('summary');
    const groupIcon = icon(appearance?.icon ?? 'eyeOff');
    groupIcon.classList.add('library-archive-group-icon');
    if (appearance) groupIcon.style.color = appearance.color;
    const disclosure = icon('patternForward');
    disclosure.classList.add('library-archive-disclosure');
    summary.append(groupIcon, el('strong', '', hidden ? `View hidden (${folders.length})` : name), disclosure);
    const rows = el('div', 'library-archive-group-rows');
    rows.append(...folders.map((folder) => {
      const row = el('div', 'library-archive-collection');
      const label = `${hidden ? 'Show' : 'Hide'} ${folder.name}`;
      const visibility = button(label, 'library-text-action library-archive-eye', hidden ? 'eyeOff' : 'eye');
      visibility.title = label;
      visibility.dataset.collectionVisibility = folder.name;
      visibility.onclick = () => {
        this.setArchiveVisibility(folder.name, !hidden);
        this.archiveUndo.focus({ preventScroll: true });
      };
      row.append(this.archiveFolderButton(folder), visibility);
      return row;
    }));
    details.append(summary, rows);
    return details;
  }

  private setArchiveVisibility(name: string, hidden: boolean, undoable = true): void {
    if (hidden) this.archiveHidden.add(name);
    else this.archiveHidden.delete(name);
    try {
      localStorage.setItem(ARCHIVE_HIDDEN_KEY, JSON.stringify([...this.archiveHidden]));
    } catch {
      // The preference still applies for this session.
    }
    this.lastVisibilityChange = undoable ? { name, hidden } : undefined;
    this.archiveVisibilityMessage.textContent = undoable ? `${name} ${hidden ? 'hidden' : 'restored'}.` : '';
    this.refreshArchive();
  }

  private refreshFilterChips(tracks: readonly CollectionTrack[], local: Set<string> | undefined): void {
    const archive = this.mode === 'archive';
    this.match.hidden = !local;
    if (!archive && !local) return;
    const options = new Map<string, { label: string; description: string }>();
    options.set('', { label: 'All', description: archive ? 'All formats' : 'All tracks' });
    if (archive) {
      for (const format of this.archiveFormats) {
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
          if (archive) this.applyArchiveFilters(this.archiveApplied.format === id ? '' : id);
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
      setPressed(chip, archive ? id === this.archiveApplied.format : id ? !!local?.has(id) : !local?.size);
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
    const local = this.mode === 'tracks' || this.mode === 'favorites' ? this.localFilters[this.mode] : undefined;
    this.refreshArchive();
    if (magic) this.refreshMagic(mix);
    this.refreshFilterChips(source, local);
    if (s.referenceBpm === null) this.matching = false;
    this.match.disabled = s.referenceBpm === null;
    setPressed(this.match, this.matching);
    const refKey = s.referenceKey ?? null;
    const matchLabel = s.referenceBpm === null ? ''
      : `${bpmNumber.format(s.referenceBpm)} BPM${refKey !== null ? ` · ${camelotLabel(refKey)}` : ''}`;
    this.matchReference.hidden = !local || !this.matching;
    if (this.matchReference.textContent !== matchLabel) this.matchReference.textContent = matchLabel;
    this.match.style.setProperty('--key-color', refKey !== null && this.matching ? keyColor(refKey) : 'transparent');
    this.match.title = this.matching ? `Matching songs · ${matchLabel}` : 'Matching songs';
    this.match.setAttribute('aria-label', this.matching
      ? `Songs close to ${matchLabel}, harmonic keys first` : 'Show songs that match the current track’s BPM and key');

    const tracks = !local ? source : filterCollection([...source], {
      query: this.localQuery,
      platforms: [...local ?? []].filter((filter) => filter.startsWith('platform:')).map((filter) => filter.slice('platform:'.length)),
      formatsWithoutPlatform: [...local ?? []].filter((filter) => filter.startsWith('format:')).map((filter) => filter.slice('format:'.length)),
      bpm: this.matching ? s.referenceBpm : null,
      key: this.matching ? refKey : null,
    });
    const count = tracks.length;
    const onlineTotal = online ? ` on Chiptune.app${s.onlineTotal > source.length ? ` · ${s.onlineTotal} found` : ''}` : '';
    const countText = magic
      ? [
          `${count} ${count === 1 ? 'track' : 'tracks'}`,
          mix?.active ? `${mix.consumed} played` : '',
          mix?.ready.length ? `${mix.ready.length} ready` : '',
          mix?.savingOffline || mix?.offline.length ? `${mix?.offline.length ?? 0}/${count} offline` : '',
        ].filter(Boolean).join(' · ')
      : archive
      ? s.archive ? `${(s.archive.matches ?? s.archive.total).toLocaleString('en')} ${s.archive.matches === undefined
        ? 'tracks' : s.archive.matches === 1 ? 'matching track' : 'matching tracks'}` : ''
      : `${count} ${count === 1 ? 'track' : 'tracks'}${onlineTotal}`;
    const searching = (online && s.onlineLoading) || (archive && !!s.archiveLoading && this.archiveIsFiltered);
    const status = searching && countText ? `${countText} · Searching…` : countText;
    this.details.hidden = archive || (magic && !count);
    if (this.details.textContent !== status) this.details.textContent = status;
    if (archive) this.archiveNav.setAttribute('aria-label', status ? `Catalog folders and pages, ${status}` : 'Catalog folders and pages');
    const message = magic ? (mix?.message ?? '') : (archive && count > 0 ? s.archiveError : undefined) ?? s.message ?? '';
    if (this.message.textContent !== message) this.message.textContent = message;
    this.message.hidden = !message;
    this.results.hidden = count === 0;
    this.scroll.setAttribute('aria-busy', String((online && s.onlineLoading) || (archive && !!s.archiveLoading) || !!mix?.busy));
    this.empty.hidden = count > 0 || (archive && !this.archiveIsFiltered && !!s.archive?.directories.length);
    this.onlineFallback.hidden = !online || s.onlineAvailable || count > 0;
    this.onlineBack.hidden = !online;
    const query = this.archiveApplied.query.trim();
    this.onlineSearch.hidden = !archive || count > 0 || !!s.archiveLoading || !s.onlineAvailable ||
      query.length < 2 || this.archiveQuery.trim() !== query;
    const onlineLabel = `Search Chiptune.app for “${query}”`;
    if (!this.onlineSearch.hidden && this.onlineSearch.textContent !== onlineLabel) this.onlineSearch.textContent = onlineLabel;
    if (count === 0) this.empty.textContent = this.emptyText();

    const favorites = new Set(s.favoriteIds);
    const selected = new Set(s.selectedIds);
    const importing = new Set(s.importingIds ?? []);
    const available = new Map(s.tracks.map((track) => [track.id, track]));
    const ready = new Set(mix?.ready);
    const offline = new Set(mix?.offline);
    const rows = tracks.map((track, index) => ({
      track,
      aliases: archive ? s.archive?.aliases?.[track.id] : undefined,
      liked: favorites.has(track.id),
      selected: !magic && selected.has(track.id),
      playing: s.previewId === track.id,
      available: available.has(track.id),
      importing: importing.has(track.id),
      magic: mix ? {
        position: index + 1,
        playing: track.id === mix.playingId,
        played: index < mix.consumed,
        ready: ready.has(track.id),
        offline: offline.has(track.id),
        replace: index >= mix.consumed && track.id !== mix.playingId && track.id !== mix.lockedId &&
          !mix.busy && !mix.downloading && s.onlineAvailable,
      } : undefined,
    }));
    const rowsKey = JSON.stringify([this.mode, rows]);
    if (rowsKey !== this.rowKey) {
      const focused = document.activeElement;
      const focusKey = focused instanceof HTMLElement ? focused.dataset.libraryFocus : undefined;
      const previousIndex = focusKey
        ? Array.from(this.results.children).indexOf(focused?.closest('.library-track') ?? this.results) : -1;
      this.rowKey = rowsKey;
      this.results.replaceChildren(...rows.map((row) =>
        this.trackRow(row.track, row.liked, row.selected, row.playing, row.available, row.aliases, row.importing, row.magic),
      ));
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
    this.selection.hidden = magic || selected.size === 0;
    this.bottom.hidden = !active && this.selection.hidden;
    const selectedText = `${selected.size} selected`;
    if (this.selectedCount.textContent !== selectedText) this.selectedCount.textContent = selectedText;
    const current = [...s.tracks, ...s.favorites, ...s.online, ...(s.archive?.tracks ?? []), ...(s.magicMix?.tracks ?? [])]
      .find((track) => track.id === s.previewId);
    const previewTitle = s.previewLoading ? 'Loading preview…' : (current?.name ?? 'Preview playing');
    if (this.previewTitle.textContent !== previewTitle) this.previewTitle.textContent = previewTitle;
    if (archive && s.archive && !s.archiveLoading && !s.archiveError && this.archiveScrollTarget !== undefined) {
      this.archivePosition.page = s.archive.page;
      this.scroll.scrollTop = this.archiveScrollTarget;
      this.archiveScrollTarget = undefined;
    }
  }

  private emptyText(): string {
    if (this.mode === 'magic') {
      if (this.state.magicMix?.busy) return 'Preparing mix…';
      return this.state.onlineAvailable ? 'Generate a mix from the online catalog.' : 'The online catalog is unavailable.';
    }
    if (this.mode === 'archive') {
      if (this.state.archiveError) return this.state.archiveError;
      if (this.state.archiveLoading || !this.state.archive) return this.archiveIsFiltered ? 'Searching…' : 'Loading catalog…';
      return this.archiveIsFiltered ? 'No matching tracks.' : 'This folder is empty.';
    }
    if (this.mode === 'online') {
      if (!this.state.onlineAvailable) return 'Online search is unavailable.';
      if (this.state.onlineLoading) return 'Searching…';
      if (!this.searchedOnline && this.state.online.length === 0) return 'Search for a track or game.';
      return 'Nothing found on Chiptune.app either.';
    }
    if (this.mode === 'favorites' && !this.state.favorites.length) return 'Save a track to see it here.';
    if (this.mode === 'tracks' && !this.state.tracks.length) return 'Add a file to get started.';
    return 'No matching tracks.';
  }

  /** Camelot code on the key's wheel colour; outlined when it mixes harmonically with the playing track. */
  private keyChip(key: number): HTMLElement {
    const chip = el('span', 'library-track-key', camelotLabel(key));
    chip.style.setProperty('--key-color', keyColor(key));
    const ref = this.state.referenceKey;
    const harmonic = ref !== null && ref !== undefined && keyCompatibility(ref, key) >= 0.9;
    chip.classList.toggle('is-harmonic', harmonic);
    chip.title = `${keyName(key)}${harmonic ? ', mixes harmonically with the playing track' : ''}`;
    return chip;
  }

  private trackRow(track: CollectionTrack, liked: boolean, selected: boolean, previewing: boolean, available: boolean,
    aliases?: CollectionTrack[], importing = false, magic?: MagicMixRow): HTMLLIElement {
    const item = el('li', 'library-track');
    item.classList.toggle('is-selected', selected);
    item.classList.toggle('is-previewing', previewing);
    item.classList.toggle('is-magic-playing', !!magic?.playing);
    if (magic?.playing) item.setAttribute('aria-current', 'true');
    const swipeIndicator = el('span', 'library-swipe-icon');
    swipeIndicator.setAttribute('aria-hidden', 'true');
    const face = el('div', 'library-track-face');
    const content = el('div', 'library-track-content');
    const title = el('strong', 'library-track-title', track.name);
    const metadata = el('div', 'library-track-meta');
    metadata.append(el('span', 'library-track-platform', track.platform ?? track.ext));
    if (track.game && track.game !== track.name && !track.name.startsWith(`${track.game} — `)) {
      metadata.append(el('span', 'library-track-game', track.game));
    }
    if (track.ext && track.platform) metadata.append(el('span', 'library-track-format', track.ext));
    const tempo = tempoLabel(track);
    if (tempo) metadata.append(el('span', 'library-track-bpm', tempo));
    if (track.key !== undefined) metadata.append(this.keyChip(track.key));
    if (magic) {
      const status = [
        magic.playing ? 'Playing' : magic.played ? 'Played' : '',
        magic.offline ? 'Offline' : magic.ready ? 'Ready' : '',
      ].filter(Boolean).join(' · ');
      if (status) metadata.append(el('span', 'library-magic-track-status', status));
    }
    const publicPage = httpsLink(track.page);
    if (publicPage) {
      const link = el('a', 'library-track-source', 'source');
      link.href = publicPage.href;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.setAttribute('aria-label', `Source page of ${track.name}`);
      metadata.append(link);
    }
    if (magic) {
      const heading = el('div', 'library-magic-track-heading');
      const position = el('span', 'library-magic-track-position', String(magic.position).padStart(2, '0'));
      position.setAttribute('aria-hidden', 'true');
      heading.append(position, title);
      content.append(heading);
    } else content.append(title);
    content.append(metadata);
    const canPlay = !track.unavailable && track.playable && (available || !!publicPage);
    if (!canPlay) {
      const reason = track.description ?? (!available && track.source !== 'online'
        ? 'File unavailable' : !track.playable ? 'Playback unsupported' : 'Import unavailable');
      content.append(el('small', 'library-track-note', reason));
    }

    const actions = el('div', 'library-track-actions');
    const play = button(previewing ? `Stop preview of ${track.name}` : `Preview ${track.name}`, 'library-track-action', previewing ? 'pause' : 'play');
    play.dataset.libraryFocus = `preview:${track.id}`;
    play.disabled = !canPlay;
    play.onclick = () => previewing ? this.handlers.onStopPreview() : this.handlers.onPreview(track);
    const heart = button(liked ? `Remove ${track.name} from favorites` : `Add ${track.name} to favorites`, 'library-track-action library-like', 'heart');
    heart.dataset.libraryFocus = `like:${track.id}`;
    setPressed(heart, liked);
    const glyph = heart.querySelector('.library-heart');
    if (glyph && liked) glyph.textContent = '♥';
    heart.onclick = () => this.handlers.onLike(track);
    actions.append(play, heart);
    let swipeSelect: (() => void) | undefined;
    if (magic) {
      const replace = button(`Replace ${track.name}`, 'library-track-action', 'queueReplace');
      replace.disabled = !magic.replace;
      replace.title = 'Replace track';
      replace.dataset.libraryFocus = `replace:${track.id}`;
      replace.onclick = () => this.handlers.onMagicMix?.('replace', track.id);
      actions.append(replace);
    } else {
      // An online track not yet on this device: + saves it here and adds it to the queue in one go.
      const fetchAndQueue = canPlay && !available && track.source === 'online';
      const select = fetchAndQueue
        ? button(`Download and add ${track.name} to the queue`, 'library-track-action library-select library-fetch', 'add')
        : button(selected ? `Deselect ${track.name}` : `Select ${track.name}`, 'library-track-action library-select', selected ? 'check' : 'add');
      select.dataset.libraryFocus = `select:${track.id}`;
      if (fetchAndQueue) {
        select.disabled = importing;
        select.classList.toggle('is-busy', importing);
        select.setAttribute('aria-busy', String(importing));
        select.onclick = () => this.handlers.onOnlineImport(track);
      } else {
        select.disabled = !canPlay || !available;
        setPressed(select, selected);
        select.onclick = () => this.handlers.onSelect(track);
      }
      if (!select.disabled) swipeSelect = () => select.click();
      actions.append(select);
    }
    face.append(content, actions);

    item.append(swipeIndicator, face);
    if (aliases?.length) {
      const alternatives = el('details', 'library-track-aliases');
      alternatives.append(el('summary', '', aliases.length === 1
        ? '1 alternate path' : `${aliases.length.toLocaleString('en')} alternate paths`));
      const paths = el('ul');
      for (const alias of aliases) paths.append(el('li', '', alias.description ?? alias.name));
      alternatives.append(paths);
      item.append(alternatives);
    }
    this.bindSwipe(item, face, swipeIndicator, () => heart.click(), swipeSelect);
    return item;
  }

  private bindSwipe(item: HTMLLIElement, face: HTMLElement, indicator: HTMLElement,
    like: () => void, select?: () => void): void {
    let start: { id: number; x: number; y: number; horizontal: boolean } | undefined;
    const reset = () => {
      start = undefined;
      item.removeAttribute('data-swipe');
      face.style.removeProperty('--library-offset');
    };
    item.onpointerdown = (event) => {
      if (event.pointerType !== 'touch' || !event.isPrimary
        || (event.target instanceof Element && event.target.closest('button, a'))) return;
      start = { id: event.pointerId, x: event.clientX, y: event.clientY, horizontal: false };
    };
    item.onpointermove = (event) => {
      if (!start || event.pointerId !== start.id) return;
      const dx = event.clientX - start.x;
      const dy = event.clientY - start.y;
      if (!start.horizontal) {
        if (Math.abs(dy) > 10 && Math.abs(dy) >= Math.abs(dx)) return reset();
        if (Math.abs(dx) < 14 || Math.abs(dx) <= Math.abs(dy) * 1.4) return;
        start.horizontal = true;
        item.setPointerCapture(event.pointerId);
      }
      if (dx > 0 && !select) {
        item.removeAttribute('data-swipe');
        face.style.removeProperty('--library-offset');
        return;
      }
      const direction = dx < 0 ? 'like' : 'select';
      if (item.dataset.swipe !== direction) indicator.textContent = dx < 0 ? '♥' : '+';
      item.dataset.swipe = direction;
      face.style.setProperty('--library-offset', `${Math.max(-80, Math.min(80, dx * 0.8))}px`);
    };
    item.onpointerup = (event) => {
      if (!start || event.pointerId !== start.id) return;
      const dx = event.clientX - start.x;
      const action = start.horizontal && Math.abs(dx) >= 64 ? (dx < 0 ? like : select) : undefined;
      reset();
      action?.();
    };
    item.onpointercancel = reset;
  }
}
