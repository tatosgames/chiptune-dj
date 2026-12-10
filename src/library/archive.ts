import { AppError, networkErrorKind } from '../errors';
import { reportError } from '../error-center';
import { chiptunePage, isShortTrack, type CollectionTrack } from './collection';
import { archiveAudioSizeAllowed, archiveBucket, archiveFileName, archivePlayableSource, archiveSourceUrl, archiveTitlePrefix, archiveTrackTitle, archiveWords } from './archive-index.mjs';
import { archiveGameKey, archivePlatform, PLATFORM_SOURCES } from './archive-platforms';
import { isHiddenArchivePath } from './archive-visibility';
import { hiddenOnline } from '../formats/registry';

interface ArchiveManifest {
  schemaVersion: number;
  snapshot: string;
  counts: { tracks: number; uniqueSongIds: number };
  chunkSize: number;
  chunks?: { entries: number; folders: number };
  search?: { formats: string[]; buckets: number[]; ranked?: boolean; aliases?: boolean; titleOrder?: boolean };
}

interface Folder {
  path: string;
  start: number;
  count: number;
}

export interface ArchiveDirectory {
  type: 'directory';
  id: number;
  name: string;
  count: number;
}

interface ArchiveFile {
  type: 'file';
  id: string;
  path: string;
  name?: string;
  ext?: string;
  size?: number | null;
  duration_ms?: number;
  numbered?: boolean;
  sourceUrl: string | null | 1;
}

export interface ArchivePage {
  path: string;
  page: number;
  pages: number;
  total: number;
  directories: ArchiveDirectory[];
  tracks: CollectionTrack[];
  formats?: string[];
  matches?: number;
  aliases?: Record<string, CollectionTrack[]>;
}

export interface ArchiveFilters {
  query: string;
  format: string;
}

const PAGE_SIZE = 48;
const MAGIC_MIX_SAMPLE_CHUNKS = 16;
type ArchiveEntry = ArchiveDirectory | ArchiveFile;

function archiveFileAllowed(file: ArchiveFile): boolean {
  return archiveAudioSizeAllowed(file.size) && !isShortTrack(file.duration_ms) &&
    !hiddenOnline(file.ext ?? archiveFileName(file.path).ext);
}

/** Formats offered by the search filter, without the ones hidden online. */
function visibleFormats(formats: string[] | undefined): string[] | undefined {
  return formats?.filter((format) => !hiddenOnline(format));
}

interface ArchiveMatches {
  positions: number[];
  alternatives: Map<number, number[]>;
}

export class LibraryArchive {
  private readonly base = `${import.meta.env.BASE_URL}catalog/chiptune-app/`;
  private manifest?: ArchiveManifest;
  private readonly cache = new Map<string, unknown>();
  private lastSearch?: { key: string; matches: ArchiveMatches };
  private titleRanks?: Uint32Array;
  private titlePrefixes?: string;
  private aliasGroups?: Map<number, number>;
  private readonly mergedFolders = new Map<number, { name: string; sources: ArchiveDirectory[] }>();
  private readonly mergedIds = new Map<string, number>();

