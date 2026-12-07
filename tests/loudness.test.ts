import { describe, expect, it } from 'vitest';
import { LoudnessMeter, TARGET_DB, trimGain } from '../src/audio/loudness';

const RATE = 48000;
function sine(seconds: number, amp: number, hz = 1000): Float32Array {
  return Float32Array.from({ length: seconds * RATE }, (_, i) => amp * Math.sin((2 * Math.PI * hz * i) / RATE));
}

describe('loudness meter', () => {
  it('reads a full-scale sine at -3 dB and scales with amplitude', () => {
    const m = new LoudnessMeter(RATE);
    const x = sine(2, 1);
    m.add(x, x);
    expect(m.db!).toBeCloseTo(-3, 0);
    const q = new LoudnessMeter(RATE);
    const y = sine(2, 0.1);
    q.add(y, y);
    expect(m.db! - q.db!).toBeCloseTo(20, 1);
  });

  it('ignores pauses, so a song with silences is not called quiet', () => {
    const loud = sine(2, 0.5);
    const a = new LoudnessMeter(RATE);
    a.add(loud, loud);
    const b = new LoudnessMeter(RATE);
    const gap = new Float32Array(RATE * 3);
    b.add(loud, loud);
    b.add(gap, gap);
    expect(b.db!).toBeCloseTo(a.db!, 1);
    expect(b.loudSeconds).toBeCloseTo(a.loudSeconds, 1);
  });

  it('weighs deep bass less than the midrange', () => {
    const lo = new LoudnessMeter(RATE);
    const hi = new LoudnessMeter(RATE);
    const b = sine(2, 0.5, 50);
    const t = sine(2, 0.5, 1000);
    lo.add(b, b);
    hi.add(t, t);
    expect(hi.db! - lo.db!).toBeGreaterThan(6);
  });

  it('reports nothing before any sound', () => {
    const m = new LoudnessMeter(RATE);
    const z = new Float32Array(RATE);
    m.add(z, z);
    expect(m.db).toBeNull();
  });

  it('turns a measurement into a bounded gain towards the target', () => {
    expect(trimGain(TARGET_DB)).toBeCloseTo(1, 9);
    expect(trimGain(TARGET_DB - 6)).toBeCloseTo(10 ** (6 / 20), 9);
    expect(trimGain(-80)).toBeCloseTo(10 ** (9 / 20), 9); // at most +9 dB
    expect(trimGain(0)).toBeCloseTo(10 ** (-12 / 20), 9); // at most -12 dB
  });
});
