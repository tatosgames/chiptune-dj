/**
 * Titles, artists and games written inside music files, read straight from their bytes (no decoder needed), so the
 * library can show them before a track is played and the deck can name the song that plays.
 *
 * Covered: PSF tags (USF, GSF and their mini files), SPC ID666, VGM GD3, PSID, NSF, NSFE (with song names), GBS and
 * MDX. Pass uncompressed bytes (a VGZ after gunzip). Soundtrack files (NSF, NSFE, GBS) name the game, not a song.
 */

export interface TrackTags {
  title?: string;
  artist?: string;
  game?: string;
  year?: string;
  /** Number of songs in the file, when the format says. */
  songs?: number;
  /** Names of the songs, by song index (NSFE track labels). */
  songTitles?: string[];
}

const latin1 = (bytes: Uint8Array) => String.fromCharCode(...bytes);

/** A fixed-size, NUL-padded text field; UTF-8 when it decodes as such, else Latin-1. */
function field(bytes: Uint8Array, start: number, length: number): string | undefined {
  if (start + length > bytes.length) return undefined;
  let end = start;
  while (end < start + length && bytes[end] !== 0) end++;
  return clean(decodeText(bytes.subarray(start, end)));
}

function decodeText(bytes: Uint8Array, encoding = 'utf-8'): string {
  try {
    return new TextDecoder(encoding, { fatal: true }).decode(bytes);
  } catch {
    return latin1(bytes);
  }
}

function clean(text: string | undefined): string | undefined {
  // Rippers fill unknown fields with placeholders.
  const value = text?.replace(/[\x00-\x1f]+/g, ' ').trim();
  return value && !/^(<\?>|\?+|-+|n\/?a|unknown|none)$/i.test(value) ? value : undefined;
}

const ascii = (bytes: Uint8Array, offset: number, tag: string) =>
  bytes.length >= offset + tag.length && [...tag].every((ch, i) => bytes[offset + i] === ch.charCodeAt(0));

function compact(tags: TrackTags): TrackTags | undefined {
  const out = Object.fromEntries(Object.entries(tags).filter(([, v]) => v !== undefined && v !== '' &&
    !(Array.isArray(v) && !v.some(Boolean)))) as TrackTags;
  return Object.keys(out).length ? out : undefined;
}

/** Tags of a file, or undefined when it carries none the app understands. */
export function readTags(bytes: Uint8Array): TrackTags | undefined {
  if (ascii(bytes, 0, 'PSF') && bytes.length >= 16) return psfTags(bytes);
  if (ascii(bytes, 0, 'SNES-SPC700 Sound File Data')) return spcTags(bytes);
  if (ascii(bytes, 0, 'Vgm ')) return vgmTags(bytes);
  if (ascii(bytes, 0, 'PSID') || ascii(bytes, 0, 'RSID')) return sidTags(bytes);
  if (ascii(bytes, 0, 'NESM\x1a')) {
    // A soundtrack file: its name is the game's.
    return compact({ game: field(bytes, 0x0e, 32), artist: field(bytes, 0x2e, 32), year: year(field(bytes, 0x4e, 32)), songs: bytes[6] });
  }
  if (ascii(bytes, 0, 'NSFE')) return nsfeTags(bytes);
  if (ascii(bytes, 0, 'GBS\x01')) {
    return compact({ game: field(bytes, 0x10, 32), artist: field(bytes, 0x30, 32), year: year(field(bytes, 0x50, 32)), songs: bytes[4] });
  }
  return mdxTags(bytes);
}

/** First four-digit year in a copyright or date field. */
function year(text: string | undefined): string | undefined {
  return text?.match(/\b(19[5-9]\d|20\d\d)\b/)?.[1];
}

function psfTags(bytes: Uint8Array): TrackTags | undefined {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const start = 16 + view.getUint32(4, true) + view.getUint32(8, true);
  if (start + 5 > bytes.length || !ascii(bytes, start, '[TAG]')) return undefined;
  const raw = bytes.subarray(start + 5, Math.min(bytes.length, start + 5 + 50_000));
  const utf8 = /(^|\n)utf8=/i.test(latin1(raw.subarray(0, 4096)));
  const text = utf8 ? decodeText(raw) : decodeText(raw, 'shift_jis');
  const values = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const at = line.indexOf('=');
    if (at <= 0) continue;
    const key = line.slice(0, at).trim().toLowerCase();
    const value = line.slice(at + 1).trim();
    // Repeated keys continue a multi-line value.
    values.set(key, values.has(key) ? `${values.get(key)} ${value}` : value);
  }
  return compact({
    title: clean(values.get('title')), artist: clean(values.get('artist')), game: clean(values.get('game')),
    year: year(values.get('year') ?? values.get('copyright')),
  });
}