  async sampleMagicMix(signal: AbortSignal, hiddenCollections: ReadonlySet<string> = new Set()): Promise<CollectionTrack[]> {
    const manifest = await this.loadManifest(signal);
    signal.throwIfAborted();
    const { snapshot, chunkSize } = manifest;
    const chunks = await this.magicMixChunkCount(manifest, signal);
    const groups = Math.min(chunks, MAGIC_MIX_SAMPLE_CHUNKS);
    const prefixes = manifest.search?.titleOrder ? await this.readTitlePrefixes(snapshot, signal) : '';
    const sampled = new Map<string, CollectionTrack>();
    const initial = Array.from({ length: groups }, (_, group) => {
      const from = Math.floor(group * chunks / groups);
      const to = Math.floor((group + 1) * chunks / groups);
      return from + Math.floor(Math.random() * (to - from));
    });
    const attempted = new Set(initial);
    const failed: number[] = [];
    const replacements: { from: number; to: number }[] = [];
    let firstError: unknown;
    const readChunk = (id: number) => this.read<ArchiveEntry[]>(`${snapshot}/entries-${id}.json`, signal);

    // Sample one chunk per evenly spaced part of the archive. Adjacent chunks often contain the same games.
    for (let start = 0; start < groups; start += 4) {
      signal.throwIfAborted();
      const batch = await Promise.all(initial.slice(start, start + 4).map(async (id) => {
        try {
          return { id, entries: await readChunk(id) };
        } catch (error) {
          signal.throwIfAborted();
          firstError ??= error;
          failed.push(id);
          if (networkErrorKind(error) === 'transient') {
            try { return { id, entries: await readChunk(id) }; } catch { signal.throwIfAborted(); }
          }
          let substitute = (id + 1) % chunks;
          while (substitute !== id && attempted.has(substitute)) substitute = (substitute + 1) % chunks;
          if (substitute === id) return;
          attempted.add(substitute);
          try {
            const entries = await readChunk(substitute);
            replacements.push({ from: id, to: substitute });
            return { id: substitute, entries };
          } catch { signal.throwIfAborted(); }
        }
      }));
      signal.throwIfAborted();
      for (const chunk of batch) {
        if (!chunk) continue;
        const { id, entries } = chunk;
        for (const [offset, entry] of entries.entries()) {
          if (entry.type !== 'file' || sampled.has(entry.id) || !archiveFileAllowed(entry) ||
            isHiddenArchivePath(entry.path, hiddenCollections)) continue;
          const track = toTrack(entry, true, bitIsSet(prefixes, id * chunkSize + offset));
          if (track.playable) sampled.set(entry.id, track);
        }
      }
    }
    if (!sampled.size && firstError) throw firstError;
    if (firstError) reportError(firstError, 'library.magicMix.sample', {
      failed, replacements, candidates: sampled.size, alternative: 'available-chunks',
    }, 'recovered');
    return [...sampled.values()];
  }

  private async magicMixChunkCount(manifest: ArchiveManifest, signal: AbortSignal): Promise<number> {
    const { snapshot, chunkSize, chunks, search } = manifest;
    if (chunks && Number.isSafeInteger(chunks.entries) && chunks.entries > 0) return chunks.entries;
    // Legacy snapshots shipped bitsets spanning all entries, including directories. Only use their length.
    const minimum = Math.ceil(manifest.counts.tracks / chunkSize);
    if (search?.titleOrder) {
      const prefixes = await this.readTitlePrefixes(snapshot, signal);
      return Math.max(minimum, Math.ceil(prefixes.length * 8 / chunkSize));
    }
    const legacyBucket = archiveBucket('p:yes');
    if (search?.buckets.includes(legacyBucket)) {
      const legacy = await this.read<Record<string, string | number[]>>(`${snapshot}/search-${legacyBucket}.json`, signal);
      if (typeof legacy['p:yes'] === 'string') {
        return Math.max(minimum, Math.ceil(atob(legacy['p:yes']).length * 8 / chunkSize));
      }
    }
    return minimum;
  }

  async browse(id: number, page: number, online: boolean, signal: AbortSignal): Promise<ArchivePage> {
    const manifest = await this.loadManifest(signal);
    if (id < 0) return this.browseMerged(id, page, online, manifest, signal);
    const folder = await this.readFolder(id, manifest, signal);
    const pages = Math.max(1, Math.ceil(folder.count / PAGE_SIZE));
    const current = Math.max(0, Math.min(page, pages - 1));
    const entries = await this.readFolderEntries(folder, manifest, signal, current);
    if (id === 0 && entries.some((entry) => entry.type === 'directory' &&
      (PLATFORM_SOURCES.has(entry.name) || archivePlatform(entry.name, false) !== entry.name))) {
      return this.browseRoot(folder, online, manifest, signal);
    }
    return this.browsePage(folder.path, entries, current, pages, online, manifest);
  }

  private async readFolder(id: number, manifest: ArchiveManifest, signal: AbortSignal): Promise<Folder> {
    const { snapshot, chunkSize } = manifest;
    const folders = await this.read<Folder[]>(`${snapshot}/folders-${Math.floor(id / chunkSize)}.json`, signal);
    const folder = folders[id % chunkSize];
    if (!folder) throw new AppError('CORRUPT_FILE', 'The catalog folder could not be found');
    return folder;
  }

