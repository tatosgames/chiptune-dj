const SUBSONG_KEY = 'chiptune-dj.subsongs';
const LOUDNESS_KEY = 'chiptune-dj.loudness';
const limits = { subsongs: 500, loudness: 2000 };

export function rememberMeasurement(cache: Map<string, number>, kind: keyof typeof limits, key: string, value: number): void {
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > limits[kind]) cache.delete(cache.keys().next().value!);
}

/** Cache key of a track, including its selected subsong when there is one. */
export function trackKey(id: string, subsong?: number): string {
  return subsong === undefined ? id : `${id}#${subsong}`;
}

export function loadSubsongs(): Map<string, number> {
  return new Map(loadEntries(SUBSONG_KEY, (value) => Number.isInteger(value) && value >= 0 && value < 256).slice(-limits.subsongs));
}

export function saveSubsongs(values: Map<string, number>): void {
  saveEntries(SUBSONG_KEY, values, limits.subsongs);
}

export function loadLoudness(): Record<string, number> {
  return Object.fromEntries(loadEntries(LOUDNESS_KEY, (value) => value > -80 && value < 10).slice(-limits.loudness));
}

export function saveLoudness(values: Map<string, number> | Record<string, number>): void {
  saveEntries(LOUDNESS_KEY, values, limits.loudness);
}

function loadEntries(key: string, isValid: (value: number) => boolean): [string, number][] {
  try {
    const raw: unknown = JSON.parse(globalThis.localStorage?.getItem(key) ?? '{}');
    if (!raw || typeof raw !== 'object') return [];
    return Object.entries(raw).filter((entry): entry is [string, number] =>
      typeof entry[1] === 'number' && isValid(entry[1]));
  } catch {
    return [];
  }
}

function saveEntries(key: string, values: Map<string, number> | Record<string, number>, limit: number): void {
  try {
    const entries = values instanceof Map ? [...values] : Object.entries(values);
    globalThis.localStorage?.setItem(key, JSON.stringify(Object.fromEntries(entries.slice(-limit))));
  } catch {
    // The player still keeps its cached values for this session when storage is unavailable.
  }
}
