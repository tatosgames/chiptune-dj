import type { ArchiveDirectory } from './archive';

const ROOT_ALIASES = new Map([
  ['Famicompo (NSFE)', 'Famicompo'],
  ['Nintendo', 'Nintendo NES'],
  ['Nintendo (NSFE)', 'Nintendo NES'],
  ['Nintendo 64 (SoundFont MIDI)', 'Nintendo 64'],
  ['Sharp X68000 MDX', 'Sharp X68000'],
]);

const PLATFORM_ALIASES = new Map([
  ['- Medleys -', 'VGMusic Medleys'],
  ['- Piano Arrangements -', 'VGMusic Piano Arrangements'],
  ['NEC TurboGrafx-16', 'NEC TurboGrafx 16'],
  ['Nintendo GameBoy', 'Nintendo Game Boy'],
  ['Nintendo Gameboy', 'Nintendo Game Boy'],
  ['Nintendo Gameboy Advance', 'Nintendo Game Boy Advance'],
]);

export function archivePlatform(folder: ArchiveDirectory, nested: boolean): string {
  return (nested ? PLATFORM_ALIASES : ROOT_ALIASES).get(folder.name) ?? folder.name;
}

export function archiveGameKey(name: string): string {
  // Some sources add release year and publisher after the game title.
  return name.replace(/\s+\((?:\d{4}(?:-\d{2}(?:-\d{2})?)?|(?:19|20)xx)\)(?:\s*\([^)]*\))*$/i, '')
    .normalize('NFC').trim().toLowerCase();
}
