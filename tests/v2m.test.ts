import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ConsoleEngine } from '../src/audio/console-engine';
import { consoleDecoder, consoleFormat } from '../src/audio/console-format';

const module = new WebAssembly.Module(readFileSync(new URL('../public/console/v2m.wasm', import.meta.url)));
const song = new Uint8Array(readFileSync(new URL('./fixtures/test.v2m', import.meta.url)));
const rms = (blocks: Float32Array[]) => { let s = 0, n = 0; for (const b of blocks) for (const v of b) { s += v * v; n++; } return Math.sqrt(s / n); };
function play(e: ConsoleEngine, seconds: number, each?: () => void) {
  const out: Float32Array[] = [];
  for (let i = 0; i < Math.ceil((seconds * 48000) / 128); i++) { out.push(Float32Array.from(e.render(128).left)); each?.(); }
  return out;
}

describe('V2M (webV2M)', () => {
  it('is detected by extension', () => {
    expect(consoleDecoder('V2M')).toBe('v2m');
    expect(consoleFormat(song, 'v2m')).toBe('V2M');
  });

  it('plays, meters, mutes and seeks', () => {
    const e = new ConsoleEngine(module, 'V2M', 'test');
    const meta = e.load(song, 48000);
    expect(meta.channels).toBe(16);
    expect(meta.durationMs).toBeGreaterThan(1000);
    const active = new Set<number>();
    const first = rms(play(e, 3, () => e.info().channel.forEach((c, i) => { if (c.volume > 0) active.add(i); })));
    expect(first).toBeGreaterThan(0.005);
    expect(active.size).toBeGreaterThan(0);
    e.setPosition(0, 0);
    for (const ch of active) e.setMute(ch, true);
    const muted = rms(play(e, 3));
    expect(muted).toBeLessThan(first * 0.3);
    for (let ch = 0; ch < 16; ch++) e.setMute(ch, false);
    e.setPosition(0, 2);
    expect(e.info().timeMs).toBeGreaterThanOrEqual(1900);
    e.dispose();
  });
});
