export function archiveTerms(text: string): string[];
export function archiveWords(text: string): string[];
export function archivePrefixes(words: Iterable<string>): Set<string>;
export function archiveBucket(key: string): number;
export function archivePlayableSource(href: unknown, ext: unknown): string | undefined;
