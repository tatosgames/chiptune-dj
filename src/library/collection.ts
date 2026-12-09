import { AppError } from '../errors';
import { DEFAULT_AUTODJ } from '../dj/player';
import { keyCompatibility } from '../dj/key';
import type { TempoRange } from './midi-tempo';

export interface CollectionTrack {
  id: string;
  name: string;
  ext: string;
  platform?: string;
  game?: string;
  artist?: string;
  discNumber?: number;
  trackNumber?: number;
  durationMs?: number;
  bpm?: TempoRange;
  /** Musical key 0..23 (src/dj/key.ts), from the notes of tracker and MIDI files. */
  key?: number;
  estimated?: boolean;
  playable: boolean;
  source: 'catalog' | 'set' | 'local' | 'online';
  page?: string;
  description?: string;
  ticket?: string;
  unavailable?: boolean;
}

export interface CollectionState {
  favorites: CollectionTrack[];
  queue: string[];
  /** Metadata for queue entries that can be fetched on demand. */
  queuedOnline?: CollectionTrack[];
  magicMix?: CollectionTrack[];
  /** Durations confirmed by the decoder for tracks under the library minimum. */
  shortTrackDurations?: Record<string, number>;
  /** File revisions associated with measurements for replaceable local files. */
  shortTrackRevisions?: Record<string, string>;
  /** Set when the user empties the queue, so an empty queue is not refilled with the whole collection on the next start. */
  queueCleared?: boolean;
}

export const EMPTY_COLLECTION_STATE: CollectionState = { favorites: [], queue: [] };
const FAVORITES_SCHEMA = 'chiptune-dj.favorites';
const FAVORITES_TEXT_VERSION = 'Chiptune DJ Favorites\t1';
const FAVORITES_TEXT_COLUMNS = [
  'Title', 'ID', 'Format', 'Source', 'Platform', 'Game', 'Artist', 'Page', 'Original path',
  'BPM min', 'BPM max', 'Estimated BPM', 'Disc', 'Track', 'Key',
];
const FAVORITES_TEXT_HEADER = FAVORITES_TEXT_COLUMNS.join('\t');
export const FAVORITES_MAX_BYTES = 1024 * 1024;
const FAVORITES_MAX_TRACKS = 5000;
const SOURCES = new Set(['catalog', 'set', 'local', 'online']);

export function isShortTrack(durationMs?: number): boolean {
  return typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs > 0 && durationMs < 20_000;
}

function normalize(text: string): string {
  return text.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase();
}

function tempoDistance(reference: number, range: TempoRange): number {
  // Compare the nearest value in the known range at half, same and double time.
  return Math.min(...[0.5, 1, 2].map((ratio) => {
    const target = reference * ratio;
    const candidate = Math.max(range.min, Math.min(range.max, target));
    return Math.abs(candidate / target - 1);
  }));
}

export function filterCollection(
  tracks: CollectionTrack[],
  options: { query: string; platforms: readonly string[]; formatsWithoutPlatform?: readonly string[]; bpm: number | null; key?: number | null },
): CollectionTrack[] {
  const words = normalize(options.query).trim().split(/\s+/).filter(Boolean);
  const platforms = new Set(options.platforms);
  const formats = new Set(options.formatsWithoutPlatform);
  const reference = options.bpm && Number.isFinite(options.bpm) && options.bpm > 0 ? options.bpm : null;
  const matching = tracks.flatMap((track) => {
    const platform = track.platform ?? 'UNK';
    const formatMatch = platform === 'UNK' && formats.has(track.ext.toUpperCase());
    if ((platforms.size || formats.size) && !platforms.has(platform) && !formatMatch) return [];
    const searchText = normalize([track.name, track.game, track.artist, track.description, track.platform, track.ext]
      .filter(Boolean).join(' '));
    if (!words.every((word) => searchText.includes(word))) return [];
    const distance = reference === null ? 0 : track.bpm ? tempoDistance(reference, track.bpm) : Infinity;
    if (distance > DEFAULT_AUTODJ.maxDeviation + Number.EPSILON) return [];
    // Matching songs, like djay: a harmonic key move is worth as much as a 12% tempo difference.
    const score = reference === null ? 0 : distance + (1 - keyCompatibility(options.key ?? undefined, track.key)) * DEFAULT_AUTODJ.maxDeviation;
    return [{ track, score }];
  });
  if (reference !== null) matching.sort((a, b) => a.score - b.score);
  return matching.map(({ track }) => track);
}

export function updateQueue(queue: readonly string[], selection: readonly string[], mode: 'append' | 'replace'): string[] {
  return [...new Set(mode === 'append' ? [...queue, ...selection] : selection)];
}

export function favoriteRecord(track: CollectionTrack): CollectionTrack {
  const { id, name, ext, source, playable, platform, game, artist, bpm, estimated, page, description } = track;
  const { discNumber, trackNumber, key, durationMs } = track;
  return {
    id, name, ext, source, playable, platform, game, artist, bpm, estimated, page, description, discNumber, trackNumber, key,
    ...(durationMs === undefined ? {} : { durationMs }),
  };
}