  private async readFolderEntries(folder: Folder, manifest: ArchiveManifest, signal: AbortSignal,
    page?: number): Promise<ArchiveEntry[]> {
    const { snapshot, chunkSize } = manifest;
    const start = folder.start + (page ?? 0) * PAGE_SIZE;
    const end = page === undefined ? folder.start + folder.count : Math.min(start + PAGE_SIZE, folder.start + folder.count);
    if (end === start) return [];
    const chunks: Promise<ArchiveEntry[]>[] = [];
    for (let chunk = Math.floor(start / chunkSize); chunk * chunkSize < end; chunk++) {
      chunks.push(this.read(`${snapshot}/entries-${chunk}.json`, signal));
    }
    const offset = start % chunkSize;
    const entries = (await Promise.all(chunks)).flat().slice(offset, offset + end - start);
    if (entries.length !== end - start) throw new AppError('CORRUPT_FILE', 'This catalog page is incomplete');
    if (!manifest.search?.titleOrder || !entries.some((entry) => entry.type === 'file')) return entries;
    const prefixes = await this.readTitlePrefixes(snapshot, signal);
    return entries.map((entry, i) => entry.type === 'file' && bitIsSet(prefixes, start + i)
      ? { ...entry, numbered: true } : entry);
  }

  private browsePage(path: string, entries: ArchiveEntry[], page: number, pages: number,
    online: boolean, manifest: ArchiveManifest): ArchivePage {
    const directories: ArchiveDirectory[] = [];
    const tracks: CollectionTrack[] = [];
    for (const entry of entries) {
      if (entry.type === 'directory') directories.push(entry);
      else if (archiveFileAllowed(entry)) tracks.push(toTrack(entry, online));
    }
    return {
      path, page, pages, total: manifest.counts.tracks, directories, tracks,
      formats: visibleFormats(manifest.search?.formats),
    };
  }

  private async browseRoot(folder: Folder, online: boolean, manifest: ArchiveManifest, signal: AbortSignal): Promise<ArchivePage> {
    const entries = await this.readFolderEntries(folder, manifest, signal);
    const directories = entries.filter((entry): entry is ArchiveDirectory => entry.type === 'directory');
    const sources = directories.filter(({ name }) => PLATFORM_SOURCES.has(name));
    const sourceEntries = (await Promise.all(sources.map(async ({ id }) =>
      this.readFolderEntries(await this.readFolder(id, manifest, signal), manifest, signal)))).flat();
    const platforms = new Map<string, ArchiveDirectory[]>();
    const addPlatform = (directory: ArchiveDirectory, nested: boolean) => {
      const name = archivePlatform(directory.name, nested);
      const sources = platforms.get(name) ?? [];
      sources.push(directory);
      platforms.set(name, sources);
    };
    for (const directory of directories) {
      if (!PLATFORM_SOURCES.has(directory.name)) addPlatform(directory, false);
    }
    for (const entry of sourceEntries) {
      if (entry.type === 'directory') addPlatform(entry, true);
    }
    const merged = [...platforms].map(([name, sources]) => this.mergeDirectory(name, sources))
      .sort((a, b) => a.name.localeCompare(b.name, 'en'));
    const tracks = [...entries, ...sourceEntries].filter((entry) => entry.type === 'file');
    return this.browsePage('', [...merged, ...tracks], 0, 1, online, manifest);
  }

  private mergeDirectory(name: string, sources: ArchiveDirectory[]): ArchiveDirectory {
    if (sources.length === 1) return { ...sources[0], name };
    const key = sources.map(({ id }) => id).join('/');
    let id = this.mergedIds.get(key);
    if (id === undefined) {
      id = -this.mergedIds.size - 1;
      this.mergedIds.set(key, id);
      this.mergedFolders.set(id, { name, sources });
    }
    return { type: 'directory', id, name, count: sources.reduce((sum, source) => sum + source.count, 0) };
  }

