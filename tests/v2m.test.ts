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

  it('reports the real length at every sample rate', () => {
    for (const rate of [22050, 44100, 48000]) {
      const e = new ConsoleEngine(module, 'V2M', 'test');
      // The song's last note starts at about 240 s; the player's own length said 223 s at 48 kHz and 485 s at 22.05 kHz.
      const { durationMs } = e.load(song, rate);
      expect(durationMs, String(rate)).toBeGreaterThan(243_000);
      expect(durationMs, String(rate)).toBeLessThan(249_000);
      e.dispose();
    }
  });

  it('seeks to the place it reports', () => {
    const level = (e: ConsoleEngine) => rms(play(e, 2));
    const straight = new ConsoleEngine(module, 'V2M', 'test');
    straight.load(song, 48000);
    play(straight, 40);
    const seeked = new ConsoleEngine(module, 'V2M', 'test');
    seeked.load(song, 48000);
    seeked.setPosition(4, 0);
    const a = level(straight);
    const b = level(seeked);
    expect(Math.abs(a - b) / a).toBeLessThan(0.1);
    straight.dispose();
    seeked.dispose();
  });

  it('survives a corrupted time signature (it once never returned)', () => {
    const bad = song.slice();
    bad[20] = 0x7f;
    const e = new ConsoleEngine(module, 'V2M', 'bad');
    try {
      e.load(bad, 48000);
      play(e, 1);
    } catch {
      // Refusing the file is fine; hanging is not.
    }
    e.dispose();
  });
});
