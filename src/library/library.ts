import { AppError } from '../errors';
import { reportError } from '../error-center';
import type { Track } from '../dj/player';
import { readMidiTempo } from './midi-tempo';

/** Extensions libxmp plays; others are still accepted and rejected by the engine with a clear message. */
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
}

const DB_NAME = 'chiptune-dj';
const STORE = 'files';

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: 'id' });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function tx<T>(db: IDBDatabase, mode: IDBTransactionMode, run: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const req = run(db.transaction(STORE, mode).objectStore(STORE));
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function extOf(name: string): string {
  const m = /\.([^.]+)$/.exec(name);
  return m ? m[1].toUpperCase() : '';
}

function titleFromFile(name: string): string {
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

  async setTracks(): Promise<Track[]> {
    const base = import.meta.env.BASE_URL;
    try {
      const res = await fetch(`${base}set/index.json`);
      const json = (await res.json()) as { tracks: { file: string; title: string }[] };
      return json.tracks.map((t) => ({
        id: `set:${t.file}`,
        name: t.title,
        source: 'set' as const,
        ext: extOf(t.file),
        getData: () => this.cached(`set:${t.file}`, async () => (await fetch(`${base}set/${t.file}`)).arrayBuffer()),
      }));
    } catch (err) {
      reportError(new AppError('NETWORK_FAILED', 'The bundled track list could not be loaded', { cause: err, details: { url: `${base}set/index.json` } }), 'library.setTracks');
      return [];
    }
  }

  async localTracks(): Promise<Track[]> {
    const db = await this.database();
    const all = await tx<StoredFile[]>(db, 'readonly', (s) => s.getAll() as IDBRequest<StoredFile[]>);
    return all
      .sort((a, b) => a.addedAt - b.addedAt)
      .map((f) => ({
        id: f.id,
        name: titleFromFile(f.name),
        source: 'local' as const,
        ext: extOf(f.name),
        bpm: readMidiTempo(f.data),
        getData: () =>
          this.cached(f.id, async () => {
            const row = await tx<StoredFile>(db, 'readonly', (s) => s.get(f.id) as IDBRequest<StoredFile>);
            return row.data;
          }),
      }));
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
