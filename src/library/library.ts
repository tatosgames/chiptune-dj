import { AppError } from '../errors';
import { reportError } from '../error-center';
import { collectTrackAudioBuffers, trackAudioByteLength, type TrackAudio, type TrackAudioSource } from '../audio/track-audio';
import { detectFormat, isCompanionExtension, playableExtension } from '../formats/registry';
import { readTags } from '../formats/tags';
import { archiveAudioSizeAllowed } from './archive-index.mjs';
import { audioCacheBudgetBytes, ByteLru, SharedByteBudget } from './byte-lru';
import { chiptunePage, EMPTY_COLLECTION_STATE, type CollectionState, type CollectionTrack } from './collection';
import { readMidiTempo } from './midi-tempo';
import { MAGIC_AUDIO_STORE, downloadInfo, editDownloads, listDownloads, upgradeMagicStorage, type StorageEdit } from './magic-storage';
import { companionReferences, resolveCompanions } from './psf-companions';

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

export type MagicAudio = TrackAudio;

type LocalTrackMetadata = CollectionTrack & { fileRevision?: string };

interface FileMetadata {
  id: string;
  filename: string;
  addedAt: number;
  track?: LocalTrackMetadata;
  companions?: 'stored' | 'psf' | 'pdx';
}

const DB_NAME = 'chiptune-dj';
const STORE = 'files';
const METADATA_STORE = 'file-metadata';
const STATE_STORE = 'collection';
const MAGIC_DB_NAME = 'chiptune-dj-magic-mix';
const MAX_CACHED_FILES = 24;
const MAX_CACHED_BYTES = 16 * 1024 * 1024;

export interface LibraryTrack extends CollectionTrack, TrackAudioSource {
  fileRevision?: string;
  sessionOnly?: boolean;
}

/** Whether a file with this extension can be played (src/formats/registry.ts). */
export function supportedFormat(ext: string): boolean {
  return playableExtension(ext);
}

function openDb(
  name: string, version: number, upgrade: (db: IDBDatabase, transaction: IDBTransaction) => void, disconnected: () => void,
): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(name, version);
    let blocked = false;
    req.onblocked = () => {
      blocked = true;
      reject(new DOMException('The storage connection is blocked by another tab', 'InvalidStateError'));
    };
    req.onupgradeneeded = () => {
      if (blocked) req.transaction?.abort();
      else upgrade(req.result, req.transaction!);
    };
    req.onsuccess = () => {
      if (blocked) {
        req.result.close();
        return;
      }
      req.result.onclose = disconnected;
      req.result.onversionchange = () => {
        req.result.close();
        disconnected();
      };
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

function extOf(name: string): string {
  const m = /\.([^.]+)$/.exec(name);
  return m ? m[1].toUpperCase() : '';
}

export function titleFromFile(name: string): string {
  return name.replace(/\.[^.]+$/, '').replace(/^(mod|xm|s3m|it)\./i, '');
}

function fileMetadata(file: StoredFile): FileMetadata {
  const { id, name: filename, addedAt, fileRevision, data, track, companions } = file;
  const metadata: FileMetadata = { id, filename, addedAt };
  const fileExt = extOf(filename);
  if (isCompanionExtension(fileExt)) return metadata;
  const ext = track?.ext ?? fileExt;

  const bytes = new Uint8Array(data);
  const format = detectFormat(bytes, ext);
  const tags = !track && format?.family === 'console' ? readTags(bytes) : undefined;
  metadata.track = {
    id, fileRevision, name: track?.name ?? tags?.title ?? titleFromFile(filename), source: 'local', ext,
    platform: track?.platform ?? /^([A-Z0-9]{3}) - /.exec(filename)?.[1],
    game: track?.game ?? tags?.game, artist: track?.artist ?? tags?.artist,
    page: track?.page, description: track?.description, durationMs: track?.durationMs,
    bpm: readMidiTempo(data) ?? track?.bpm, playable: supportedFormat(ext) || !!format,
  };
  if (companions && Object.keys(companions).length) metadata.companions = 'stored';
  else {
    const references = companionReferences(data);
    if (references.names.length) metadata.companions = references.required ? 'psf' : 'pdx';
  }
  return metadata;
}

function writeFile(db: IDBDatabase, file: StoredFile): Promise<void> {
  const metadata = fileMetadata(file);
  return new Promise((resolve, reject) => {
    const transaction = db.transaction([STORE, METADATA_STORE], 'readwrite');
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error);
    try {
      transaction.objectStore(STORE).put(file);
      transaction.objectStore(METADATA_STORE).put(metadata);
    } catch (error) {
      transaction.abort();
      reject(error);
    }
  });
}