  private async browseMerged(id: number, page: number, online: boolean, manifest: ArchiveManifest,
    signal: AbortSignal): Promise<ArchivePage> {
    const merged = this.mergedFolders.get(id);
    if (!merged) throw new AppError('CORRUPT_FILE', 'The catalog folder could not be found');
    const listings = await Promise.all(merged.sources.map(async (source) =>
      this.readFolderEntries(await this.readFolder(source.id, manifest, signal), manifest, signal)));
    const directories = new Map<string, ArchiveDirectory[]>();
    const tracks = new Map<string, { first: ArchiveFile; alternatives: ArchiveFile[] }>();
    for (const entry of listings.flat()) {
      if (entry.type === 'directory') {
        const key = archiveGameKey(entry.name);
        const sources = directories.get(key) ?? [];
        sources.push(entry);
        directories.set(key, sources);
      } else if (archiveFileAllowed(entry)) {
        const group = tracks.get(entry.id);
        if (!group) tracks.set(entry.id, { first: entry, alternatives: [] });
        else if (!toTrack(group.first, online).playable && toTrack(entry, online).playable) {
          group.alternatives.push(group.first);
          group.first = entry;
        } else group.alternatives.push(entry);
      }
    }
    const folders = [...directories].map(([, sources]) => this.mergeDirectory(sources[0].name, sources))
      .sort((a, b) => a.name.localeCompare(b.name, 'en'));
    const entries = [...folders, ...[...tracks.values()].map(({ first }) => first)];
    const pages = Math.max(1, Math.ceil(entries.length / PAGE_SIZE));
    const current = Math.max(0, Math.min(page, pages - 1));
    const result = this.browsePage(merged.name, entries.slice(current * PAGE_SIZE, (current + 1) * PAGE_SIZE),
      current, pages, online, manifest);
    result.aliases = Object.fromEntries(result.tracks.flatMap(({ id }) => {
      const alternatives = tracks.get(id.slice('chiptune:'.length))?.alternatives;
      return alternatives?.length ? [[id, alternatives.map((entry) => toTrack(entry, online))]] : [];
    }));
    return result;
  }

  async search(filters: ArchiveFilters, page: number, online: boolean, signal: AbortSignal): Promise<ArchivePage> {
    const { snapshot, chunkSize, counts, search } = await this.loadManifest(signal);
    if (!search) throw new AppError('NETWORK_FAILED', 'Search is unavailable for this catalog version');
    const key = JSON.stringify([filters.query, filters.format]);
    const { positions, alternatives } = this.lastSearch?.key === key ? this.lastSearch.matches
      : await this.searchMatches(snapshot, search, filters, signal);
    signal.throwIfAborted();
    this.lastSearch = { key, matches: { positions, alternatives } };
    const pages = Math.max(1, Math.ceil(positions.length / PAGE_SIZE));
    const current = Math.max(0, Math.min(page, pages - 1));
    const selected = positions.slice(current * PAGE_SIZE, (current + 1) * PAGE_SIZE);
    const chunks = new Map<number, ArchiveEntry[]>();
    const chunkIds = [...new Set(selected.flatMap((position) =>
      [position, ...(alternatives.get(position) ?? [])].map((entry) => Math.floor(entry / chunkSize))))];
    let nextChunk = 0;
    const readers = Array.from({ length: Math.min(6, chunkIds.length) }, async () => {
      while (nextChunk < chunkIds.length) {
        signal.throwIfAborted();
        const id = chunkIds[nextChunk++];
        chunks.set(id, await this.read(`${snapshot}/entries-${id}.json`, signal));
      }
    });
    const [prefixes] = await Promise.all([
      search.titleOrder && selected.length ? this.readTitlePrefixes(snapshot, signal) : '',
      ...readers,
    ]).catch((error: unknown) => {
      nextChunk = chunkIds.length;
      throw error;
    });
    const trackAt = (position: number) => {
      const entry = chunks.get(Math.floor(position / chunkSize))?.[position % chunkSize];
      if (entry?.type !== 'file') throw new AppError('CORRUPT_FILE', 'This catalog page is incomplete');
      return archiveFileAllowed(entry) ? toTrack(entry, online, bitIsSet(prefixes, position)) : undefined;
    };
    const tracks: CollectionTrack[] = [];
    const aliases: Record<string, CollectionTrack[]> = {};
    for (const position of selected) {
      const versions = [position, ...(alternatives.get(position) ?? [])].flatMap((entry) => {
        const track = trackAt(entry);
        return track ? [track] : [];
      });
      const [primary, ...extra] = versions;
      if (!primary) continue;
      tracks.push(primary);
      if (extra.length) aliases[primary.id] = extra;
    }
    return {
      path: '', page: current, pages, total: counts.tracks, directories: [], tracks, aliases,
      matches: positions.length, formats: visibleFormats(search.formats),
    };
  }

