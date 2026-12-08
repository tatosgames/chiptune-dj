import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ConsoleEngine } from '../src/audio/console-engine';
import { detectFormat } from '../src/formats/registry';
import { AppError } from '../src/errors';
import { threeSongs } from './fixtures/sid';

const module = new WebAssembly.Module(readFileSync(new URL('../public/console/sid.wasm', import.meta.url)));

function play(engine: ConsoleEngine, seconds: number) {
  let sum = 0;
  let n = 0;
  for (let i = 0; i < Math.ceil((seconds * 48000) / 128); i++) {
    const { left } = engine.render(128);
    for (const v of left) { sum += v * v; n++; }
  }
  return Math.sqrt(sum / n);
}

describe('SID (libsidplayfp)', () => {
  const sid = threeSongs();

  it('lists the songs and plays the default one with its voice metered', () => {
    expect(detectFormat(sid, 'sid')?.id).toBe('SID');
    const e = new ConsoleEngine(module, 'SID', '');
    const meta = e.load(sid, 48000);
    expect(meta).toMatchObject({ subsongs: 3, subsong: 0, channels: 3, capabilities: { mute: true, meters: true, grid: false } });
    const base = play(e, 0.5);
    expect(base).toBeGreaterThan(0.01);
    expect(e.info().channel[0]).toMatchObject({ note: 48 }); // C4, 0-based from C-0
    expect(e.info().channel[0].volume).toBeGreaterThan(0);
    e.setMute(0, true);
    play(e, 0.1);
    // The 6581 keeps a small DC offset: compare with the voice playing.
    expect(play(e, 0.3)).toBeLessThan(base * 0.1);
    e.dispose();
  });

  it('plays another song of the file', () => {
    const e = new ConsoleEngine(module, 'SID', '', undefined, 2);
    const meta = e.load(sid, 48000);
    expect(meta).toMatchObject({ subsongs: 3, subsong: 2 });
    play(e, 0.3);
    expect(e.info().channel[0].note).toBe(57); // A4
    e.dispose();
  });

  it('seeks by running the tune: the sound at a position is the sound of having played up to it', () => {
    for (const rate of [48000, 96000]) {
      const played = new ConsoleEngine(module, 'SID', '');
      const jumped = new ConsoleEngine(module, 'SID', '');
      expect(played.load(sid, rate).capabilities).toMatchObject({ seek: true, instantSeek: false });
      jumped.load(sid, rate);
      // 3 seconds, a whole number of render calls at both rates.
      for (let i = 0; i < (3 * rate) / 128; i++) played.render(128);
      jumped.setPosition(0, 5);
      jumped.setPosition(0, 3); // backwards: starts over
      for (let i = 0; i < 50; i++) {
        const a = played.render(128), b = jumped.render(128);
        expect(Array.from(b.left)).toEqual(Array.from(a.left));
        expect(Array.from(b.right)).toEqual(Array.from(a.right));
      }
      // The start image puts the tune back at its first sample.
      const fresh = new ConsoleEngine(module, 'SID', '');
      fresh.load(sid, rate);
      jumped.setPosition(0);
      expect(Array.from(jumped.render(128).left)).toEqual(Array.from(fresh.render(128).left));
      for (const e of [played, jumped, fresh]) e.dispose();
    }
  });

  it('reports a broken tune as an app error (C++ exceptions once left the decoder)', () => {
    const truncated = new ConsoleEngine(module, 'SID', '');
    expect(() => truncated.load(sid.slice(0, 0x7c), 48000)).toThrow(AppError);
    truncated.dispose();
    // An illegal opcode (JAM) where the init routine starts.
    const jam = sid.slice();
    jam[0x7c] = 0x02;
    const e = new ConsoleEngine(module, 'SID', '');
    expect(() => {
      e.load(jam, 48000);
      play(e, 0.5);
    }).toThrow(AppError);
    e.dispose();
  });
});
