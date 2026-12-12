import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { analyzeConsoleTrack } from '../src/audio/console-analysis';
import type { MixerCommand, MixerEvent } from '../src/audio/protocol';
import { AudioAnalyzer } from '../src/dj/audio-analysis';

const RATE = 22050;

/** Noise bursts on every beat at `bpm`, the first at `firstMs`, every fourth one louder, between `fromS` and `toS`. */
function clicks(bpm: number, firstMs: number, seconds: number, level = (_s: number) => 1) {
  const left = new Float32Array(Math.round(seconds * RATE));
  const period = (60 / bpm) * RATE;
  let seed = 1;
  const noise = () => ((seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff) / 0x7fffffff) * 2 - 1;
  for (let k = 0, at = (firstMs / 1000) * RATE; at < left.length; k++, at += period) {
    const gain = (k % 4 === 0 ? 0.9 : 0.4) * level(at / RATE);
    for (let i = 0; i < 600 && at + i < left.length; i++) left[Math.round(at) + i] += noise() * gain * Math.exp(-i / 150);
  }
  return left;
}

function analyze(samples: Float32Array) {
  const analyzer = new AudioAnalyzer(RATE);
  for (let i = 0; i < samples.length; i += 128) {
    const block = samples.subarray(i, i + 128);
    analyzer.addAudio(block, block, block.length);
  }
  return analyzer.finish((samples.length / RATE) * 1000, 10);
}

const near = (value: number, target: number, tolerance: number) => Math.abs(value - target) <= tolerance;
/** Same tempo, or the same at half or double time (the Auto DJ matches those too). */
const sameTempo = (value: number, target: number) => [0.5, 1, 2].some((k) => Math.abs(value / (target * k) - 1) < 0.04);

