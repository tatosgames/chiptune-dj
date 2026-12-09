import type { ArchiveDirectory, ArchiveFilters, ArchivePage } from '../library/archive';
import { ARCHIVE_HIDDEN_KEY } from '../library/archive-visibility';
import { icon, type IconName } from './icons';
import { button, el } from './library-dom';

interface ArchivePosition {
  page: number;
  scroll: number;
}

interface ArchiveLocation extends ArchivePosition {
  id: number;
  name: string;
}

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

interface LibraryBrowseHandlers {
  onBrowse(folder: number, page: number, filters?: ArchiveFilters): void;
  onOnlineSearch(): void;
  onRootFocus(): void;
  onRefresh(): void;
}

interface LibraryBrowseState {
  active: boolean;
  archive?: ArchivePage;
  loading?: boolean;
  error?: string;
}

export class LibraryBrowse {
  readonly nav = el('div', 'library-archive-nav');
  private readonly up = button('Parent folder', 'library-text-action', 'patternBack');
  private readonly path = el('div', 'library-archive-path');
  private readonly previous = button('Previous page', 'library-text-action', 'patternBack');
  private readonly page = el('span', 'library-archive-page');
  private readonly next = button('Next page', 'library-text-action', 'patternForward');
  readonly retry = button('Retry', 'library-text-action');
  readonly folders = el('div', 'library-archive-folders');
  readonly visibility = el('div', 'library-archive-visibility');
  private readonly visibilityMessage = el('span');
  private readonly undo = button('Undo', 'library-text-action');
  readonly onlineSearch = button('Search Chiptune.app', 'library-text-action library-online-search');
  query = '';
  private state: LibraryBrowseState = { active: false };
  private readonly trail: ArchiveLocation[] = [{ id: 0, name: 'Chiptune.app', page: 0, scroll: 0 }];
  private searchPosition: ArchivePosition = { page: 0, scroll: 0 };
  private searchTimer?: ReturnType<typeof setTimeout>;
  private appliedFilters: ArchiveFilters = { query: '', format: '' };
  private scrollTarget?: number;
  private knownFormats: string[] = [];
  private pathKey = '';
  private folderKey = '';
  private readonly hiddenCollections = hiddenArchiveCollections();
  private readonly expandedGroups = new Set<string>();
  private lastVisibilityChange?: { name: string; hidden: boolean };

  constructor(private readonly scroll: HTMLElement, private readonly handlers: LibraryBrowseHandlers) {
    this.up.onclick = () => {
      this.openAncestor(this.trail.length - 2);
    };
    this.previous.onclick = () => this.load(this.position.page - 1);
    this.next.onclick = () => this.load(this.position.page + 1);
    this.retry.onclick = () => this.load(this.position.page, this.position.scroll);
    this.nav.setAttribute('role', 'navigation');
    this.nav.setAttribute('aria-label', 'Catalog folders and pages');
    this.path.setAttribute('aria-live', 'polite');
    this.nav.append(this.up, this.path, this.previous, this.page, this.next);
    this.onlineSearch.onclick = () => this.handlers.onOnlineSearch();
    this.visibilityMessage.setAttribute('role', 'status');
    this.visibility.append(this.visibilityMessage, this.undo);
    this.undo.onclick = () => {
      const change = this.lastVisibilityChange;
      if (!change) return;
      this.setVisibility(change.name, !change.hidden, false);
      this.folders.querySelector<HTMLButtonElement>(`[data-collection-visibility="${CSS.escape(change.name)}"]`)
        ?.focus({ preventScroll: true });
    };
  }

  get applied(): ArchiveFilters {
    return this.appliedFilters;
  }

  get filtered(): boolean {
    return !!(this.appliedFilters.query || this.appliedFilters.format);
  }

  get formats(): readonly string[] {
    return this.knownFormats;
  }

  refresh(state: LibraryBrowseState): void {
    this.state = state;
    this.render();
  }

  setStatus(status: string): void {
    this.nav.setAttribute('aria-label', status ? `Catalog folders and pages, ${status}` : 'Catalog folders and pages');
  }

  rememberScroll(): void {
    if (this.state.active && this.state.archive && !this.state.loading) this.position.scroll = this.scroll.scrollTop;
  }

  restoreScroll(): void {
    this.scrollTarget = this.position.scroll;
  }

  finishRender(): void {
    const { active, archive, loading, error } = this.state;
    if (active && archive && !loading && !error && this.scrollTarget !== undefined) {
      this.position.page = archive.page;
      this.scroll.scrollTop = this.scrollTarget;
      this.scrollTarget = undefined;
    }
  }

  ensureLoaded(): void {
    const { active, archive, loading, error } = this.state;
    if (active && !archive && !loading && !error) this.load(this.position.page, this.position.scroll);
  }

  scheduleSearch(immediate = false, beforeApply?: () => void): void {
    this.cancelSearch();
    const search = () => {
      beforeApply?.();
      if (this.state.active) this.applyFilters();
    };
    if (immediate) search();
    else this.searchTimer = setTimeout(search, 300);
  }

  cancelSearch(): void {
    clearTimeout(this.searchTimer);
    this.searchTimer = undefined;
  }

  applyFilters(format = this.appliedFilters.format): void {
    this.cancelSearch();
    this.rememberScroll();
    const filters = { format, query: this.query.trim() };
    if (filters.query === this.appliedFilters.query && filters.format === this.appliedFilters.format && !this.state.error) {
      this.handlers.onRefresh();
      return;
    }
    this.appliedFilters = filters;
    this.searchPosition = { page: 0, scroll: 0 };
    this.load(this.position.page, this.position.scroll);
  }

