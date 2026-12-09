import { AppError } from '../errors';
import { reportError } from '../error-center';
import type { Track } from '../dj/player';
import { detectFormat, isCompanionExtension, playableExtension } from '../formats/registry';
import { readTags, type TrackTags } from '../formats/tags';
import { archiveAudioSizeAllowed } from './archive-index.mjs';
import { chiptunePage, EMPTY_COLLECTION_STATE, type CollectionState, type CollectionTrack } from './collection';
import { readMidiTempo } from './midi-tempo';
import { companionReferences, localPsfCompanions, psfLibraryNames, resolveCompanions } from './psf-companions';

interface StoredFile {
  id: string;
  name: string;
  size: number;
  addedAt: number;
  fileRevision?: string;
  data: ArrayBuffer;
  track?: CollectionTrack;
  /** Files fetched with an online import (PSF libraries, PDX bank), keyed by the path the decoder asks for. */
  companions?: Record<string, ArrayBuffer>;
}

export interface MagicAudio {
  data: ArrayBuffer;
  companions?: Record<string, ArrayBuffer>;
}

const DB_NAME = 'chiptune-dj';
const STORE = 'files';
const STATE_STORE = 'collection';
const MAGIC_DB_NAME = 'chiptune-dj-magic-mix';
const MAGIC_AUDIO_STORE = 'audio';

export interface LibraryTrack extends CollectionTrack {
  getData: Track['getData'];
  getCompanions?: Track['getCompanions'];
  fileRevision?: string;
}

/** Whether a file with this extension can be played (src/formats/registry.ts). */
export function supportedFormat(ext: string): boolean {
  return playableExtension(ext);
}

function openDb(name: string, version: number, upgrade: (db: IDBDatabase) => void): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(name, version);
    req.onupgradeneeded = () => upgrade(req.result);
    req.onsuccess = () => {
      req.result.onversionchange = () => req.result.close();
      resolve(req.result);
    };
    req.onerror = () => reject(req.error);
  });
}

function tx<T>(
  db: IDBDatabase, mode: IDBTransactionMode, run: (s: IDBObjectStore) => IDBRequest<T>, store = STORE,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(store, mode);
    const req = run(transaction.objectStore(store));
    transaction.oncomplete = () => resolve(req.result);
    transaction.onabort = () => reject(transaction.error);
    req.onerror = () => reject(req.error);
  });
}

function catalogFileUrl(base: string, file: string): string {
  const parts = file.split('/');
  if (parts.some((part) => !part || part === '..' || part === '.' || /[\\:\u0000]/.test(part))) {
    throw new AppError('CORRUPT_FILE', 'The catalog contains an invalid file path', { details: { file } });
  }
  // Keep valid path punctuation (for example commas and ampersands) literal across static hosts.
  return `${base}${parts.map((part) => encodeURI(part).replace(/[?#]/g, encodeURIComponent)).join('/')}`;
}

/** Tags written in a local console file (src/formats/tags.ts); VGZ stays compressed here, so it shows its file name. */
function fileTags(file: StoredFile): TrackTags | undefined {
  const bytes = new Uint8Array(file.data);
  return detectFormat(bytes, extOf(file.name))?.family === 'console' ? readTags(bytes) : undefined;
}

function extOf(name: string): string {
  const m = /\.([^.]+)$/.exec(name);
  return m ? m[1].toUpperCase() : '';
}

export function titleFromFile(name: string): string {
  return name.replace(/\.[^.]+$/, '').replace(/^(mod|xm|s3m|it)\./i, '');
}

/** Tracks from the bundled set (public/set) plus files the user added, kept in IndexedDB. */
export class Library {
  private db: Promise<IDBDatabase> | null = null;
  private magicDb: Promise<IDBDatabase> | null = null;
  private cache = new Map<string, Promise<ArrayBuffer>>();

