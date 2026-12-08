import { ONLINE_AUDIO_EXTENSIONS } from './online-formats.ts';

export function archiveTerms(text) {
  return [...new Set(archiveWords(text))];
}

export function archiveWords(text) {
  const words = text.normalize('NFKD').toLowerCase().replace(/\p{M}+/gu, '').match(/[\p{L}\p{N}]+/gu);
  return words ?? [];
}

export function archivePrefixes(words) {
  const prefixes = new Set();
  for (const word of words) {
    let prefix = '';
    let size = 0;
    for (const character of word) {
      prefix += character;
      if (++size >= 3 && prefix !== word) prefixes.add(prefix);
    }
  }
  return prefixes;
}

export function archiveBucket(key) {
  // Keep the large playable list outside the text buckets.
  if (key === 'p:yes') return 4095;
  // Exact and partial title/path postings for one word are requested together.
  if (/^[nxy]:/.test(key)) key = `t:${key.slice(2)}`;
  let hash = 2166136261;
  for (let i = 0; i < key.length; i++) hash = Math.imul(hash ^ key.charCodeAt(i), 16777619);
  return (hash >>> 0) % 4095;
}

export function archivePlayableSource(href, ext) {
  if (typeof href !== 'string' || href.length > 1800 || typeof ext !== 'string') return;
  const extension = ext.toUpperCase();
  if (!ONLINE_AUDIO_EXTENSIONS.has(extension)) return;
  try {
    const url = new URL(href);
    if (url.origin !== 'https://gifx.co' || url.username || url.password || url.search || url.hash
      || !url.pathname.startsWith('/music/')) return;
    const parts = url.pathname.slice('/music/'.length).split('/').map(decodeURIComponent);
    if (parts.some((part) => !part || part === '.' || part === '..' || /[\/\\\x00-\x1f]/.test(part))) return;
    if (!parts.at(-1)?.toUpperCase().endsWith(`.${extension}`)) return;
    return url.href;
  } catch {
    return undefined;
  }
}