export function exportFavorites(tracks: CollectionTrack[]): string {
  const rows = tracks.map((track) => [
    track.name, track.id, track.ext, track.source, track.platform, track.game, track.artist, track.page, track.description,
    track.bpm?.min, track.bpm?.max, track.estimated ? 'yes' : undefined, track.discNumber, track.trackNumber, track.key,
  ].map(escapeFavoriteField).join('\t'));
  return [FAVORITES_TEXT_VERSION, FAVORITES_TEXT_HEADER, ...rows, ''].join('\n');
}

export function parseFavorites(contents: string): CollectionTrack[] {
  const text = contents.replace(/^\uFEFF/, '').trimStart();
  const records = text.startsWith('{') ? readLegacyFavorites(text) : readTextFavorites(text);
  const items = new Map<string, CollectionTrack>();
  for (const item of records) {
    if (!item || typeof item.id !== 'string' || typeof item.name !== 'string' || typeof item.ext !== 'string' ||
      typeof item.source !== 'string' || !SOURCES.has(item.source) || !item.name.trim() ||
      item.id.length > 1024 || item.name.length > 1024 || !/^[a-z0-9]{0,16}$/i.test(item.ext) ||
      !/^(?:(?:chiptune|catalog):[A-Za-z0-9_-]+|(?:local|set):.+)$/.test(item.id)) {
      throw new AppError('CORRUPT_FILE', 'The favorites file references an invalid track');
    }
    const bpm = item.bpm;
    items.set(item.id, {
      id: item.id, name: item.name, ext: item.ext, source: item.source, playable: false,
      platform: optionalText(item.platform, 12), game: optionalText(item.game), artist: optionalText(item.artist),
      bpm: bpm && Number.isFinite(bpm.min) && Number.isFinite(bpm.max) && bpm.min > 0 && bpm.max >= bpm.min
        ? { min: bpm.min, max: bpm.max } : undefined,
      estimated: item.estimated === true,
      key: optionalTrackOrdinal(item.key, 23),
      page: item.id.startsWith('chiptune:') ? chiptunePage(item.id.slice(9)) : item.source === 'catalog'
        ? optionalText(item.page, 2048) : undefined,
      description: optionalText(item.description, 2048),
      discNumber: optionalTrackOrdinal(item.discNumber, 99),
      trackNumber: optionalTrackOrdinal(item.trackNumber, 999),
    });
  }
  return [...items.values()];
}

function escapeFavoriteField(value: string | number | undefined): string {
  return String(value ?? '').replace(/\\/g, '\\\\').replace(/\t/g, '\\t').replace(/\r/g, '\\r').replace(/\n/g, '\\n');
}

const FAVORITES_FIELD_ESCAPES = { '\\': '\\', t: '\t', r: '\r', n: '\n' } as const;

function readTextFavorites(text: string): Partial<CollectionTrack>[] {
  const [version, columns, ...rows] = text.split(/\r\n?|\n/).filter((line) => line.trim());
  if (version !== FAVORITES_TEXT_VERSION || columns !== FAVORITES_TEXT_HEADER || rows.length > FAVORITES_MAX_TRACKS) {
    throw new AppError('CORRUPT_FILE', 'This file is not a compatible favorites list');
  }
  return rows.map((row) => {
    const fields = row.split('\t').map((field) =>
      field.replace(/\\([\\trn])/g, (_, escape: keyof typeof FAVORITES_FIELD_ESCAPES) => FAVORITES_FIELD_ESCAPES[escape]));
    if (fields.length < 4 || fields.length > FAVORITES_TEXT_COLUMNS.length) {
      throw new AppError('CORRUPT_FILE', 'The favorites file references an invalid track');
    }
    const [name, id, ext, source, platform, game, artist, page, description, bpmMin, bpmMax, estimated, disc, track, key] = fields;
    return {
      name, id, ext, source: source as CollectionTrack['source'],
      platform: platform || undefined, game: game || undefined, artist: artist || undefined,
      page: page || undefined, description: description || undefined,
      bpm: bpmMin && bpmMax ? { min: Number(bpmMin), max: Number(bpmMax) } : undefined,
      estimated: estimated === 'yes', discNumber: disc ? Number(disc) : undefined,
      trackNumber: track ? Number(track) : undefined, key: key ? Number(key) : undefined,
    };
  });
}

function readLegacyFavorites(text: string): Partial<CollectionTrack>[] {
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new AppError('CORRUPT_FILE', 'This file is not a compatible favorites list');
  }
  if (json?.schema !== FAVORITES_SCHEMA || json.version !== 1 || !Array.isArray(json.items) ||
      json.items.length > FAVORITES_MAX_TRACKS) {
    throw new AppError('CORRUPT_FILE', 'This file is not a compatible favorites list');
  }
  return json.items;
}

function optionalText(value: unknown, limit = 512): string | undefined {
  return typeof value === 'string' ? value.slice(0, limit) : undefined;
}

function optionalTrackOrdinal(value: unknown, limit: number): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= limit ? value : undefined;
}

export function chiptunePage(rawId: string): string {
  return `https://chiptune.app/?play=${encodeURIComponent(rawId)}`;
}