  private get position(): ArchivePosition {
    return this.filtered ? this.searchPosition : this.trail.at(-1)!;
  }

  private openAncestor(index: number): void {
    if (index < 0 || index >= this.trail.length - 1 || this.filtered) return;
    this.trail.length = index + 1;
    this.load(this.position.page, this.position.scroll);
    if (this.up.disabled) this.handlers.onRootFocus();
    else this.up.focus({ preventScroll: true });
  }

  private load(page: number, scroll = 0): void {
    this.position.page = page;
    this.position.scroll = scroll;
    this.scrollTarget = scroll;
    this.handlers.onBrowse(this.trail.at(-1)!.id, page, this.filtered ? this.appliedFilters : undefined);
  }

  private render(): void {
    const { active, archive, loading, error } = this.state;
    this.nav.hidden = this.folders.hidden = !active;
    this.retry.hidden = !active || !error;
    const root = active && !this.filtered && this.trail.length === 1;
    this.visibility.hidden = !root || !this.lastVisibilityChange || !!loading;
    if (!active) return;
    if (archive?.formats) this.knownFormats = archive.formats;
    this.up.disabled = this.filtered || this.trail.length === 1;
    this.up.hidden = this.up.disabled;
    this.previous.disabled = !!loading || !archive || archive.page === 0;
    this.next.disabled = !!loading || !archive || archive.page + 1 >= archive.pages;
    this.previous.hidden = this.next.hidden = this.page.hidden = !archive || archive.pages < 2;
    const pageLabel = archive ? `${archive.page + 1} / ${archive.pages}` : '';
    if (this.page.textContent !== pageLabel) this.page.textContent = pageLabel;
    const pathKey = this.filtered ? 'results' : this.trail.map(({ id }) => id).join('/');
    if (this.pathKey !== pathKey) {
      this.pathKey = pathKey;
      this.path.replaceChildren(...(this.filtered ? [el('strong', '', 'Search results')]
        : this.trail.map(({ name }, index) => {
          if (index === this.trail.length - 1) {
            const current = el('strong', '', name);
            current.setAttribute('aria-current', 'page');
            return current;
          }
          const crumb = button(name, 'library-archive-crumb');
          crumb.onclick = () => this.openAncestor(index);
          return crumb;
        })));
      this.path.scrollLeft = this.path.scrollWidth;
    }
    const folders = this.filtered ? [] : archive?.directories ?? [];
    const key = JSON.stringify([root, folders, root ? [...this.hiddenCollections] : []]);
    if (key !== this.folderKey) {
      this.folderKey = key;
      this.folders.replaceChildren(...(root ? this.rootGroups(folders)
        : folders.map((folder) => this.folderButton(folder))));
    }
    this.folders.hidden = !folders.length || !!loading;
  }

  private folderButton(folder: ArchiveDirectory): HTMLButtonElement {
    const action = button(folder.name, 'library-text-action');
    action.append(el('span', '', folder.count.toLocaleString('en')));
    action.onclick = () => {
      this.rememberScroll();
      this.trail.push({ id: folder.id, name: folder.name, page: 0, scroll: 0 });
      this.load(0);
      this.up.focus();
    };
    return action;
  }

  private rootGroups(folders: ArchiveDirectory[]): HTMLDetailsElement[] {
    const groups = new Map(ARCHIVE_GROUPS.map(([name]) => [name, [] as ArchiveDirectory[]]));
    const hidden: ArchiveDirectory[] = [];
    for (const folder of folders) {
      const group = this.hiddenCollections.has(folder.name) ? hidden
        : groups.get(ARCHIVE_COLLECTION_GROUP.get(folder.name) ?? 'Mixed Archives')!;
      group.push(folder);
    }
    return [
      ...ARCHIVE_GROUPS.flatMap(([name, , appearance]) => {
        const group = groups.get(name)!;
        return group.length ? [this.folderGroup(name, group, appearance)] : [];
      }),
      ...(hidden.length ? [this.folderGroup('Hidden', hidden)] : []),
    ];
  }

  private folderGroup(name: string, folders: ArchiveDirectory[], appearance?: ArchiveGroupAppearance): HTMLDetailsElement {
    const hidden = appearance === undefined;
    const details = el('details', 'library-archive-group');
    details.open = this.expandedGroups.has(name);
    details.ontoggle = () => {
      if (!details.isConnected) return;
      if (details.open) this.expandedGroups.add(name);
      else this.expandedGroups.delete(name);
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
        this.setVisibility(folder.name, !hidden);
        this.undo.focus({ preventScroll: true });
      };
      row.append(this.folderButton(folder), visibility);
      return row;
    }));
    details.append(summary, rows);
    return details;
  }

  private setVisibility(name: string, hidden: boolean, undoable = true): void {
    if (hidden) this.hiddenCollections.add(name);
    else this.hiddenCollections.delete(name);
    try {
      localStorage.setItem(ARCHIVE_HIDDEN_KEY, JSON.stringify([...this.hiddenCollections]));
    } catch {
      // The preference still applies for this session.
    }
    this.lastVisibilityChange = undoable ? { name, hidden } : undefined;
    this.visibilityMessage.textContent = undoable ? `${name} ${hidden ? 'hidden' : 'restored'}.` : '';
    this.render();
  }
}
