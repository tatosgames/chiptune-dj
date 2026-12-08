import { describe, expect, it } from 'vitest';
import { BeatTracker, LOOP_MAX_SECONDS, LOOP_SEAM_FRAMES, TimeLoop, loopSeconds } from '../src/audio/time-loop';

const RATE = 48000;

/** Plays `frames` frames through the loop in 32-frame chunks from a sine engine; returns output and engine frames used. */
function run(loop: TimeLoop, frames: number, engine: { t: number }, hz = 220, release?: number) {
  const out: number[] = [];
  const outL = new Float32Array(32), outR = new Float32Array(32);
  for (let done = 0; done < frames; done += 32) {
    if (release !== undefined && done === release) loop.release();
    const engL = new Float32Array(32), engR = new Float32Array(32);
    if (loop.needsEngine) {
      for (let i = 0; i < 32; i++) engL[i] = engR[i] = Math.sin((2 * Math.PI * hz * engine.t++) / RATE);
    }
    loop.process(engL, engR, outL, outR, 32);
    out.push(...outL);
  }
  return out;
}

describe('TimeLoop', () => {
  it('repeats the first pass exactly and stops pulling the engine', () => {
    const length = 4800;
    const loop = new TimeLoop(length);
    const engine = { t: 0 };
    const out = run(loop, length * 4, engine);
    expect(engine.t).toBe(length + LOOP_SEAM_FRAMES);
    expect(loop.repeating).toBe(true);
    // Past the seam, every pass is identical to the previous one.
    for (let i = LOOP_SEAM_FRAMES; i < length; i += 37) {
      expect(out[length * 2 + i]).toBeCloseTo(out[length + i], 6);
      expect(out[length * 3 + i]).toBeCloseTo(out[length + i], 6);
    }
  });

  it('has no jumps at the wrap, the switch to replay or the release', () => {
    const loop = new TimeLoop(4801); // not a whole number of sine periods: the seam must hide the mismatch
    const engine = { t: 0 };
    const out = run(loop, 32 * 480, engine, 220, 32 * 440);
    let maxStep = 0;
    for (let i = 1; i < out.length; i++) maxStep = Math.max(maxStep, Math.abs(out[i] - out[i - 1]));
    // A 220 Hz sine moves at most 2πf/rate ≈ 0.029 per frame; a click would be far larger.
    expect(maxStep).toBeLessThan(0.06);
    expect(loop.done).toBe(true);
  });

  it('releasing before the first pass ends just keeps the engine', () => {
    const loop = new TimeLoop(48000);
    const engine = { t: 0 };
    run(loop, 3200, engine);
    loop.release();
    expect(loop.done).toBe(true);
  });
});

describe('BeatTracker', () => {
  it('finds the beat of a click track', () => {
    const tracker = new BeatTracker(RATE);
    const beat = 60 / 100;
    const left = new Float32Array(128), right = new Float32Array(128);
    for (let t = 0; t < RATE * 10; t += 128) {
      for (let i = 0; i < 128; i++) {
        const phase = ((t + i) / RATE) % beat;
        left[i] = right[i] = phase < 0.03 ? Math.sin((t + i) * 0.3) * 0.8 : 0.001 * Math.sin((t + i) * 0.01);
      }
      tracker.add(left, right, 128);
    }
    expect(tracker.beatSeconds()).toBeCloseTo(beat, 1);
  });

  it('returns 0 without enough audio', () => {
    expect(new BeatTracker(RATE).beatSeconds()).toBe(0);
  });
});

describe('loopSeconds', () => {
  it('uses two bars, or fewer beats when that would be too long', () => {
    expect(loopSeconds(0.5)).toBeCloseTo(4);
    expect(loopSeconds(3)).toBeCloseTo(12);
    expect(loopSeconds(0)).toBe(4);
    expect(loopSeconds(10)).toBeLessThanOrEqual(LOOP_MAX_SECONDS);
  });
});
