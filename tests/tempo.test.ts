import { describe, expect, it } from 'vitest';
import { crossfadeGains, distanceToTempoRange, exitOrder, matchTempo, perceivedBpm, rowsPerSecond, secondsForRows } from '../src/dj/tempo';

describe('tempo math', () => {
  it('speed 6 at 125 BPM is 125 perceived BPM (4 rows per beat)', () => {
    expect(rowsPerSecond(125, 6)).toBeCloseTo(8.333, 3);
    expect(perceivedBpm(125, 6)).toBeCloseTo(125, 6);
    expect(perceivedBpm(125, 3)).toBeCloseTo(250, 6);
  });

  it('a 64-row pattern at 125/6 lasts 7.68 s, longer when slowed down', () => {
    expect(secondsForRows(64, 125, 6)).toBeCloseTo(7.68, 3);
    expect(secondsForRows(64, 125, 6, 1.1)).toBeCloseTo(8.448, 3);
  });

  it('matches close tempos with a tick factor that equalises the row rate', () => {
    const a = rowsPerSecond(125, 6);
    const b = rowsPerSecond(131, 6);
    const m = matchTempo(a, b);
    expect(m.matched).toBe(true);
    expect(m.ratio).toBe(1);
    expect(b / m.factor).toBeCloseTo(a, 6);
  });

  it('uses double or half time when it is the closer match', () => {
    const m = matchTempo(rowsPerSecond(125, 6), rowsPerSecond(125, 3));
    expect(m.matched).toBe(true);
    expect(m.ratio).toBe(2);
    expect(m.factor).toBeCloseTo(1, 6);
  });

  it('refuses stretches above the limit and falls back to a plain fade', () => {
    const m = matchTempo(rowsPerSecond(125, 6), rowsPerSecond(150, 6), 0.12);
    expect(m).toEqual({ factor: 1, matched: false, ratio: 1 });
    expect(matchTempo(0, 5).matched).toBe(false);
  });

  it('keeps logarithmic proximity when selecting a playback ratio', () => {
    expect(matchTempo(100, 138, 0.5)).toEqual({ factor: 1.38, matched: true, ratio: 1 });
  });

  it.each([{ min: 55, max: 60 }, { min: 115, max: 122 }, { min: 240, max: 248 }])(
    'matches a target inside or at the boundary of $min–$max BPM', (range) => {
      expect(distanceToTempoRange(120, range)).toBe(0);
    },
  );

  it('keeps the scoring formula of each caller at fractional boundaries', () => {
    const range = { min: 121, max: 121 };
    expect(distanceToTempoRange(120, range)).toBe(Math.abs(121 / 120 - 1));
    expect(distanceToTempoRange(120, range, (candidate, target) => Math.abs(candidate - target) / target)).toBe(1 / 120);
  });

  it('equal-power crossfade keeps constant power', () => {
    for (const t of [0, 0.25, 0.5, 0.75, 1]) {
      const g = crossfadeGains(t);
      expect(g.out ** 2 + g.in ** 2).toBeCloseTo(1, 6);
    }
    expect(crossfadeGains(0)).toEqual({ out: 1, in: 0 });
  });

  it('exit order leaves the last N patterns for the mix but keeps the intro', () => {
    expect(exitOrder(20, 4)).toBe(16);
    expect(exitOrder(3, 4)).toBe(1);
    expect(exitOrder(1, 4)).toBe(0);
  });
});
