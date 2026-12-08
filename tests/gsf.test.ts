import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ConsoleEngine } from '../src/audio/console-engine';
import { detectFormat } from '../src/formats/registry';
import { writeTestGsf } from './fixtures/gsf';

const module = new WebAssembly.Module(readFileSync(new URL('../public/console/gsf.wasm', import.meta.url)));

function play(engine: ConsoleEngine, seconds: number) {
  let sum = 0;
  let n = 0;
  const seen = engine.info().channel.map(() => ({ level: 0, notes: new Set<number>() }));
  for (let i = 0; i < Math.ceil((seconds * 48000) / 128); i++) {
    const { left, right } = engine.render(128);
    for (let j = 0; j < left.length; j++) { sum += left[j] * left[j] + right[j] * right[j]; n += 2; }
    engine.info().channel.forEach((c, v) => {
      seen[v].level = Math.max(seen[v].level, c.volume);
      if (c.volume > 0 && c.note >= 0) seen[v].notes.add(c.note);
    });
  }
  return { rms: Math.sqrt(sum / n), seen };
}

describe('GSF (Game Boy Advance)', () => {
  const gsf = writeTestGsf();

  it('shows the four Game Boy channels and the two sample channels, each with a level', () => {
    expect(detectFormat(gsf, 'gsf')?.id).toBe('GSF');
    const e = new ConsoleEngine(module, 'GSF', '');
    const meta = e.load(gsf, 48000);
    expect(meta).toMatchObject({ channels: 6, durationMs: 22000, capabilities: { mute: true, meters: true, grid: false, seek: true, instantSeek: false } });
    expect(meta.waves).toEqual(['square', 'square', 'wavetable', 'noise', 'sample', 'sample']);
    const { rms, seen } = play(e, 2);
    expect(rms).toBeGreaterThan(0.01);
    for (const voice of seen) expect(voice.level).toBeGreaterThan(0);
    // The pulse and wave channels are pitched; noise and samples are not.
    for (const v of [0, 1, 2]) expect(seen[v].notes.size).toBeGreaterThan(0);
    for (const v of [3, 4, 5]) expect(seen[v].notes.size).toBe(0);
    e.dispose();
  });

  it('mutes each channel on its own, and keeps the mutes through a restart', () => {
    const e = new ConsoleEngine(module, 'GSF', '');
    e.load(gsf, 48000);
    const full = play(e, 1).rms;
    for (let voice = 0; voice < 6; voice++) {
      e.setPosition(0);
      e.setMute(voice, true);
      const { rms, seen } = play(e, 1);
      expect(rms, `voice ${voice}`).toBeLessThan(full * 0.999);
      expect(seen[voice].level).toBe(0);
      for (let other = 0; other < 6; other++) if (other !== voice) expect(seen[other].level).toBeGreaterThan(0);
      e.setMute(voice, false);
    }
    for (let voice = 0; voice < 6; voice++) e.setMute(voice, true);
    e.setPosition(0); // the decoder rebuilds the emulated machine here
    expect(play(e, 1).rms).toBeLessThan(full * 0.01);
    for (let voice = 0; voice < 6; voice++) e.setMute(voice, false);
    expect(play(e, 0.5).rms).toBeGreaterThan(full * 0.5);
    e.dispose();
  });
});
