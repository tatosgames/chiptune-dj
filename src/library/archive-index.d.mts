export function archiveTerms(text: string): string[];
export function archiveWords(text: string): string[];
export function archivePrefixes(words: Iterable<string>): Set<string>;
export function archiveBucket(key: string): number;
export const MAX_ONLINE_AUDIO_BYTES: number;
export function archiveAudioSizeAllowed(size: unknown): boolean;
export function archivePlayableSource(href: unknown, ext: unknown): string | undefined;
export function archiveCompanionSource(href: unknown, ext: unknown): string | undefined;
export function archiveFileName(path: string): { name: string; ext: string };
export function archiveTitlePrefix(name: string): (
  | { kind: 'plain'; number: number }
  | { kind: 'split'; number: number; suffix: string }
  | { kind: 'compact'; number: number; separator: string }
  | { kind: 'disc'; number: number; disc: number }
) | undefined;
export function archiveDisplayTitle(name: string, stripPrefix: boolean): string;
export function archiveTrackTitle(name: string, path: string, stripPrefix: boolean): { name: string; game?: string };
export function archiveSourceUrl(path: string): string;