  private database(): Promise<IDBDatabase> {
    this.db ??= openDb(DB_NAME, 2, (db) => {
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: 'id' });
      if (!db.objectStoreNames.contains(STATE_STORE)) db.createObjectStore(STATE_STORE);
    });
    return this.db;
  }

  private magicDatabase(): Promise<IDBDatabase> {
    // Keep older open clients on the existing collection schema.
    this.magicDb ??= openDb(MAGIC_DB_NAME, 1, (db) => { db.createObjectStore(MAGIC_AUDIO_STORE); });
    return this.magicDb;
  }

  async setTracks(): Promise<LibraryTrack[]> {
    const base = `${import.meta.env.BASE_URL}set/`;
    try {
      const res = await fetch(`${base}index.json`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = (await res.json()) as { tracks: { file: string; title: string }[] };
      return json.tracks.map((t) => ({
        id: `set:${t.file}`,
        name: t.title,
        source: 'set' as const,
        ext: extOf(t.file),
        playable: supportedFormat(extOf(t.file)),
        getData: async (priority) =>
          this.fetchAudio(`set:${t.file}`, catalogFileUrl(base, t.file), 'The bundled track could not be loaded', priority),
      }));
    } catch (err) {
      reportError(new AppError('NETWORK_FAILED', 'The bundled track list could not be loaded', { cause: err, details: { url: `${base}index.json` } }), 'library.setTracks');
      return [];
    }
  }

  /** Keys precomputed by `npm run catalog:keys` (scripts/analyze-keys.ts); optional, the list works without them. */
  private async catalogKeys(base: string): Promise<Record<string, { key: number } | undefined>> {
    try {
      const res = await fetch(`${base}keys.json`);
      return res.ok ? await res.json() as Record<string, { key: number }> : {};
    } catch {
      return {};
    }
  }

  async catalogTracks(onAsset?: (id: string, url: string) => void): Promise<LibraryTrack[]> {
    const base = `${import.meta.env.BASE_URL}song/`;
    try {
      const [res, keys] = await Promise.all([fetch(`${base}catalog.json`), this.catalogKeys(base)]);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const { tracks, dependencies, musicdisks } = await res.json() as { tracks: {
        id: string; file?: string; bytes?: number; name: string; platform?: string; game?: string;
        artist?: string; catalog_path?: string; bpm?: CollectionTrack['bpm']; tempo?: { bpm?: number };
        page?: string; format?: string; musicdisks?: { id: string }[];
        dependencies?: string[]; duration_ms?: number;
      }[]; dependencies?: { file: string }[]; musicdisks?: { id: string; title: string }[] };
      const knownCompanions = new Set(dependencies?.map(({ file }) => file));
      const releaseTitles = new Map(musicdisks?.map(({ id, title }) => [id, title]));
      return tracks.filter(({ bytes }) => archiveAudioSizeAllowed(bytes)).map((track) => {
        const file = track.file;
        const releases = track.musicdisks?.map(({ id }) => releaseTitles.get(id)).filter(Boolean).join(' · ');
        if (!file) {
          return {
            id: `catalog:${track.id}`, name: track.name, ext: track.format?.toUpperCase() ?? '', source: 'catalog',
            platform: track.platform, artist: track.artist, page: track.page, description: releases,
            playable: false, unavailable: true,
            getData: async () => { throw new AppError('NETWORK_FAILED', 'Open the source page to get the original module'); },
          };
        }
        const ext = extOf(file);
        const id = `chiptune:${track.id}`;
        const url = catalogFileUrl(base, file);
        onAsset?.(id, url);
        const estimate = track.tempo?.bpm;
        const companionPaths = track.dependencies;
        return {
          id, name: titleFromFile(track.name), ext, platform: track.platform, game: track.game,
          artist: track.artist, description: [track.catalog_path, releases].filter(Boolean).join(' · ') || undefined,
          source: 'catalog', playable: supportedFormat(ext),
          page: chiptunePage(track.id),
          bpm: track.bpm ?? (estimate ? { min: estimate, max: estimate } : undefined),
          estimated: !!estimate && !track.bpm,
          key: keys[file]?.key,
          ...(typeof track.duration_ms === 'number' && Number.isFinite(track.duration_ms) && track.duration_ms > 0
            ? { durationMs: track.duration_ms } : {}),
          getData: async (priority) => this.fetchAudio(id, url, 'This track could not be downloaded', priority),
          getCompanions: companionPaths?.length ? async (priority) => {
            const folder = file.slice(0, file.lastIndexOf('/') + 1);
            const files = companionPaths.map((file) => {
              const url = catalogFileUrl(base, file);
              if (!knownCompanions.has(file) || !file.startsWith(folder)) {
                throw new AppError('CORRUPT_FILE', 'The catalog is missing a companion file for this track', {
                  details: { track: track.file, file },
                });
              }
              return { url, name: file.slice(folder.length) };
            });
            return Object.fromEntries(await Promise.all(files.map(async ({ url, name }) => [
              name,
              await this.fetchAudio(`companion:${url}`, url, 'A companion file for this track could not be downloaded', priority),
            ])));
          } : undefined,
        };
      });
    } catch (err) {
      reportError(new AppError('NETWORK_FAILED', 'The song catalog could not be loaded', { cause: err, details: { url: `${base}catalog.json` } }), 'library.catalogTracks');
      return [];
    }
  }

  async localTracks(): Promise<LibraryTrack[]> {
    const db = await this.database();
    const all = await tx<StoredFile[]>(db, 'readonly', (s) => s.getAll() as IDBRequest<StoredFile[]>);
    const libraries = new Map<string, ArrayBuffer>();
    for (const file of all.sort((a, b) => a.addedAt - b.addedAt)) {
      if (isCompanionExtension(extOf(file.name))) libraries.set(file.name, file.data);
    }
    return all
      .filter((file) => !isCompanionExtension(extOf(file.name)))
      .map((f) => ({ f, tags: f.track ? undefined : fileTags(f) }))
      .map(({ f, tags }) => ({
        id: f.id,
        ...(f.fileRevision === undefined ? {} : { fileRevision: f.fileRevision }),
        name: f.track?.name ?? tags?.title ?? titleFromFile(f.name),
        source: 'local' as const,
        ext: f.track?.ext ?? extOf(f.name),
        platform: f.track?.platform ?? /^([A-Z0-9]{3}) - /.exec(f.name)?.[1],
        game: f.track?.game ?? tags?.game,
        artist: f.track?.artist ?? tags?.artist,
        page: f.track?.page,
        description: f.track?.description,
        bpm: readMidiTempo(f.data) ?? f.track?.bpm,
        ...(f.track?.durationMs === undefined ? {} : { durationMs: f.track.durationMs }),
        playable: supportedFormat(f.track?.ext ?? extOf(f.name)) || !!detectFormat(new Uint8Array(f.data)),
        getData: () =>
          this.cached(f.id, async () => {
            const row = await tx<StoredFile>(db, 'readonly', (s) => s.get(f.id) as IDBRequest<StoredFile>);
            if (!row) throw new AppError('STORAGE_FAILED', 'This file is no longer in the app storage');
            return row.data;
          }),
        getCompanions: f.companions && Object.keys(f.companions).length
          ? async () => Object.fromEntries(Object.entries(f.companions!).map(([path, bytes]) => [path, bytes.slice(0)]))
          : psfLibraryNames(f.data).length ? async () => localPsfCompanions(f.data, libraries)
          : companionReferences(f.data).names.length ? async () => resolveCompanions(f.data, async (path) => {
            // An MDX song names its PDX bank in any case; match an added .pdx file by name.
            const wanted = path.split('/').pop()!.toLowerCase();
            for (const [name, bytes] of libraries) if (name.toLowerCase() === wanted) return bytes.slice(0);
            return undefined;
          }) : undefined,
      }));
  }

  async importOnline(track: CollectionTrack, data: ArrayBuffer, companions?: Record<string, ArrayBuffer>): Promise<void> {
    const db = await this.database();
    const record = {
      ...track, ticket: undefined, source: 'local' as const, playable: true,
      bpm: readMidiTempo(data) ?? track.bpm,
    };
    const file = { id: track.id, name: track.name, size: data.byteLength, addedAt: Date.now(), data, track: record, companions };
    await tx(db, 'readwrite', (s) => s.put(file));
    this.cache.delete(track.id);
  }

  async collectionState(): Promise<CollectionState> {
    const db = await this.database();
    return await tx<CollectionState | undefined>(db, 'readonly', (s) => s.get('state'), STATE_STORE)
      ?? EMPTY_COLLECTION_STATE;
  }

  async saveCollection(state: CollectionState): Promise<void> {
    const db = await this.database();
    await tx(db, 'readwrite', (s) => s.put(state, 'state'), STATE_STORE);
  }

  async magicAudioKeys(): Promise<string[]> {
    const db = await this.magicDatabase();
    return await tx<string[]>(db, 'readonly', (s) => s.getAllKeys() as IDBRequest<string[]>, MAGIC_AUDIO_STORE);
  }

  async readMagicAudio(key: string): Promise<MagicAudio | undefined> {
    const db = await this.magicDatabase();
    return await tx<MagicAudio | undefined>(db, 'readonly', (s) => s.get(key), MAGIC_AUDIO_STORE);
  }

  async saveMagicAudio(key: string, audio: MagicAudio): Promise<void> {
    const db = await this.magicDatabase();
    await tx(db, 'readwrite', (s) => s.put(audio, key), MAGIC_AUDIO_STORE);
  }

  async addFiles(files: FileList | File[]): Promise<number> {
    const db = await this.database();
    let added = 0;
    for (const file of Array.from(files)) {
      try {
        const data = await file.arrayBuffer();
        const row: StoredFile = {
          id: `local:${file.name}:${file.size}`, name: file.name, size: file.size, addedAt: Date.now() + added, data,
          fileRevision: crypto.getRandomValues(new Uint32Array(2)).join('-'),
        };
        await tx(db, 'readwrite', (s) => s.put(row));
        this.cache.delete(row.id);
      } catch (err) {
        reportError(new AppError('STORAGE_FAILED', `${file.name} could not be saved in the app`, { cause: err, details: { fileName: file.name, sizeBytes: file.size } }), 'library.addFiles');
        continue;
      }
      added++;
    }
    return added;
  }

  private fetchAudio(id: string, url: string, message: string, priority: RequestPriority = 'high'): Promise<ArrayBuffer> {
    return this.cached(id, async () => {
      const response = await fetch(url, { priority });
      if (!response.ok || response.headers.get('Content-Type')?.startsWith('text/html')) {
        throw new AppError('NETWORK_FAILED', message, { details: { url, status: response.status } });
      }
      return response.arrayBuffer();
    });
  }

  private async cached(id: string, fetcher: () => Promise<ArrayBuffer>): Promise<ArrayBuffer> {
    let data = this.cache.get(id);
    if (!data) {
      data = fetcher();
      this.cache.set(id, data);
    }
    try {
      return await data;
    } catch (error) {
      if (this.cache.get(id) === data) this.cache.delete(id);
      throw error;
    }
  }
}