  private async searchMatches(snapshot: string, search: NonNullable<ArchiveManifest['search']>,
    filters: ArchiveFilters, signal: AbortSignal): Promise<ArchiveMatches> {
    const words = archiveWords(filters.query);
    const lastWord = words.at(-1);
    const prefix = search.ranked && !/\s$/u.test(filters.query) && lastWord &&
      [...lastWord].length >= 3 && !words.slice(0, -1).includes(lastWord)
      ? lastWord : undefined;
    const terms = [...new Set(words)];
    const keys = terms.map((term) => `t:${term}`);
    const emptyQuery = !!filters.query.trim() && !terms.length;
    if (filters.format) keys.push(`f:${filters.format.toLowerCase()}`);
    const bucketIds = [...new Set(keys.map(archiveBucket))];
    const existing = new Set(search.buckets);
    const alternatives = new Map<number, number[]>();
    if (!keys.length || emptyQuery || !bucketIds.every((id) => existing.has(id))) return { positions: [], alternatives };
    const postings = await Promise.all(bucketIds.map(async (id) => [
      id, await this.read<Record<string, number[] | string>>(`${snapshot}/search-${id}.json`, signal),
    ] as const));
    const buckets = new Map(postings);
    const listFor = (key: string) => {
      const values = buckets.get(archiveBucket(key))?.[key];
      return typeof values === 'string' ? readPostings(values) : values ?? [];
    };
    const [shortest, ...others] = keys.map((key) => prefix && key === `t:${prefix}`
        ? mergePositions(listFor(key), listFor(`x:${prefix}`)) : listFor(key))
      .sort((a, b) => a.length - b.length);
    let positions = !others.length ? shortest : shortest.filter((position) =>
      others.every((list) => containsPosition(list, position)));
    if (positions.length < 2) return { positions, alternatives };
    const [order, groupByPosition] = await Promise.all([
      search.titleOrder ? this.readTitleRanks(snapshot, signal) : undefined,
      search.aliases ? this.readAliasGroups(snapshot, signal) : undefined,
    ]);
    signal.throwIfAborted();

    if (order) positions = positions.slice().sort((a, b) => order[a] - order[b]);
    if (search.ranked && terms.length) {
      const titles = terms.map((term) => {
        const exact = listFor(`n:${term}`);
        return term === prefix ? mergePositions(exact, listFor(`y:${term}`)) : exact;
      });
      const ranks: number[][] = Array.from({ length: terms.length + 1 }, () => []);
      for (const position of positions) {
        const rank = titles.reduce((count, title) => count + Number(containsPosition(title, position)), 0);
        ranks[rank].push(position);
      }
      positions = ranks.reverse().flat();
    }
    if (!groupByPosition) return { positions, alternatives };

    const displayed = new Map<number, number>();
    const grouped = positions.filter((position) => {
      const group = groupByPosition.get(position);
      if (group === undefined) return true;
      const first = displayed.get(group);
      if (first === undefined) {
        displayed.set(group, position);
        return true;
      }
      const matches = alternatives.get(first);
      if (matches) matches.push(position);
      else alternatives.set(first, [position]);
      return false;
    });
    return { positions: grouped, alternatives };
  }

  private async readTitleRanks(snapshot: string, signal: AbortSignal): Promise<Uint32Array> {
    if (this.titleRanks) return this.titleRanks;
    const path = `${snapshot}/title-order-v1.json`;
    const encoded = await this.read<string>(path, signal);
    signal.throwIfAborted();
    const byteArray = Uint8Array as Uint8ArrayConstructor & { fromBase64?(input: string): Uint8Array };
    const bytes = byteArray.fromBase64?.(encoded) ?? atob(encoded);
    if (bytes.length % 4) throw new AppError('CORRUPT_FILE', 'Invalid catalog title order');
    const ranks = new Uint32Array(bytes.length / 4);
    if (typeof bytes === 'string') {
      for (let i = 0; i < ranks.length; i++) {
        const offset = i * 4;
        ranks[i] = bytes.charCodeAt(offset) | (bytes.charCodeAt(offset + 1) << 8) |
          (bytes.charCodeAt(offset + 2) << 16) | (bytes.charCodeAt(offset + 3) << 24);
      }
    } else {
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      for (let i = 0; i < ranks.length; i++) ranks[i] = view.getUint32(i * 4, true);
    }
    this.cache.delete(path);
    return this.titleRanks = ranks;
  }

