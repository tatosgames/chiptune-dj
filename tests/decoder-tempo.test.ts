/**
 * Beatmatching for the decoders that pace a sequence themselves (arcade VGM logs, V2M, MDX): a deck's tempo factor
 * stretches the time between the song's events and leaves pitch alone, and positions stay in the song's own time.
 */
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { ConsoleEngine } from '../src/audio/console-engine';
import { writeTestMdx } from './fixtures/mdx';

const read = (path: string) => new Uint8Array(readFileSync(new URL(path, import.meta.url)));
const module = (name: string) => new WebAssembly.Module(read(`../public/console/${name}.wasm`));

/** When each combination of sounding notes is first heard, in seconds of audio from now. */
function firstHeard(engine: ConsoleEngine, seconds: number): Map<string, number> {
  const seen = new Map<string, number>();
  for (let block = 0; block < (seconds * 48000) / 128; block++) {
    engine.render(128);
    const now = engine.info().channel.map((c) => (c.volume > 0 ? (c.note >= 0 ? c.note : 'on') : 'off')).join(',');
    if (!seen.has(now)) seen.set(now, (block * 128) / 48000);
  }
  return seen;
}

function median(values: number[]): number {
  return [...values].sort((a, b) => a - b)[values.length >> 1];
}

const { mdx, pdx } = writeTestMdx();
const cases: [string, () => ConsoleEngine, Uint8Array, number][] = [
  ['arcade VGM', () => new ConsoleEngine(module('arcade'), 'VGM', ''),
    new Uint8Array(gunzipSync(read(`../public/song/vgz/${encodeURIComponent('ARC - AP Batrider - 02 Zero Cop - BPM ND.vgz')}`))), 8],
  ['V2M', () => new ConsoleEngine(module('v2m'), 'V2M', ''), read('./fixtures/test.v2m'), 8],
  ['MDX', () => new ConsoleEngine(module('mdx'), 'MDX', '', { 'TEST.PDX': pdx.slice().buffer }), mdx, 4],
];

describe.each(cases)('%s tempo', (_name, create, bytes, seconds) => {
  it('stretches the time between events, at the same pitches', () => {
    const e = create();
    const meta = e.load(bytes, 48000);
    expect(meta.capabilities).toMatchObject({ tempo: true });
    const own = firstHeard(e, seconds);
    expect(own.size).toBeGreaterThan(3);
    for (const factor of [2, 0.5, 1.06]) {
      e.setPosition(0);
      e.setTempoRelative(factor);
      const other = firstHeard(e, seconds * factor);
      const ratios = [...own].filter(([chord, at]) => at > 0.5 && other.has(chord)).map(([chord, at]) => other.get(chord)! / at);
      expect(ratios.length).toBeGreaterThanOrEqual(2);
      // Within one meter reading (128 frames) of the exact factor.
      expect(median(ratios) / factor).toBeCloseTo(1, 1);
      // Song time runs at 1/factor of the audio.
      expect(e.info().timeMs / (seconds * 1000)).toBeCloseTo(1, 1);
    }
    e.dispose();
  });

  it('seeks in the song\'s own time while slowed down', () => {
    const e = create();
    e.load(bytes, 48000);
    const own = firstHeard(e, seconds);
    const from = Math.floor(seconds / 2);
    e.setTempoRelative(2);
    e.setPosition(0, from);
    expect(e.info().timeMs).toBe(from * 1000);
    const slow = firstHeard(e, (seconds - from) * 2);
    const ratios = [...own].filter(([chord, at]) => at > from + 0.3 && slow.has(chord) && slow.get(chord)! > 0.3)
      .map(([chord, at]) => slow.get(chord)! / (at - from));
    if (ratios.length >= 2) expect(median(ratios) / 2).toBeCloseTo(1, 1);
    e.dispose();
  });

  it('plays the same samples as before once the tempo is back', () => {
    const a = create(), b = create();
    a.load(bytes, 48000);
    b.load(bytes, 48000);
    b.setTempoRelative(1.3);
    b.setTempoRelative(1);
    for (let i = 0; i < 200; i++) expect(Array.from(b.render(128).left)).toEqual(Array.from(a.render(128).left));
    a.dispose();
    b.dispose();
  });
});
