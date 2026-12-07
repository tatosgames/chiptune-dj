import { describe, expect, it } from 'vitest';
import { camelot, camelotLabel, detectKey, keyCompatibility, keyName, PitchHistogram } from '../src/dj/key';
import { chooseTransition, resolveTransition, swapMasks } from '../src/dj/transitions';

const C = 0, E = 4, G = 7, A = 9;
const MINOR = 12;

/** Histogram of a scale with its tonic triad emphasised. */
function scale(tonic: number, minor: boolean): number[] {
  const steps = minor ? [0, 2, 3, 5, 7, 8, 10] : [0, 2, 4, 5, 7, 9, 11];
  const triad = minor ? [0, 3, 7] : [0, 4, 7];
  const h = new Array(12).fill(0);
  for (const s of steps) h[(tonic + s) % 12] += 2;
  for (const s of triad) h[(tonic + s) % 12] += 3;
  h[tonic] += 2;
  return h;
}

describe('key detection', () => {
  it('finds every major and minor key from its scale', () => {
    for (let t = 0; t < 12; t++) {
      expect(detectKey(scale(t, false))?.key).toBe(t);
      expect(detectKey(scale(t, true))?.key).toBe(MINOR + t);
    }
  });

  it('reads a tonic pedal as the tonic, not the dominant (the At Doom’s Gate histogram)', () => {
    expect(keyName(detectKey([19, 19, 15, 10, 194, 8, 6, 15, 1, 66, 27, 23])!.key)).toBe('Em');
  });

  it('needs at least three pitch classes', () => {
    expect(detectKey([5, 0, 0, 0, 0, 0, 0, 5, 0, 0, 0, 0])).toBeUndefined();
    expect(detectKey(new Array(12).fill(0))).toBeUndefined();
  });

  it('ignores an instrument that hits one pitch over and over (a drum sample)', () => {
    const h = new PitchHistogram();
    scale(A, true).forEach((w, pc) => w && h.add(1, 48 + pc, w));
    for (let i = 0; i < 64; i++) h.add(2, 61, 4); // C# kick, would pull the key away
    expect(h.detect()?.key).toBe(MINOR + A);
  });
});

describe('Camelot wheel', () => {
  it('numbers keys like DJ software', () => {
    expect(camelotLabel(C)).toBe('8B');
    expect(camelotLabel(MINOR + A)).toBe('8A');
    expect(camelotLabel(G)).toBe('9B');
    expect(camelotLabel(MINOR + E)).toBe('9A');
    expect(camelot(5)).toEqual({ number: 7, letter: 'B' }); // F
  });

  it('rates harmonic moves', () => {
    expect(keyCompatibility(C, C)).toBe(1);
    expect(keyCompatibility(C, G)).toBe(0.9); // 8B -> 9B
    expect(keyCompatibility(C, MINOR + A)).toBe(0.9); // relative minor
    expect(keyCompatibility(C, 2)).toBe(0.6); // D, 10B: +2
    expect(keyCompatibility(C, 6)).toBe(0); // F#, opposite side
    expect(keyCompatibility(undefined, C)).toBe(0.5);
  });
});

describe('transitions', () => {
  const base = { matched: true, keyCompatibility: 1, channels: true };

  it('auto picks from the energy at both ends', () => {
    expect(chooseTransition({ ...base, outroEnergy: 0.2, introEnergy: 0.2 })).toBe('fade');
    expect(chooseTransition({ ...base, outroEnergy: 0.8, introEnergy: 0.2 })).toBe('filter');
    expect(chooseTransition({ ...base, outroEnergy: 0.2, introEnergy: 0.8 })).toBe('swap');
    expect(chooseTransition({ ...base, outroEnergy: 0.8, introEnergy: 0.8 })).toBe('swap');
    expect(chooseTransition({ ...base, keyCompatibility: 0.6, outroEnergy: 0.8, introEnergy: 0.8 })).toBe('cut');
  });

  it('avoids long overlaps when tempo or key clash', () => {
    expect(chooseTransition({ ...base, matched: false, outroEnergy: 0.8, introEnergy: 0.2 })).toBe('echo');
    expect(chooseTransition({ ...base, matched: false, introEnergy: 0.8 })).toBe('cut');
    expect(chooseTransition({ ...base, keyCompatibility: 0, outroEnergy: 0.2, introEnergy: 0.2 })).toBe('filter');
  });

  it('falls back to a fade where a fixed choice cannot work', () => {
    expect(resolveTransition('swap', { ...base, channels: false })).toBe('fade');
    expect(resolveTransition('echo', { ...base, fadeOnly: true })).toBe('fade');
    expect(resolveTransition('cut', base)).toBe('cut');
  });

  it('swaps channels gradually and ends with the incoming deck fully open', () => {
    const masks = swapMasks(4, 6, 4);
    expect(masks).toHaveLength(4);
    expect(masks[0].outMuted.filter(Boolean)).toHaveLength(1);
    expect(masks[0].inMuted.filter((m) => !m).length).toBeGreaterThan(0);
    expect(masks[3].outMuted.every(Boolean)).toBe(true);
    expect(masks[3].inMuted.some(Boolean)).toBe(false);
    // Never fewer channels sounding than at either end: a single incoming channel enters at the first step.
    const one = swapMasks(6, 1, 6);
    expect(one[0].inMuted).toEqual([false]);
    expect(one[0].outMuted.filter(Boolean)).toHaveLength(1);
  });
});
