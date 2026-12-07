import { AppError } from '../errors';
import { chiptunePage, type CollectionTrack } from './collection';
import { ONLINE_AUDIO_EXTENSIONS } from './online-formats';

interface ArchiveManifest {
  schemaVersion: number;
  snapshot: string;
  counts: { tracks: number; uniqueSongIds: number };
  chunkSize: number;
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
  name: string;
  path: string;
  ext: string;
  sourceUrl: string | null;
}

export interface ArchivePage {
  path: string;
  page: number;
  pages: number;
  total: number;
  directories: ArchiveDirectory[];
  tracks: CollectionTrack[];
}

const PAGE_SIZE = 48;

export class LibraryArchive {
  private readonly base = `${import.meta.env.BASE_URL}catalog/chiptune-app/`;
  private manifest?: ArchiveManifest;
  private readonly cache = new Map<string, unknown>();

  async browse(id: number, page: number, online: boolean, signal: AbortSignal): Promise<ArchivePage> {
    const manifest = this.manifest ?? await this.read<ArchiveManifest>('manifest.json', signal);
    if (manifest.schemaVersion !== 1 || !/^[a-z0-9-]+$/i.test(manifest.snapshot) || manifest.chunkSize !== 256) {
      throw new AppError('CORRUPT_FILE', 'The Chiptune.app catalog version is unsupported');
    }
    this.manifest = manifest;
    const { snapshot, chunkSize } = manifest;
    const folders = await this.read<Folder[]>(`${snapshot}/folders-${Math.floor(id / chunkSize)}.json`, signal);
    const folder = folders[id % chunkSize];
    if (!folder) throw new AppError('CORRUPT_FILE', 'The catalog folder could not be found');

    const pages = Math.max(1, Math.ceil(folder.count / PAGE_SIZE));
    const current = Math.max(0, Math.min(page, pages - 1));
    const start = folder.start + current * PAGE_SIZE;
    const end = Math.min(start + PAGE_SIZE, folder.start + folder.count);
    const chunks: Promise<(ArchiveDirectory | ArchiveFile)[]>[] = [];
    for (let chunk = Math.floor(start / chunkSize); chunk * chunkSize < end && end > start; chunk++) {
      chunks.push(this.read(`${snapshot}/entries-${chunk}.json`, signal));
    }
    const offset = start % chunkSize;
    const entries = (await Promise.all(chunks)).flat().slice(offset, offset + end - start);
    if (entries.length !== end - start) throw new AppError('CORRUPT_FILE', 'This catalog page is incomplete');
    const directories: ArchiveDirectory[] = [];
    const tracks: CollectionTrack[] = [];
    for (const entry of entries) {
      if (entry.type === 'directory') directories.push(entry);
      else {
        const ext = entry.ext.toUpperCase();
        tracks.push({
          id: `chiptune:${entry.id}`, name: entry.name, ext, description: entry.path,
          source: 'online', page: chiptunePage(entry.id),
          playable: online && !!entry.sourceUrl && ONLINE_AUDIO_EXTENSIONS.has(ext),
        });
      }
    }
    return { path: folder.path, page: current, pages, total: manifest.counts.tracks, directories, tracks };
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
