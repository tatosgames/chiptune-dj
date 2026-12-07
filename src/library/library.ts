import { AppError } from '../errors';
import { reportError } from '../error-center';
import type { Track } from '../dj/player';
import { isMidi } from '../audio/deck-engine';
import { chiptunePage, EMPTY_COLLECTION_STATE, type CollectionState, type CollectionTrack } from './collection';
import { readMidiTempo } from './midi-tempo';

/** Tracker formats offered for playback in the collection. */
export const TRACKER_EXTENSIONS = [
  'mod', 'xm', 's3m', 'it', 'mtm', 'stm', '669', 'far', 'med', 'mmd0', 'mmd1', 'mmd2', 'mmd3', 'okt', 'okta',
  'ult', 'ptm', 'mdl', 'dbm', 'amf', 'gdm', 'imf', 'psm', 'rtm', 'umx', 'fnk', 'dsm', 'liq', 'mgt', 'stx', 'sym',
];

interface StoredFile {
  id: string;
  name: string;
  size: number;
  addedAt: number;
  data: ArrayBuffer;
  track?: CollectionTrack;
}

const DB_NAME = 'chiptune-dj';
const STORE = 'files';
const STATE_STORE = 'collection';

export interface LibraryTrack extends CollectionTrack {
  getData: Track['getData'];
}

export function supportedFormat(ext: string): boolean {
  return ['MID', 'MIDI', 'RMI'].includes(ext) || TRACKER_EXTENSIONS.includes(ext.toLowerCase());
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 2);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE, { keyPath: 'id' });
      if (!req.result.objectStoreNames.contains(STATE_STORE)) req.result.createObjectStore(STATE_STORE);
    };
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

export function extOf(name: string): string {
  const m = /\.([^.]+)$/.exec(name);
  return m ? m[1].toUpperCase() : '';
}

export function titleFromFile(name: string): string {
  return name.replace(/\.[^.]+$/, '').replace(/^(mod|xm|s3m|it)\./i, '');
}

/** Tracks from the bundled set (public/set) plus files the user added, kept in IndexedDB. */
export class Library {
  private db: Promise<IDBDatabase> | null = null;
  private cache = new Map<string, ArrayBuffer>();

  private database(): Promise<IDBDatabase> {
    this.db ??= openDb();
    return this.db;
  }

  async setTracks(): Promise<LibraryTrack[]> {
    const base = import.meta.env.BASE_URL;
    try {
      const res = await fetch(`${base}set/index.json`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = (await res.json()) as { tracks: { file: string; title: string }[] };
      return json.tracks.map((t) => ({
        id: `set:${t.file}`,
        name: t.title,
        source: 'set' as const,
        ext: extOf(t.file),
        playable: supportedFormat(extOf(t.file)),
        getData: () => this.cached(`set:${t.file}`, async () => {
          const path = t.file.split('/').map(encodeURIComponent).join('/');
          const url = `${base}set/${path}`;
          const response = await fetch(url);
          if (!response.ok) {
            throw new AppError('NETWORK_FAILED', 'The bundled track could not be loaded', {
              details: { url, status: response.status },
            });
          }
          return response.arrayBuffer();
        }),
      }));
    } catch (err) {
      reportError(new AppError('NETWORK_FAILED', 'The bundled track list could not be loaded', { cause: err, details: { url: `${base}set/index.json` } }), 'library.setTracks');
      return [];
    }
  }

  async catalogTracks(): Promise<LibraryTrack[]> {
    const base = `${import.meta.env.BASE_URL}song/`;
    try {
      const res = await fetch(`${base}catalog.json`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const { tracks } = await res.json() as { tracks: {
        id: string; file: string; name: string; platform?: string; game?: string;
        artist?: string; catalog_path?: string; bpm?: CollectionTrack['bpm']; tempo?: { bpm?: number };
      }[] };
      return tracks.map((track) => {
        const ext = extOf(track.file);
        const id = `chiptune:${track.id}`;
        const estimate = track.tempo?.bpm;
        return {
          id, name: titleFromFile(track.name), ext, platform: track.platform, game: track.game,
          artist: track.artist, description: track.catalog_path, source: 'catalog', playable: supportedFormat(ext),
          page: chiptunePage(track.id),
          bpm: track.bpm ?? (estimate ? { min: estimate, max: estimate } : undefined),
          estimated: !!estimate && !track.bpm,
          getData: () => this.cached(id, async () => {
            const path = track.file.split('/');
            if (path.some((part) => !part || part === '..' || part === '.' || /[\\:]/.test(part))) {
              throw new AppError('CORRUPT_FILE', 'The catalog contains an invalid track path', { details: { file: track.file } });
            }
            const url = `${base}${path.map(encodeURIComponent).join('/')}`;
            const response = await fetch(url);
            if (!response.ok) throw new AppError('NETWORK_FAILED', 'This track could not be downloaded', { details: { url, status: response.status } });
            return response.arrayBuffer();
          }),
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
    return all
      .sort((a, b) => a.addedAt - b.addedAt)
      .map((f) => ({
        id: f.id,
        name: f.track?.name ?? titleFromFile(f.name),
        source: 'local' as const,
        ext: f.track?.ext ?? extOf(f.name),
        platform: f.track?.platform ?? /^([A-Z0-9]{3}) - /.exec(f.name)?.[1],
        game: f.track?.game,
        artist: f.track?.artist,
        page: f.track?.page,
        description: f.track?.description,
        bpm: readMidiTempo(f.data) ?? f.track?.bpm,
        playable: supportedFormat(f.track?.ext ?? extOf(f.name)) || isMidi(new Uint8Array(f.data, 0, Math.min(f.data.byteLength, 512))),
        getData: () =>
          this.cached(f.id, async () => {
            const row = await tx<StoredFile>(db, 'readonly', (s) => s.get(f.id) as IDBRequest<StoredFile>);
            if (!row) throw new AppError('STORAGE_FAILED', 'This file is no longer in the app storage');
            return row.data;
          }),
      }));
  }

  async importOnline(track: CollectionTrack, data: ArrayBuffer): Promise<void> {
    const db = await this.database();
    const record = {
      ...track, ticket: undefined, source: 'local' as const, playable: true,
      bpm: readMidiTempo(data) ?? track.bpm,
    };
    const file = { id: track.id, name: track.name, size: data.byteLength, addedAt: Date.now(), data, track: record };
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

  async addFiles(files: FileList | File[]): Promise<number> {
    const db = await this.database();
    let added = 0;
    for (const file of Array.from(files)) {
      try {
        const data = await file.arrayBuffer();
        const row: StoredFile = { id: `local:${file.name}:${file.size}`, name: file.name, size: file.size, addedAt: Date.now() + added, data };
        await tx(db, 'readwrite', (s) => s.put(row));
      } catch (err) {
        reportError(new AppError('STORAGE_FAILED', `${file.name} could not be saved in the app`, { cause: err, details: { fileName: file.name, sizeBytes: file.size } }), 'library.addFiles');
        continue;
      }
      added++;
    }
    return added;
  }

  async remove(id: string): Promise<void> {
    const db = await this.database();
    this.cache.delete(id);
    await tx(db, 'readwrite', (s) => s.delete(id));
  }

  private async cached(id: string, fetcher: () => Promise<ArrayBuffer>): Promise<ArrayBuffer> {
    let buf = this.cache.get(id);
    if (!buf) {
      buf = await fetcher();
      this.cache.set(id, buf);
    }
    return buf;
  }
}