/** Tracks from the bundled set (public/set) plus files the user added, kept in IndexedDB. */
export class Library {
  private readonly titlesByFile = new Map<string, string>();

  get bundledTitles(): ReadonlyMap<string, string> {
    return this.titlesByFile;
  }

  private db: Promise<IDBDatabase> | null = null;
  private magicDb: Promise<IDBDatabase> | null = null;
  private readonly cache: ByteLru<string, MagicAudio>;
  private readonly pending = new Map<string, Promise<MagicAudio>>();
  private readonly sessionFiles = new Map<string, StoredFile>();

  constructor(readonly audioCacheBudget = new SharedByteBudget(
    audioCacheBudgetBytes((globalThis.navigator as (Navigator & { deviceMemory?: number }) | undefined)?.deviceMemory),
  )) {
    this.cache = new ByteLru(MAX_CACHED_FILES, MAX_CACHED_BYTES, trackAudioByteLength, audioCacheBudget);
  }

  private connect(
    slot: 'db' | 'magicDb', name: string, version: number, upgrade: (db: IDBDatabase, transaction: IDBTransaction) => void,
  ): Promise<IDBDatabase> {
    if (this[slot]) return this[slot];
    const disconnected = () => {
      if (this[slot] === connection) this[slot] = null;
    };
    const connection = openDb(name, version, upgrade, disconnected).catch((error: unknown) => {
      disconnected();
      throw error;
    });
    return this[slot] = connection;
  }

