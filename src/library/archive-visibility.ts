export const ARCHIVE_HIDDEN_KEY = 'chiptune-dj.browse.hidden-collections';

export function hiddenArchiveCollections(): Set<string> {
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
    // Browse remains available when storage is disabled.
  }
  return new Set(['Classical MIDI', 'Demo MIDI', 'Jazz MIDI', 'MIDI', 'MIDI Datasets', 'Sound Canvas MIDI Collection']);
}

export function archiveCollection(path: string): string {
  const parts = path.split('/').filter(Boolean);
  return parts[0] === 'Chiptune.app' ? parts[1] ?? '' : parts[0] ?? '';
}