describe('audio analysis', () => {
  it('finds the tempo, the beats and the bar of a click track', () => {
    const { beat } = analyze(clicks(128, 300, 60));
    expect(beat).toBeDefined();
    expect(beat!.bpm).toBeCloseTo(128, 0);
    const period = 60000 / 128;
    const phase = (ms: number, every: number) => ((ms - 300) % every + every) % every;
    expect(Math.min(phase(beat!.firstMs, period), period - phase(beat!.firstMs, period))).toBeLessThan(25);
    expect(Math.min(phase(beat!.downbeatMs, period * 4), period * 4 - phase(beat!.downbeatMs, period * 4))).toBeLessThan(25);
  });

  it('places the intro after a silent opening and the outro in a quieter tail', () => {
    // Silence, 8 s quiet intro, loud body, 20 s quiet outro, silence.
    const level = (s: number) => (s < 4 ? 0 : s < 12 ? 0.25 : s < 70 ? 1 : s < 90 ? 0.25 : 0);
    const analysis = analyze(clicks(120, 0, 96, level));
    expect(near(analysis.firstSoundMs, 4000, 300)).toBe(true);
    expect(near(analysis.intro.start.ms, 4000, 300)).toBe(true);
    expect(near(analysis.intro.endMs, 12000, 2100)).toBe(true);
    expect(near(analysis.outro.start.ms, 70000, 2100)).toBe(true);
    expect(near(analysis.lastSoundMs, 90000, 600)).toBe(true);
    expect(analysis.outroEnergy).toBeLessThan(0.6);
    // Console timeline: 10 s steps, rows in seconds.
    expect(analysis.steps[analysis.intro.start.step].order).toBe(0);
    expect(analysis.intro.start.row).toBeCloseTo(analysis.intro.start.ms / 1000, 3);
  });

  it('gives no beat grid for audio without a pulse', () => {
    const noise = new Float32Array(RATE * 30);
    let seed = 7;
    for (let i = 0; i < noise.length; i++) noise[i] = (((seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff) / 0x7fffffff) - 0.5) * 0.2;
    expect(analyze(noise).beat).toBeUndefined();
  });

  it('estimates roles from stable pitched notes and ignores vibrato and channels with an existing role', () => {
    const analyzer = new AudioAnalyzer(RATE, [null, null, null, 'drums', null]);
    const block = new Float32Array(128);
    for (let frame = 0; frame < 12 * RATE; frame += block.length) {
      const step = Math.floor(frame / (RATE / 4));
      const bass = 24 + [0, 3, 5, 7][step % 4];
      const sounding = frame % (RATE / 4) < RATE / 8;
      analyzer.addAudio(block, block, block.length);
      analyzer.addMeters([
        { volume: sounding ? 32 : 0, note: bass },
        { volume: 32, note: 24 + Math.floor(frame / (6 * block.length)) % 2 },
        { volume: 32, note: -1 },
        { volume: sounding ? 32 : 0, note: bass },
        { volume: 32, note: 24 },
      ], block.length);
    }

    const { roles, roleConfidence } = analyzer.finish(12000, 10);
    expect(roles).toEqual(['bass', null, null, null, null]);
    expect(roleConfidence?.[0]).toBeGreaterThan(0);
    expect(roleConfidence?.slice(1)).toEqual([0, 0, 0, 0]);
  });

  it.each([
    ['spc/SNS - Super Mario Kart - 21 Rainbow Road - ~146 BPM.spc', 146.5],
    ['spc/SNS - Super Mario Kart - 07 Mario Circuit - ~132 BPM.spc', 132],
    ['spc/SNS - Super Mario RPG - ~94 BPM.spc', 94.5],
    ['spc/SNS - DK Country 2 - 17 Stickerbrush - ~98 BPM.spc', 98.5],
  ])('measures %s near its reference tempo', (file, bpm) => {
    const data = readFileSync(new URL(`../public/song/${file.split('/').map(encodeURIComponent).join('/')}`, import.meta.url));
    const module = new WebAssembly.Module(readFileSync(new URL('../public/console/gme.wasm', import.meta.url)));
    const analysis = analyzeConsoleTrack({ module, format: 'SPC', data: Uint8Array.from(data).buffer });
    expect(analysis?.beat).toBeDefined();
    expect(sameTempo(analysis!.beat!.bpm, bpm)).toBe(true);
    expect(analysis!.outro.start.ms).toBeGreaterThan(analysis!.intro.start.ms);
  }, 30_000);

  it('starts a waiting deck on the beat grid of a console deck (worklet)', async () => {
    type TestWorklet = { process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean };
    let make: ((options: unknown) => TestWorklet) | undefined;
    let send: (cmd: MixerCommand) => void = () => {};
    const events: MixerEvent[] = [];
    let ready: () => void = () => {};
    const workletReady = new Promise<void>((resolve) => { ready = resolve; });
    vi.stubGlobal('sampleRate', 48000);
    vi.stubGlobal('currentTime', 0);
    vi.stubGlobal('AudioWorkletProcessor', class {
      port = {
        set onmessage(handler: (message: { data: MixerCommand }) => void) { send = (data) => handler({ data }); },
        postMessage(event: MixerEvent) {
          events.push(event);
          if (event.type === 'ready') ready();
        },
      };
    });
    vi.stubGlobal('registerProcessor', (_name: string, Constructor: new (options: unknown) => TestWorklet) => {
      make = (options) => new Constructor(options);
    });
    try {
      vi.resetModules();
      await import('../src/audio/dj-worklet');
      const { ConsoleEngine } = await import('../src/audio/console-engine');
      const retarget = vi.spyOn(ConsoleEngine.prototype, 'retarget');
      const xmp = new WebAssembly.Module(readFileSync(new URL('../public/xmp.wasm', import.meta.url)));
      const gme = new WebAssembly.Module(readFileSync(new URL('../public/console/gme.wasm', import.meta.url)));
      const worklet = make!({ processorOptions: { module: xmp } });
      await workletReady;
      const spc = readFileSync(new URL(`../public/song/spc/${encodeURIComponent('SNS - Super Mario Kart - 07 Mario Circuit - ~132 BPM.spc')}`, import.meta.url));
      for (const [deck, id] of [[0, 1], [0, 2], [1, 3]] as const) {
        send({ type: 'load', deck, id, data: Uint8Array.from(spc).buffer,
          console: { module: structuredClone(gme), format: 'SPC', decoder: 'gme' } });
      }
      expect(retarget).toHaveBeenCalledTimes(1);
      send({ type: 'play', deck: 0 });
      send({ type: 'play', deck: 1, syncTo: 0, quantize: 'beat', grid: { periodMs: 700, phaseMs: 100 } });
      const outputs = Array.from({ length: 2 }, () => [new Float32Array(128), new Float32Array(128)]);
      let startedAt = -1;
      for (let frame = 0; frame < 48000 && startedAt < 0; frame += 128) {
        Object.assign(globalThis, { currentTime: frame / 48000 });
        worklet.process([], outputs);
        const started = events.find((e) => e.type === 'started' && e.deck === 1);
        if (started && started.type === 'started') startedAt = started.contextTime;
      }
      // Deck 0 starts at 0, so its first grid beat at or after the start is 100 ms (its 0 ms beat had already passed).
      expect(startedAt).toBeGreaterThan(0.095);
      expect(startedAt).toBeLessThan(0.106);
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  });
});