function spcTags(bytes: Uint8Array): TrackTags | undefined {
  // ID666 is present when byte 0x23 is 26. Text and binary layouts share the first fields; the artist moves.
  if (bytes.length < 0x100 || bytes[0x23] !== 26) return undefined;
  const binary = isBinaryId666(bytes);
  return compact({
    title: field(bytes, 0x2e, 32), game: field(bytes, 0x4e, 32),
    artist: field(bytes, binary ? 0xb0 : 0xb1, 32), year: binary ? undefined : year(field(bytes, 0x9e, 11)),
  });
}

/** Text ID666 keeps the date and lengths as digits; binary ID666 stores numbers there. */
function isBinaryId666(bytes: Uint8Array): boolean {
  for (let i = 0xa9; i < 0xb1; i++) {
    const b = bytes[i];
    if (b !== 0 && (b < 0x30 || b > 0x39) && b !== 0x2f && b !== 0x2d) return true;
  }
  return false;
}

function vgmTags(bytes: Uint8Array): TrackTags | undefined {
  if (bytes.length < 0x18) return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const offset = view.getUint32(0x14, true);
  const at = offset ? 0x14 + offset : 0;
  if (!at || at + 12 > bytes.length || !ascii(bytes, at, 'Gd3 ')) return undefined;
  const length = view.getUint32(at + 8, true);
  const text = new TextDecoder('utf-16le').decode(bytes.subarray(at + 12, Math.min(bytes.length, at + 12 + length)));
  // Track (English, Japanese), game, system, author, date, ripper, notes.
  const [trackEn, trackJp, gameEn, gameJp, , , authorEn, authorJp, date] = text.split('\0');
  return compact({
    title: clean(trackEn) ?? clean(trackJp), game: clean(gameEn) ?? clean(gameJp),
    artist: clean(authorEn) ?? clean(authorJp), year: year(date),
  });
}

function sidTags(bytes: Uint8Array): TrackTags | undefined {
  if (bytes.length < 0x76) return undefined;
  return compact({
    title: field(bytes, 0x16, 32), artist: field(bytes, 0x36, 32), year: year(field(bytes, 0x56, 32)),
    songs: (bytes[0x0e] << 8) | bytes[0x0f],
  });
}

/** NSFE: chunks of [length, id, data]; INFO has no text, auth has title, artist, copyright, ripper; tlbl names songs. */
function nsfeTags(bytes: Uint8Array): TrackTags | undefined {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tags: TrackTags = {};
  let playlist: number[] | undefined;
  for (let at = 4; at + 8 <= bytes.length;) {
    const size = view.getUint32(at, true);
    const id = latin1(bytes.subarray(at + 4, at + 8));
    const data = bytes.subarray(at + 8, Math.min(bytes.length, at + 8 + size));
    if (id === 'NEND') break;
    const strings = () => {
      const out: string[] = [];
      for (let start = 0, i = 0; i <= data.length; i++) {
        if (i === data.length || data[i] === 0) {
          out.push(decodeText(data.subarray(start, i)));
          start = i + 1;
        }
      }
      return out;
    };
    if (id === 'INFO' && data.length > 8) tags.songs = data[8];
    else if (id === 'auth') {
      const [game, artist, copyright] = strings();
      tags.game = clean(game);
      tags.artist = clean(artist);
      tags.year = year(copyright);
    } else if (id === 'tlbl') tags.songTitles = strings().map((s) => clean(s) ?? '').slice(0, tags.songs ?? 256);
    else if (id === 'plst') playlist = [...data];
    at += 8 + size;
  }
  // A playlist reorders (and can skip) songs; players, Game Music Emu included, number the songs in its order.
  if (playlist?.length) {
    tags.songs = playlist.length;
    if (tags.songTitles) tags.songTitles = playlist.map((i) => tags.songTitles![i] ?? '');
  }
  return compact(tags);
}

/** MDX: a Shift-JIS title ended by CR LF EOF. */
function mdxTags(bytes: Uint8Array): TrackTags | undefined {
  for (let i = 0; i + 2 < Math.min(bytes.length, 1024); i++) {
    if (bytes[i] === 0x0d && bytes[i + 1] === 0x0a && bytes[i + 2] === 0x1a) {
      return i > 0 ? compact({ title: clean(decodeText(bytes.subarray(0, i), 'shift_jis')) }) : undefined;
    }
  }
  return undefined;
}

/** Display title of a song: its own name in a multi-song file, else the file's title. */
export function songTitle(tags: TrackTags | undefined, subsong = 0): string | undefined {
  return tags?.songTitles?.[subsong] || tags?.title;
}

/** The line under a title: game and artist, where known. */
export function tagLine(tags: TrackTags | undefined): string {
  return [tags?.game, tags?.artist].filter(Boolean).join(' · ');
}