  private database(): Promise<IDBDatabase> {
    return this.connect('db', DB_NAME, 3, (db, transaction) => {
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: 'id' });
      if (!db.objectStoreNames.contains(STATE_STORE)) db.createObjectStore(STATE_STORE);
      if (db.objectStoreNames.contains(METADATA_STORE)) return;
      const metadata = db.createObjectStore(METADATA_STORE, { keyPath: 'id' });
      // Upgrade existing libraries one file at a time. Later opens read only the metadata store.
      const request = transaction.objectStore(STORE).openCursor();
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) return;
        metadata.put(fileMetadata(cursor.value as StoredFile));
        cursor.continue();
      };
    });
  }

  private magicDatabase(): Promise<IDBDatabase> {
    // Keep older open clients on the existing collection schema.
    return this.connect('magicDb', MAGIC_DB_NAME, 2, upgradeMagicStorage);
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
        availableOffline: () => this.assetAvailable(`set:${t.file}`, catalogFileUrl(base, t.file)),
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
      this.titlesByFile.clear();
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
        const name = titleFromFile(track.name);
        this.titlesByFile.set(file, name);
        return {
          id, name, ext, platform: track.platform, game: track.game,
          artist: track.artist, description: [track.catalog_path, releases].filter(Boolean).join(' · ') || undefined,
          source: 'catalog', playable: supportedFormat(ext),
          page: chiptunePage(track.id),
          bpm: track.bpm ?? (estimate ? { min: estimate, max: estimate } : undefined),
          estimated: !!estimate && !track.bpm,
          key: keys[file]?.key,
          availableOffline: async () => await this.assetAvailable(id, url) && (await Promise.all(
            (companionPaths ?? []).map((path) =>
              knownCompanions.has(path) && path.startsWith(file.slice(0, file.lastIndexOf('/') + 1)) &&
              this.assetAvailable(`companion:${catalogFileUrl(base, path)}`, catalogFileUrl(base, path))),
          )).every(Boolean),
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
    const stored = await tx<FileMetadata[]>(db, 'readonly', (s) => s.getAll(), METADATA_STORE);
    const files = [...stored.filter(({ id }) => !this.sessionFiles.has(id)), ...[...this.sessionFiles.values()].map(fileMetadata)];
    files.sort((a, b) => a.addedAt - b.addedAt);
    const libraries = new Map<string, string>();
    const librariesByLowercase = new Map<string, string>();
    for (const { id, filename, track } of files) {
      if (!track) libraries.set(filename, id);
    }
    for (const [filename, id] of libraries) {
      const lower = filename.toLowerCase();
      if (!librariesByLowercase.has(lower)) librariesByLowercase.set(lower, id);
    }
    return files.flatMap(({ id, track, companions }) => track ? [{
      ...track,
      sessionOnly: this.sessionFiles.has(id) || undefined,
      getData: async () => (await this.storedAudio(id)).data,
      availableOffline: async () => {
        if (!companions || companions === 'stored') return true;
        try {
          await this.localCompanions(id, companions, libraries, librariesByLowercase);
          return true;
        } catch { return false; }
      },
      getCompanions: companions ? async () => {
        if (companions === 'stored') return (await this.storedAudio(id)).companions ?? {};
        return this.localCompanions(id, companions, libraries, librariesByLowercase);
      } : undefined,
    }] : []);
  }

  private async localCompanions(
    id: string, kind: 'psf' | 'pdx', libraries: Map<string, string>, librariesByLowercase: Map<string, string>,
  ): Promise<Record<string, ArrayBuffer>> {
    const { data } = await this.storedAudio(id);
    return resolveCompanions(data, async (path) => {
      const name = path.slice(path.lastIndexOf('/') + 1);
      const key = kind === 'psf' ? libraries.get(name) : librariesByLowercase.get(name.toLowerCase());
      if (key === undefined && kind === 'psf') {
        throw new AppError('CORRUPT_FILE', `Add the companion file ${name} to play this track`, { details: { path } });
      }
      return key === undefined ? undefined : (await this.storedAudio(key)).data;
    });
  }

  private storedAudio(id: string): Promise<MagicAudio> {
    const temporary = this.sessionFiles.get(id);
    if (temporary) return Promise.resolve({ data: temporary.data, companions: temporary.companions });
    return this.cached(`stored:${id}`, async () => {
      const row = await tx<StoredFile | undefined>(await this.database(), 'readonly', (s) => s.get(id));
      if (!row) throw new AppError('STORAGE_FAILED', 'This file is no longer in the app storage');
      return { data: row.data, companions: row.companions };
    });
  }

  async importOnline(track: CollectionTrack, data: ArrayBuffer, companions?: Record<string, ArrayBuffer>): Promise<boolean> {
    const record = {
      ...track, ticket: undefined, source: 'local' as const, playable: true,
    };
    const file = { id: track.id, name: track.name, size: data.byteLength, addedAt: Date.now(), data, track: record, companions };
    return this.writeAvailableFile(file, 'library.onlineImport');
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

  /** Replays this tab's operations on the current durable state in one read/write transaction. */
  async modifyCollection(apply: (state: CollectionState) => CollectionState): Promise<CollectionState> {
    const db = await this.database();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(STATE_STORE, 'readwrite');
      const store = transaction.objectStore(STATE_STORE);
      const request = store.get('state');
      let updated: CollectionState;
      request.onsuccess = () => {
        try {
          updated = apply(request.result ?? EMPTY_COLLECTION_STATE);
          store.put(updated, 'state');
        } catch (error) {
          transaction.abort();
          reject(error);
        }
      };
      transaction.onabort = () => reject(transaction.error);
      transaction.oncomplete = () => resolve(updated);
    });
  }

  async magicAudioKeys(): Promise<string[]> {
    const db = await this.magicDatabase();
    return await tx<string[]>(db, 'readonly', (s) => s.getAllKeys() as IDBRequest<string[]>, MAGIC_AUDIO_STORE);
  }

  async readMagicAudio(key: string): Promise<MagicAudio | undefined> {
    const db = await this.magicDatabase();
    return await tx<MagicAudio | undefined>(db, 'readonly', (s) => s.get(key), MAGIC_AUDIO_STORE);
  }

  async saveMagicAudio(key: string, audio: MagicAudio, name?: string): Promise<void> {
    await editDownloads(await this.magicDatabase(), { save: downloadInfo(key, audio, name), audio });
  }

  async magicDownloads(edit?: StorageEdit) {
    const db = await this.magicDatabase();
    if (edit) await editDownloads(db, edit);
    return listDownloads(db);
  }

  async addFiles(files: FileList | File[]): Promise<number> {
    let added = 0;
    for (const file of Array.from(files)) {
      try {
        const data = await file.arrayBuffer();
        const row: StoredFile = {
          id: `local:${file.name}:${file.size}`, name: file.name, size: file.size, addedAt: Date.now() + added, data,
          fileRevision: crypto.getRandomValues(new Uint32Array(2)).join('-'),
        };
        await this.writeAvailableFile(row, 'library.addFiles');
      } catch (err) {
        reportError(new AppError('STORAGE_FAILED', `${file.name} could not be saved in the app`, { cause: err, details: { fileName: file.name, sizeBytes: file.size } }), 'library.addFiles');
        continue;
      }
      added++;
    }
    return added;
  }

  private async writeAvailableFile(file: StoredFile, where: string): Promise<boolean> {
    try {
      await writeFile(await this.database(), file);
      this.sessionFiles.delete(file.id);
      this.invalidateAudio(`stored:${file.id}`);
      return true;
    } catch (error) {
      if (!(error instanceof DOMException) || error.name !== 'QuotaExceededError') throw error;
      let total = trackAudioByteLength(file);
      for (const row of this.sessionFiles.values()) if (row.id !== file.id) total += trackAudioByteLength(row);
      if (total > MAX_CACHED_BYTES) throw error;
      this.sessionFiles.set(file.id, file);
      this.invalidateAudio(`stored:${file.id}`);
      reportError(new AppError('STORAGE_FAILED', 'Storage is full. This file is available for this session.', {
        cause: error, details: { fileName: file.name, sizeBytes: file.size },
      }), where, { alternative: 'session' }, 'recovered');
      return false;
    }
  }

  private async fetchAudio(id: string, url: string, message: string, priority: RequestPriority = 'high'): Promise<ArrayBuffer> {
    const audio = await this.cached(id, async () => {
      const response = await fetch(url, { priority });
      if (!response.ok || response.headers.get('Content-Type')?.startsWith('text/html')) {
        throw new AppError('NETWORK_FAILED', message, { details: { url, status: response.status } });
      }
      return { data: await response.arrayBuffer() };
    });
    return audio.data;
  }

  private async assetAvailable(id: string, url: string): Promise<boolean> {
    if (this.cache.has(id)) return true;
    if (typeof caches === 'undefined') return false;
    try {
      const cached = await caches.match(url, { ignoreSearch: true });
      return !!cached?.ok && !cached.headers.get('Content-Type')?.startsWith('text/html');
    } catch { return false; }
  }

  private invalidateAudio(id: string): void {
    this.cache.delete(id);
    this.pending.delete(id);
  }

  private async cached(id: string, load: () => Promise<MagicAudio>): Promise<MagicAudio> {
    const cached = this.cache.get(id);
    if (cached) return cached;
    const pending = this.pending.get(id);
    if (pending) return pending;

    const request = load();
    this.pending.set(id, request);
    try {
      const audio = await request;
      if (this.pending.get(id) === request) this.cache.set(id, audio);
      return audio;
    } finally {
      if (this.pending.get(id) === request) this.pending.delete(id);
    }
  }

  cacheStats(buffers: Set<ArrayBuffer>) {
    return this.cache.stats((audio) => collectTrackAudioBuffers(audio, buffers));
  }
}
