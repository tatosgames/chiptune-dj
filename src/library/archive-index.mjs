import { ONLINE_AUDIO_EXTENSIONS, ONLINE_COMPANION_EXTENSIONS, formatsForExtension } from '../formats/registry.ts';

export function archiveFileName(path) {
  const filename = path.slice(path.lastIndexOf('/') + 1);
  const dot = filename.lastIndexOf('.');
  return dot > 0 && filename !== '..'
    ? { name: filename.slice(0, dot), ext: filename.slice(dot + 1).toLowerCase() }
    : { name: filename, ext: '' };
}

export function archiveSourceUrl(path) {
  return `https://gifx.co/music/${path.split('/').map(encodeURIComponent).join('/')}`;
}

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
  return archiveSource(href, ext, ONLINE_AUDIO_EXTENSIONS) ?? modArchiveSource(href, ext);
}

/** The Mod Archive download of a tracker module, as Chiptune.app links it: `downloads.php?moduleid=N#file.ext`. */
const MOD_ARCHIVE = /^https:\/\/api\.modarchive\.org\/downloads\.php\?moduleid=([1-9]\d{0,8})#([^#]{1,200})$/;

function modArchiveSource(href, ext) {
  if (typeof href !== 'string' || typeof ext !== 'string') return;
  const extension = ext.toUpperCase();
  if (!ONLINE_AUDIO_EXTENSIONS.has(extension) || !formatsForExtension(extension).some((f) => f.family === 'tracker')) return;
  const match = MOD_ARCHIVE.exec(href);
  if (!match) return;
  let name;
  try {
    name = decodeURIComponent(match[2]);
  } catch {
    return;
  }
  if (/[\/\\\x00-\x1f]/.test(name) || !name.toUpperCase().endsWith(`.${extension}`)) return;
  return `https://api.modarchive.org/downloads.php?moduleid=${match[1]}#${encodeURIComponent(name)}`;
}

/** A companion file (PSF library, PDX bank) on the same host, under the same rules as a track. */
export function archiveCompanionSource(href, ext) {
  return archiveSource(href, ext, ONLINE_COMPANION_EXTENSIONS);
}

function archiveSource(href, ext, allowed) {
  if (typeof href !== 'string' || href.length > 1800 || typeof ext !== 'string') return;
  const extension = ext.toUpperCase();
  if (!allowed.has(extension)) return;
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
