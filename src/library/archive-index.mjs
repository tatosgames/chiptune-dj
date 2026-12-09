import { ONLINE_AUDIO_EXTENSIONS, ONLINE_COMPANION_EXTENSIONS, formatsForExtension } from '../formats/registry.ts';

export function archiveFileName(path) {
  const filename = path.slice(path.lastIndexOf('/') + 1);
  const dot = filename.lastIndexOf('.');
  return dot > 0 && filename !== '..'
    ? { name: filename.slice(0, dot), ext: filename.slice(dot + 1).toLowerCase() }
    : { name: filename, ext: '' };
}

const trackPrefix = /^(\d{1,3})(?:\s*[-–—._)]\s+|\s+[-–—._)]\s*|\s+)(?=\S)/u;
const discTrackPrefix = /^(?:CD|Disc|Disk)\s*(\d{1,2})\s*[-–—._]\s*(?:Track\s*)?(\d{1,3})(?:\s*[-–—._)]\s*|\s+)(?=\S)/iu;
const splitTrackPrefix = /^(\d{2,3})([a-z])(?:\s*[-–—._)]\s*|\s+)(?=\p{L})/iu;
const compactTrackPrefix = /^(0\d{1,2})([-–—._])(?=\p{L})/u;
const decorativeEdges = /^(?!-\d)[-–—_~\s]+|[-–—_~\s]+$/gu;
const decorativeFrame = /^([=*#!+·•★])\1*\s*(\p{L}.*?)\s*\1+$/u;
const wordChain = /^\p{L}+(?:_\p{L}+){2,}$/u;
const genericTitle = /^(?:(?:\d{1,3})[\s._)–—-]+)?(?:(?:bgm|track|audio[\s_-]*track|song)[\s._#–—-]*\d{1,4}|bgm|track|song|untitled|unknown)$/iu;
const containerFolder = /^(?:(?:cd|disc|disk|volume|vol\.?|part)\s*[-_.]?\s*(?:\d+|[a-z])?|(?:original\s+)?(?:game\s+)?(?:rips?|soundtrack|ost|audio|music|bgm|arranged|tracks?|midis?|vgm|vgz|minigsf|gsf|miniusf|usf|nsfe?|spc|sid|modules?)|\d+)$/iu;

function cleanArchiveTitle(name) {
  const normalized = name.normalize('NFC').replace(/\s+/gu, ' ').trim();
  const title = normalized.replace(decorativeEdges, '') || normalized || name;
  return decorativeFrame.exec(title)?.[2] ?? title;
}

function parseTitlePrefix(title) {
  const disc = discTrackPrefix.exec(title);
  if (disc) return { kind: 'disc', disc: Number(disc[1]), number: Number(disc[2]), length: disc[0].length };
  const split = splitTrackPrefix.exec(title);
  if (split) return { kind: 'split', number: Number(split[1]), suffix: split[2].toLowerCase(), length: split[0].length };
  const compact = compactTrackPrefix.exec(title);
  if (compact) return { kind: 'compact', number: Number(compact[1]), separator: compact[2], length: compact[0].length };
  const prefix = trackPrefix.exec(title);
  if (prefix) return { kind: 'plain', number: Number(prefix[1]), length: prefix[0].length };
}

export function archiveTitlePrefix(name) {
  return parseTitlePrefix(cleanArchiveTitle(name));
}

function expandTitleWords(title) {
  if (!wordChain.test(title)) return title;
  const words = title.split('_');
  if (words.some((word) => word.length === 1 && !/^[ai]$/iu.test(word)) ||
      words.filter((word) => word.length >= 3).length < 2) return title;
  return words.join(' ');
}

export function archiveDisplayTitle(name, stripPrefix) {
  const title = cleanArchiveTitle(name);
  const prefix = parseTitlePrefix(title);
  if (!prefix) return expandTitleWords(title);
  const rest = title.slice(prefix.length);
  const repeated = /^(?:BGM|Track)\s*#\s*(\d{1,3})$/iu.exec(rest);
  const shortTitle = prefix.kind === 'disc' || stripPrefix ||
    (prefix.kind === 'plain' && repeated && Number(repeated[1]) === prefix.number);
  return expandTitleWords(shortTitle ? cleanArchiveTitle(rest) : title);
}

export function archiveTrackTitle(name, path, stripPrefix) {
  const title = archiveDisplayTitle(name, stripPrefix);
  if (!genericTitle.test(title)) return { name: title };
  const folders = path.split('/').slice(0, -1).map(cleanArchiveTitle);
  const game = folders.findLast((folder) => /\p{L}/u.test(folder) && !containerFolder.test(folder) && !genericTitle.test(folder));
  return game ? { name: `${game} — ${title}`, game } : { name: title };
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

export const MAX_ONLINE_AUDIO_BYTES = 8 * 1024 * 1024;

/** Some older listings lack a size. The Worker still validates the downloaded response. */
export function archiveAudioSizeAllowed(size) {
  return typeof size !== 'number' || (size > 0 && size <= MAX_ONLINE_AUDIO_BYTES);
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
