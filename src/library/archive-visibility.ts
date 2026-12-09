import { archivePlatform, PLATFORM_SOURCES } from './archive-platforms';

export const ARCHIVE_HIDDEN_KEY = 'chiptune-dj.browse.hidden-collections';

export function hiddenArchiveCollections(): Set<string> {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(ARCHIVE_HIDDEN_KEY) ?? 'null');
    if (Array.isArray(saved)) {
      const names = new Set(saved.flatMap((name) => typeof name === 'string' ? [archivePlatform(name, false)] : []));
      if (names.delete('vgmusic.com MIDI')) {
        names.add('VGMusic Medleys');
        names.add('VGMusic Piano Arrangements');
      }
      return names;
    }
  } catch {
    // Browse remains available when storage is disabled.
  }
  return new Set(['Classical MIDI', 'Demo MIDI', 'Jazz MIDI', 'MIDI', 'MIDI Datasets', 'Sound Canvas MIDI Collection']);
}

export function isHiddenArchivePath(path: string, hidden: ReadonlySet<string>): boolean {
  if (!hidden.size) return false;
  const parts = path.split('/').filter(Boolean);
  const root = parts[0] === 'Chiptune.app' ? 1 : 0;
  const source = parts[root] ?? '';
  if (hidden.has(source)) return true;
  const nested = PLATFORM_SOURCES.has(source) && parts.length > root + 2;
  return hidden.has(archivePlatform(nested ? parts[root + 1] : source, nested));
}
