/** How Game Music Emu tracks start and end: the song a file names first, and the fade after its length. */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ConsoleEngine } from '../src/audio/console-engine';

const read = (path: string) => new Uint8Array(readFileSync(new URL(path, import.meta.url)));
const module = new WebAssembly.Module(read('../public/console/gme.wasm'));
const song = (file: string) => read(`../public/song/${file.split('/').map(encodeURIComponent).join('/')}`);
const nsf = song('nsf/NES - Super Mario Bros - BPM ND.nsf');
const gbs = song('gbs/GBY - Super Mario Land - BPM ND.gbs');
const spc = song('spc/SNS - Madden NFL 96 - BPM ND.spc');

function rms(engine: ConsoleEngine, seconds: number): number {
  let sum = 0;
  let n = 0;
  for (let i = 0; i < Math.round((seconds * 48000) / 128); i++) {
    const { left, right } = engine.render(128);
    for (let j = 0; j < left.length; j++) { sum += left[j] * left[j] + right[j] * right[j]; n += 2; }
  }
  return Math.sqrt(sum / Math.max(1, n));
}

describe('Game Music Emu endings', () => {
  it('fades a song with no stated length instead of cutting it', () => {
    const e = new ConsoleEngine(module, 'NSF', '');
    // Two and a half minutes by Game Music Emu's rule, then eight seconds of fade.
    expect(e.load(nsf, 48000).durationMs).toBe(158000);
    e.setPosition(0, 148);
    const before = rms(e, 2);
    expect(before).toBeGreaterThan(0.01);
    const levels = [rms(e, 2), rms(e, 2), rms(e, 2), rms(e, 1.9)];
    for (let i = 1; i < levels.length; i++) expect(levels[i]).toBeLessThan(levels[i - 1]);
    expect(levels[3]).toBeLessThan(before * 0.3);
    expect(e.ended).toBe(false);
    rms(e, 0.2);
    expect(e.ended).toBe(true);
    e.dispose();
  });

  it('plays the fade a file states after its length, in the song\'s own time', () => {
    const e = new ConsoleEngine(module, 'SPC', '');
    // ID666 tags: 114 seconds, then 1.1 seconds of fade.
    expect(e.load(spc, 48000).durationMs).toBe(115100);
    e.setPosition(0, 113);
    const before = rms(e, 0.9);
    expect(rms(e, 0.6)).toBeGreaterThan(before * 0.3);
    expect(rms(e, 0.5)).toBeLessThan(before * 0.3);
    // At half speed the fade starts at the same place in the song, twice as far in the audio.
    e.setTempoRelative(2);
    e.setPosition(0, 113);
    const slow = rms(e, 1.8);
    expect(slow).toBeGreaterThan(before * 0.6);
    expect(rms(e, 2.2 - 0.2)).toBeLessThan(slow * 0.6);
    e.dispose();
  });

  it('starts with the song the file names', () => {
    for (const [format, bytes, at] of [['NSF', nsf, 7], ['GBS', gbs, 5]] as const) {
      const first = new ConsoleEngine(module, format, '');
      const meta = first.load(bytes, 48000);
      expect(meta.subsong).toBe(bytes[at] - 1);
      expect(meta.subsongs).toBeGreaterThan(2);
      const third = bytes.slice();
      third[at] = 3;
      const e = new ConsoleEngine(module, format, '');
      expect(e.load(third, 48000).subsong).toBe(2);
      // The same sound as choosing that song by hand.
      const chosen = new ConsoleEngine(module, format, '', undefined, 2);
      chosen.load(bytes, 48000);
      for (let i = 0; i < 100; i++) expect(Array.from(e.render(128).left)).toEqual(Array.from(chosen.render(128).left));
      // A start song past the end of the file falls back to the first.
      const broken = bytes.slice();
      broken[at] = 250;
      const fallback = new ConsoleEngine(module, format, '');
      expect(fallback.load(broken, 48000).subsong).toBe(0);
      for (const engine of [first, e, chosen, fallback]) engine.dispose();
    }
  });
});
