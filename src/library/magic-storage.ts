import { trackAudioByteLength, type TrackAudio } from '../audio/track-audio';
import { AppError } from '../errors';

export const MAGIC_AUDIO_STORE = 'audio';
const FILES = 'downloads';
const SETTINGS = 'settings';
const USAGE = 'usage';

interface Usage { bytes: number; limit: number }
interface Download { key: string; name: string; bytes: number }
export interface DownloadList extends Usage { files: Download[] }
export type StorageEdit = { remove: string } | { clear: true } | { limit: number };
type Write = StorageEdit | { save: Download; audio: TrackAudio };

export function downloadInfo(key: string, audio: TrackAudio, name?: string): Download {
  if (!name) {
    try {
      const parts: unknown = JSON.parse(key);
      if (Array.isArray(parts)) name = parts.join(' · ');
    } catch { /* Older keys can still be displayed verbatim. */ }
  }
  return { key, name: name || key, bytes: trackAudioByteLength(audio) };
}

export function nextUsage({ bytes, limit }: Usage, previous: number, incoming: number): number {
  const total = bytes - previous + incoming;
  if (limit && total > limit && total > bytes) {
    throw new AppError('STORAGE_FAILED', 'Magic Mix download limit reached. Remove tracks or raise the limit.');
  }
  return total;
}

/** Upgrade v1 one record at a time. Opening the download list never reads the audio again. */
export function upgradeMagicStorage(db: IDBDatabase, transaction: IDBTransaction): void {
  const files = db.createObjectStore(FILES, { keyPath: 'key' });
  const settings = db.createObjectStore(SETTINGS);
  const usage: Usage = { bytes: 0, limit: 0 };
  if (!db.objectStoreNames.contains(MAGIC_AUDIO_STORE)) {
    db.createObjectStore(MAGIC_AUDIO_STORE);
    settings.put(usage, USAGE);
    return;
  }
  const request = transaction.objectStore(MAGIC_AUDIO_STORE).openCursor();
  request.onsuccess = () => {
    const cursor = request.result;
    if (!cursor) {
      settings.put(usage, USAGE);
      return;
    }
    const audio = cursor.value as TrackAudio;
    const key = String(cursor.key);
    const file = audio?.data instanceof ArrayBuffer ? downloadInfo(key, audio) : { key, name: key, bytes: 0 };
    usage.bytes += file.bytes;
    files.put(file);
    cursor.continue();
  };
}

export function listDownloads(db: IDBDatabase): Promise<DownloadList> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction([FILES, SETTINGS]);
    const usage = tx.objectStore(SETTINGS).get(USAGE);
    const files = tx.objectStore(FILES).getAll();
    tx.onabort = () => reject(tx.error);
    tx.oncomplete = () => resolve({ ...usage.result, files: files.result });
  });
}

/** Serialize concurrent saves with their size checks, including writes from other tabs. */
export function editDownloads(db: IDBDatabase, edit: Write): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction([MAGIC_AUDIO_STORE, FILES, SETTINGS], 'readwrite');
    const files = tx.objectStore(FILES);
    const audio = tx.objectStore(MAGIC_AUDIO_STORE);
    const settings = tx.objectStore(SETTINGS);
    const old = 'save' in edit ? files.get(edit.save.key) : 'remove' in edit ? files.get(edit.remove) : undefined;
    const request = settings.get(USAGE);
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
    request.onsuccess = () => {
      const usage: Usage = request.result;
      try {
        if ('save' in edit) {
          usage.bytes = nextUsage(usage, old?.result?.bytes ?? 0, edit.save.bytes);
          audio.put(edit.audio, edit.save.key);
          files.put(edit.save);
        } else if ('remove' in edit) {
          usage.bytes -= old?.result?.bytes ?? 0;
          audio.delete(edit.remove);
          files.delete(edit.remove);
        } else if ('clear' in edit) {
          usage.bytes = 0;
          audio.clear();
          files.clear();
        } else {
          if (!Number.isSafeInteger(edit.limit) || edit.limit < 0) throw new RangeError('Invalid download limit');
          usage.limit = edit.limit;
        }
        settings.put(usage, USAGE);
      } catch (error) {
        tx.abort();
        reject(error);
      }
    };
  });
}
