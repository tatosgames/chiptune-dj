/**
 * Musical key from the notes themselves (tracker patterns or MIDI events), no audio analysis.
 *
 * A pitch-class histogram (12 bins, weighted by how long each note lasts) is correlated with the 24 major and minor
 * key profiles; the best correlation wins. Keys are numbered 0..23: tonic pitch class (0 = C) for major keys,
 * 12 + tonic for minor keys. Compatibility follows the Camelot wheel used by DJ software (djay, Mixed In Key).
 */

export type Key = number;

export interface KeyResult {
  key: Key;
  /** Mean Pearson correlation with the winning profiles, -1..1. Below ~0.5 the key is a weak guess. */
  confidence: number;
}

// Three published key profiles, averaged: Albrecht & Shanahan (2013) weigh tonic and fifth almost equally, so on
// their own they mistake a tonic pedal for a dominant (E-heavy "At Doom's Gate" came out A minor); Krumhansl-Kessler
// (1982) and Temperley (1999) emphasise the tonic. The average picks E minor there and agrees with each elsewhere.
const PROFILES: [number[], number[]][] = [
  [[0.238, 0.006, 0.111, 0.006, 0.137, 0.094, 0.016, 0.214, 0.009, 0.080, 0.008, 0.081],
    [0.220, 0.006, 0.104, 0.123, 0.019, 0.103, 0.012, 0.214, 0.062, 0.022, 0.061, 0.052]],
  [[6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88],
    [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17]],
  [[5, 2, 3.5, 2, 4.5, 4, 2, 4.5, 2, 3.5, 1.5, 4],
    [5, 2, 3.5, 4.5, 2, 4, 2, 4.5, 3.5, 2, 1.5, 4]],
];

const NAMES = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];

function correlation(a: readonly number[], b: readonly number[]): number {
  const n = a.length;
  const ma = a.reduce((s, x) => s + x, 0) / n;
  const mb = b.reduce((s, x) => s + x, 0) / n;
  let num = 0;
  let da = 0;
  let db = 0;
  for (let i = 0; i < n; i++) {
    num += (a[i] - ma) * (b[i] - mb);
    da += (a[i] - ma) ** 2;
    db += (b[i] - mb) ** 2;
  }
  return da > 0 && db > 0 ? num / Math.sqrt(da * db) : 0;
}

/** Best-matching key for a pitch-class histogram, or undefined when there is not enough tonal material. */
export function detectKey(histogram: readonly number[]): KeyResult | undefined {
  const total = histogram.reduce((s, x) => s + x, 0);
  const used = histogram.filter((x) => x > total * 0.01).length;
  if (total <= 0 || used < 3) return undefined;
  let best: KeyResult = { key: 0, confidence: -2 };
  for (let tonic = 0; tonic < 12; tonic++) {
    // Rotate the histogram so the candidate tonic sits at index 0.
    const rotated = Array.from({ length: 12 }, (_, i) => histogram[(i + tonic) % 12]);
    let major = 0;
    let minor = 0;
    for (const [maj, min] of PROFILES) {
      major += correlation(rotated, maj) / PROFILES.length;
      minor += correlation(rotated, min) / PROFILES.length;
    }
    if (major > best.confidence) best = { key: tonic, confidence: major };
    if (minor > best.confidence) best = { key: 12 + tonic, confidence: minor };
  }
  return best;
}

export function keyName(key: Key): string {
  return `${NAMES[key % 12]}${key >= 12 ? 'm' : ''}`;
}

/** Camelot wheel position: number 1..12 and letter A (minor) or B (major). C major = 8B, A minor = 8A. */
export function camelot(key: Key): { number: number; letter: 'A' | 'B' } {
  const minor = key >= 12;
  const tonic = key % 12;
  // Major keys step by fifths from C = 8B; a minor key shares the number of its relative major (3 semitones up).
  const major = minor ? (tonic + 3) % 12 : tonic;
  const number = ((major * 7) % 12 + 7) % 12 + 1;
  return { number, letter: minor ? 'A' : 'B' };
}

export function camelotLabel(key: Key): string {
  const c = camelot(key);
  return `${c.number}${c.letter}`;
}

/**
 * How well two keys mix: 1 same key, 0.9 neighbours on the wheel (a fifth apart) or relative major/minor,
 * 0.6 diagonal moves and +2 energy boost, 0 otherwise (clashing notes when both play at once).
 */
export function keyCompatibility(a: Key | undefined, b: Key | undefined): number {
  if (a === undefined || b === undefined) return 0.5;
  const ca = camelot(a);
  const cb = camelot(b);
  const step = Math.min((ca.number - cb.number + 12) % 12, (cb.number - ca.number + 12) % 12);
  if (step === 0) return ca.letter === cb.letter ? 1 : 0.9;
  if (step === 1) return ca.letter === cb.letter ? 0.9 : 0.6;
  if (step === 2 && ca.letter === cb.letter) return 0.6;
  return 0;
}

/** Hue of a key on the Camelot wheel, the colour convention of harmonic-mixing tools; minor keys are a little darker. */
export function keyColor(key: Key, alpha = 1): string {
  const c = camelot(key);
  const hue = Math.round(((c.number - 1) * 30 + 0) % 360);
  // Light enough for dark text on every hue (blue and violet are the darkest at equal lightness).
  const light = (c.letter === 'B' ? 72 : 62) + (hue >= 210 && hue <= 300 ? 8 : 0);
  return `hsla(${hue}, ${c.letter === 'B' ? 85 : 70}%, ${light}%, ${alpha})`;
}

/** Accumulates weighted notes per instrument, then drops percussion-like instruments before detecting the key. */
export class PitchHistogram {
  private perSource = new Map<number, { bins: number[]; pitches: Set<number>; hits: number }>();

  add(source: number, pitch: number, weight: number): void {
    if (!Number.isFinite(pitch) || pitch < 0 || weight <= 0) return;
    let s = this.perSource.get(source);
    if (!s) this.perSource.set(source, s = { bins: new Array(12).fill(0), pitches: new Set(), hits: 0 });
    s.bins[Math.round(pitch) % 12] += weight;
    s.pitches.add(Math.round(pitch));
    s.hits++;
  }

  /** Sums the sources; one that plays a single pitch many times (a drum sample) carries no key information. */
  bins(): number[] {
    const out = new Array(12).fill(0);
    for (const s of this.perSource.values()) {
      if (s.hits >= 8 && s.pitches.size <= 1) continue;
      for (let i = 0; i < 12; i++) out[i] += s.bins[i];
    }
    return out;
  }

  detect(): KeyResult | undefined {
    return detectKey(this.bins());
  }
}