  private async readAliasGroups(snapshot: string, signal: AbortSignal): Promise<Map<number, number>> {
    if (this.aliasGroups) return this.aliasGroups;
    const path = `${snapshot}/aliases-0.json`;
    const pairs = await this.read<number[]>(path, signal);
    signal.throwIfAborted();
    const groups = new Map<number, number>();
    for (let i = 0; i < pairs.length; i += 2) {
      groups.set(pairs[i], pairs[i + 1]);
      groups.set(pairs[i + 1], pairs[i + 1]);
    }
    this.cache.delete(path);
    return this.aliasGroups = groups;
  }

  private async readTitlePrefixes(snapshot: string, signal: AbortSignal): Promise<string> {
    return this.titlePrefixes ??= atob(await this.read<string>(`${snapshot}/title-prefixes-v1.json`, signal));
  }

  private async loadManifest(signal: AbortSignal): Promise<ArchiveManifest> {
    if (this.manifest) return this.manifest;
    const manifest = await this.read<ArchiveManifest>('manifest.json', signal);
    if (![1, 2].includes(manifest.schemaVersion) || !/^[a-z0-9-]+$/i.test(manifest.snapshot) || manifest.chunkSize !== 256) {
      throw new AppError('CORRUPT_FILE', 'The Chiptune.app catalog version is unsupported');
    }
    return this.manifest = manifest;
  }

  private async read<T>(path: string, signal: AbortSignal): Promise<T> {
    if (this.cache.has(path)) return this.cache.get(path) as T;
    const response = await fetch(`${this.base}${path}`, { signal });
    if (!response.ok || !response.headers.get('Content-Type')?.includes('application/json')) {
      throw new AppError('NETWORK_FAILED', path === 'manifest.json'
        ? 'The full Chiptune.app catalog is unavailable.'
        : 'This catalog folder could not be loaded.', { details: { path, status: response.status } });
    }
    const data = await response.json() as T;
    this.cache.set(path, data);
    if (this.cache.size > 12) this.cache.delete(this.cache.keys().next().value!);
    return data;
  }
}

function toTrack(entry: ArchiveFile, online: boolean, numbered = entry.numbered === true): CollectionTrack {
  const file = archiveFileName(entry.path);
  const ext = (entry.ext ?? file.ext).toUpperCase();
  const sourceUrl = entry.sourceUrl === 1 ? archiveSourceUrl(entry.path) : entry.sourceUrl;
  const rawName = entry.name ?? file.name;
  const { name, game } = archiveTrackTitle(rawName, entry.path, numbered);
  const prefix = archiveTitlePrefix(rawName);
  return {
    id: `chiptune:${entry.id}`, name, game, ext, description: entry.path,
    ...(entry.duration_ms !== undefined ? { durationMs: entry.duration_ms } : {}),
    ...(prefix?.kind === 'disc' ? { discNumber: prefix.disc, trackNumber: prefix.number } : {}),
    source: 'online', page: chiptunePage(entry.id),
    playable: online && !!archivePlayableSource(sourceUrl, ext),
  };
}

function containsPosition(positions: number[], target: number): boolean {
  let start = 0;
  let end = positions.length;
  while (start < end) {
    const middle = Math.floor((start + end) / 2);
    if (positions[middle] < target) start = middle + 1;
    else end = middle;
  }
  return positions[start] === target;
}

function bitIsSet(bytes: string, position: number): boolean {
  return !!(bytes.charCodeAt(Math.floor(position / 8)) & (1 << (position % 8)));
}

function readPostings(encoded: string): number[] {
  const bytes = atob(encoded);
  const positions: number[] = [];
  let previous = 0;
  let delta = 0;
  let shift = 0;
  for (let i = 0; i < bytes.length; i++) {
    const byte = bytes.charCodeAt(i);
    delta += (byte & 127) * 2 ** shift;
    if (byte & 128) {
      shift += 7;
      if (shift > 28) throw new AppError('CORRUPT_FILE', 'Invalid catalog search results');
    } else {
      previous += delta;
      positions.push(previous);
      delta = shift = 0;
    }
  }
  if (shift) throw new AppError('CORRUPT_FILE', 'Incomplete catalog search results');
  return positions;
}

function mergePositions(left: number[], right: number[]): number[] {
  if (!left.length) return right;
  if (!right.length) return left;
  const merged: number[] = [];
  let i = 0;
  let j = 0;
  while (i < left.length && j < right.length) {
    const a = left[i];
    const b = right[j];
    merged.push(Math.min(a, b));
    if (a <= b) i++;
    if (b <= a) j++;
  }
  return merged.concat(left.slice(i), right.slice(j));
}
