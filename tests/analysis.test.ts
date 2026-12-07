import { describe, expect, it } from 'vitest';
import { analyzePatterns, planTransition, shouldTriggerMix, type PatternSource } from '../src/dj/analysis';

type Ev = [number, number, number, number, number, number];
const ROWS = 16;
const CH = 4;

/**
 * Builds a module from a per-order description: `density` notes per row (0..4 channels from channel 0),
 * optional silent rows at the start, and optional effects on the last row.
 */
function song(orders: { density: number; silentRows?: number; fx?: [number, number]; fxRow?: number }[], opts: Partial<PatternSource> = {}): PatternSource {
  const events = new Map<string, Ev>();
  orders.forEach((o, pat) => {
    for (let r = 0; r < ROWS; r++) {
      for (let ch = 0; ch < CH; ch++) {
        const note = r >= (o.silentRows ?? 0) && ch < o.density && r % 2 === 0 ? 49 : 0;
        const fx = o.fx && r === (o.fxRow ?? ROWS - 1) && ch === 0 ? o.fx : [0, 0];
        events.set(`${pat}:${r}:${ch}`, [note, note ? 1 : 0, fx[0], fx[1], 0, 0]);
      }
    }
  });
  return {
    length: orders.length, channels: CH, numPatterns: orders.length, entryOrder: 0, initialSpeed: 6, initialBpm: 125,
    orderPattern: (o) => o, patternRows: () => ROWS,
    event: (p, r, c) => events.get(`${p}:${r}:${c}`) ?? [0, 0, 0, 0, 0, 0],
    ...opts,
  };
}

const ROW_MS = (6 * 2500) / 125; // 120 ms

describe('track analysis', () => {
  it('walks the song in play order and finds the loop', () => {
    const a = analyzePatterns(song([
      { density: 1 }, { density: 2 }, { density: 4 }, { density: 4 }, { density: 4, fx: [0x0b, 2] }, { density: 4 },
    ]));
    expect(a.steps.map((s) => s.order)).toEqual([0, 1, 2, 3, 4]); // order 5 is never played
    expect(a.loopsTo).toBe(2);
    expect(a.durationMs).toBeCloseTo(5 * ROWS * ROW_MS, 6);
  });

  it('starts the intro on the beat of the first note, after silent rows', () => {
    const a = analyzePatterns(song([{ density: 1, silentRows: 10 }, { density: 2 }, { density: 4 }, { density: 4 }]));
    expect(a.intro.start).toMatchObject({ step: 0, row: 8 });
    expect(a.intro.start.ms).toBeCloseTo(8 * ROW_MS, 6);
    expect(a.intro.endMs).toBeGreaterThan(a.intro.start.ms);
    expect(a.intro.endMs).toBeLessThanOrEqual(a.steps[2].startMs);
  });

  it('ends the outro at the last sound, before trailing silence', () => {
    const a = analyzePatterns(song([{ density: 4 }, { density: 4 }, { density: 4 }, { density: 2 }, { density: 0 }, { density: 0 }]));
    expect(a.loopsTo).toBe(-1);
    expect(a.outro.endMs).toBeCloseTo(3 * ROWS * ROW_MS + 15 * ROW_MS, 6);
    expect(a.outro.start.step).toBe(3); // the quieter last musical step
  });

  it('a song dense until the loop gets its last two steps as outro', () => {
    const a = analyzePatterns(song([{ density: 4 }, { density: 4 }, { density: 4 }, { density: 4 }, { density: 4, fx: [0x0b, 0] }]));
    expect(a.loopsTo).toBe(0);
    expect(a.outro.start.step).toBe(3);
    expect(a.outro.endMs).toBeCloseTo(a.durationMs, 6);
  });

  it('follows speed changes and pattern breaks', () => {
    const a = analyzePatterns(song([
      { density: 2, fx: [0x0f, 3], fxRow: 0 }, // speed 3 from row 0: rows last 60 ms
      { density: 2, fx: [0x0d, 0x08], fxRow: 3 }, // break after row 3 to row 8 of the next order
      { density: 2 },
    ]));
    expect(a.steps[0].durationMs).toBeCloseTo(ROWS * 60, 6);
    expect(a.steps[1].endRow).toBe(4);
    expect(a.steps[2].startRow).toBe(8);
    expect(a.steps[2].durationMs).toBeCloseTo(8 * 60, 6);
  });

  it('a closing note alone in the last step does not make a whole outro', () => {
    const src = song([{ density: 4 }, { density: 4 }, { density: 4 }, { density: 4 }, { density: 4 }, { density: 1, silentRows: 14 }]);
    const a = analyzePatterns(src);
    expect(a.outro.start.step).toBeLessThan(5);
    expect(a.outro.endMs - a.outro.start.ms).toBeGreaterThan(ROWS * ROW_MS * 0.75);
  });

});

describe('transition plan', () => {
  const outgoing = () => analyzePatterns(song([{ density: 4 }, { density: 4 }, { density: 4 }, { density: 2 }, { density: 0 }]));
  const incoming = (intro: number) => analyzePatterns(song([
    ...Array.from({ length: intro }, () => ({ density: 1 })), { density: 4 }, { density: 4 }, { density: 4 }, { density: 4 },
  ]));
  const PAT = (ROWS * ROW_MS) / 1000;

  it('uses the shorter section when the outro is long enough', () => {
    const a = analyzePatterns(song([{ density: 4 }, { density: 4 }, { density: 4 }, { density: 2 }, { density: 2 }, { density: 0 }]));
    const p = planTransition(a, incoming(1), 1, 1, 1, 60);
    expect(p.seconds).toBeCloseTo(PAT, 6);
    expect(p.extendOrder).toBe(-1);
  });

  it('loops the last musical pattern when the incoming intro is longer than the outro', () => {
    const a = outgoing();
    const p = planTransition(a, incoming(3), 1, 1, 1, 60);
    const outro = (a.outro.endMs - a.outro.start.ms) / 1000;
    expect(p.seconds).toBeGreaterThan(outro);
    expect(p.seconds).toBeLessThanOrEqual(outro + PAT + 1e-6);
    expect(p.extendOrder).toBe(3);
  });

  it('triggers one step before the outro', () => {
    const a = outgoing();
    expect([0, 1, 2, 3, 4].filter((order) => shouldTriggerMix(a, order))).toEqual([2, 3, 4]);
  });

  it('clamps the crossfade and uses the maximum when both sections are empty', () => {
    const a = outgoing();
    expect(planTransition(a, incoming(1), 1, 1, 10, 30).seconds).toBe(10);
    expect(planTransition(a, incoming(1), 1, 1, 0.1, 0.2).seconds).toBe(0.2);
    expect(planTransition(a, undefined, 0, 1, 2, 30).seconds).toBe(30);
  });
});
