/**
 * Audio analyses of console tracks (src/dj/audio-analysis.ts) by track, kept across sessions: rendering a track to
 * measure it takes from a second to half a minute. Shared by the decks and the library preview.
 */
import type { TrackAnalysis } from './analysis';

/** `.3`: gain note profiles and role confidence from the meters used during the same render. */
const KEY = 'chiptune-dj.audio-analysis.3';
const OLD_KEYS = ['chiptune-dj.audio-analysis', 'chiptune-dj.audio-analysis.2'];
/** Oldest analyses are dropped past this many tracks (each is a few kilobytes). */
const MAX = 150;

let analyses: Map<string, TrackAnalysis> | null = null;
let pending: ReturnType<typeof setTimeout> | undefined;

function load(): Map<string, TrackAnalysis> {
  try {
    for (const key of OLD_KEYS) globalThis.localStorage?.removeItem(key);
    const raw = JSON.parse(globalThis.localStorage?.getItem(KEY) ?? '[]') as unknown;
    if (!Array.isArray(raw)) return new Map();
    return new Map(raw.filter((entry): entry is [string, TrackAnalysis] =>
      Array.isArray(entry) && typeof entry[0] === 'string' && !!entry[1] && Array.isArray(entry[1].steps) && !!entry[1].intro && !!entry[1].outro).slice(-MAX));
  } catch {
    return new Map();
  }
}

/** The stored analysis of a track (its id, plus `#song` for a chosen song of a multi-song file). */
export function audioAnalysis(key: string): TrackAnalysis | undefined {
  analyses ??= load();
  return analyses.get(key);
}

export function rememberAudioAnalysis(key: string, analysis: TrackAnalysis): void {
  analyses ??= load();
  analyses.delete(key);
  analyses.set(key, analysis);
  while (analyses.size > MAX) analyses.delete(analyses.keys().next().value!);
  if (pending !== undefined) return;
  pending = setTimeout(flush, 1000);
  globalThis.window?.addEventListener('pagehide', flush);
  globalThis.document?.addEventListener('visibilitychange', flushIfHidden);
}

function flushIfHidden(): void {
  if (document.hidden) flush();
}

function flush(): void {
  if (pending === undefined || !analyses) return;
  clearTimeout(pending);
  pending = undefined;
  globalThis.window?.removeEventListener('pagehide', flush);
  globalThis.document?.removeEventListener('visibilitychange', flushIfHidden);
  try {
    globalThis.localStorage?.setItem(KEY, JSON.stringify([...analyses]));
  } catch {
    // No storage: the analyses are kept for this session only.
  }
}
