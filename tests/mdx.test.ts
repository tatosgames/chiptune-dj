import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ConsoleEngine } from '../src/audio/console-engine';
import { consoleDecoder, consoleFormat, mdxPdxName } from '../src/audio/console-format';
import { isMdx } from '../src/formats/registry';
import { writeTestMdx } from './fixtures/mdx';

const module = new WebAssembly.Module(readFileSync(new URL('../public/console/mdx.wasm', import.meta.url)));
const rms = (a: Float32Array[]) => { let s = 0, n = 0; for (const b of a) for (const v of b) { s += v * v; n++; } return Math.sqrt(s / n); };

function play(engine: ConsoleEngine, seconds: number, onBlock?: (i: number) => void) {
  const blocks: Float32Array[] = [];
  for (let i = 0; i < Math.ceil((seconds * 48000) / 128); i++) { onBlock?.(i); blocks.push(Float32Array.from(engine.render(128).left)); }
  return blocks;
}

describe('MDX (mdxmini)', () => {
  const { mdx, pdx } = writeTestMdx();

  it('detects MDX and reads the PDX name', () => {
    expect(isMdx(mdx)).toBe(true);
    expect(consoleFormat(mdx, 'mdx')).toBe('MDX');
    expect(consoleDecoder('MDX')).toBe('mdx');
    expect(mdxPdxName(mdx)).toBe('TEST.PDX');
    expect(mdxPdxName(writeTestMdx('drums').mdx)).toBe('drums.pdx');
    expect(isMdx(new Uint8Array(64))).toBe(false);
  });

  it('plays FM and ADPCM, with the PDX matched case-insensitively', () => {
    const e = new ConsoleEngine(module, 'MDX', 'test', { 'test.pdx': pdx.slice().buffer });
    const meta = e.load(mdx, 48000);
    expect(meta.channels).toBe(9);
    expect(meta.waves?.slice(0, 2)).toEqual(['fm', 'fm']);
    expect(meta.waves?.[8]).toBe('sample');
    expect(meta.durationMs).toBeGreaterThan(1000);
    let fmNote = -1;
    let pcmLevel = 0;
    const out = play(e, 1, () => { const c = e.info().channel; if (c[0].volume > 0) fmNote = c[0].note; pcmLevel = Math.max(pcmLevel, c[8].volume); });
    expect(rms(out)).toBeGreaterThan(0.005);
    expect(fmNote).toBeGreaterThanOrEqual(48); // C-4 upwards, 0-based from C-0
    expect(pcmLevel).toBeGreaterThan(0);
    e.dispose();
  });

  it('mutes FM and ADPCM tracks and seeks', () => {
    const e = new ConsoleEngine(module, 'MDX', 'test', { 'TEST.PDX': pdx.slice().buffer });
    e.load(mdx, 48000);
    const both = rms(play(e, 0.5));
    e.setPosition(0, 0);
    e.setMute(8, true);
    const fmOnly = rms(play(e, 0.5));
    e.setPosition(0, 0);
    e.setMute(0, true);
    const none = rms(play(e, 0.5));
    expect(fmOnly).toBeLessThan(both * 0.5);
    expect(fmOnly).toBeGreaterThan(0.005);
    expect(none).toBeLessThan(fmOnly * 0.1);
    e.setMute(8, false);
    e.setMute(0, false);
    e.setPosition(0, 2);
    expect(e.info().timeMs).toBeGreaterThanOrEqual(1900);
    e.dispose();
  });

  it('plays slow tempos at every sample rate (the tick length once overflowed and crashed)', () => {
    for (const rate of [44100, 48000, 96000]) {
      const e = new ConsoleEngine(module, 'MDX', 'slow');
      e.load(writeTestMdx('TEST.PDX', { tempo: 40 }).mdx, rate);
      let sum = 0;
      for (let i = 0; i < (rate * 3) / 128; i++) for (const v of e.render(128).left) sum += v * v;
      expect(sum, String(rate)).toBeGreaterThan(0);
      e.dispose();
    }
  });

  it('ends a track whose loop has no duration instead of hanging', () => {
    const e = new ConsoleEngine(module, 'MDX', 'loop');
    // 0xf1 with a negative offset jumps back onto itself: a loop that never lets time pass.
    const meta = e.load(writeTestMdx('TEST.PDX', { fmTrack: [0xff, 200, 0xf1, 0xff, 0xfd] }).mdx, 48000);
    expect(meta.durationMs).toBeGreaterThan(0);
    play(e, 0.2);
    e.dispose();
  });

  it('refuses a PDX entry that points past the file without allocating its declared size', () => {
    const bad = pdx.slice();
    new DataView(bad.buffer).setUint32(4, 60 * 1024 * 1024);
    const e = new ConsoleEngine(module, 'MDX', 'bad', { 'TEST.PDX': bad.buffer });
    e.load(mdx, 48000);
    expect(e.memoryBytes).toBeLessThan(8 * 1024 * 1024);
    expect(rms(play(e, 0.5))).toBeGreaterThan(0.005); // the FM part still plays
    e.dispose();
  });

  it('still plays the FM part without its PDX', () => {
    const e = new ConsoleEngine(module, 'MDX', 'test');
    e.load(mdx, 48000);
    expect(rms(play(e, 0.5))).toBeGreaterThan(0.005);
    e.dispose();
  });
});

describe('companion files', () => {
  it('loads the PDX bank an MDX song names, and skips it when missing', async () => {
    const { resolveCompanions } = await import('../src/library/psf-companions');
    const { mdx, pdx } = writeTestMdx();
    const asked: string[] = [];
    const found = await resolveCompanions(mdx.slice().buffer, async (path) => { asked.push(path); return pdx.slice().buffer; });
    expect(asked).toEqual(['TEST.PDX']);
    expect(Object.keys(found)).toEqual(['TEST.PDX']);
    expect(await resolveCompanions(mdx.slice().buffer, async () => undefined)).toEqual({});
  });

  it('follows PSF _lib tags and requires them', async () => {
    const { resolveCompanions } = await import('../src/library/psf-companions');
    const psf = (tag: string) => {
      const text = new TextEncoder().encode(`[TAG]${tag}`);
      const bytes = new Uint8Array(16 + text.length);
      bytes.set([0x50, 0x53, 0x46, 0x22]);
      bytes.set(text, 16);
      return bytes.buffer;
    };
    const found = await resolveCompanions(psf('_lib=game.gsflib\n'), async (path) => path === 'game.gsflib' ? psf('') : undefined);
    expect(Object.keys(found)).toEqual(['game.gsflib']);
    await expect(resolveCompanions(psf('_lib=missing.gsflib\n'), async () => undefined)).rejects.toThrow(/missing\.gsflib/);
  });
});
