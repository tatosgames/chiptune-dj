import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import type { MixerCommand, MixerEvent } from '../src/audio/protocol';
import { XmpEngine } from '../src/audio/xmp-engine';

const wasm = new WebAssembly.Module(readFileSync(new URL('../public/xmp.wasm', import.meta.url)));
/** Four M.K. MOD patterns with a generated looping waveform. */
function makeModule(): Uint8Array {
  const patternCount = 4;
  const sampleLength = 32;
  const sampleOffset = 1084 + 1024 * patternCount;
  const data = Buffer.alloc(sampleOffset + sampleLength);
  data.write('Generated test module', 0, 'ascii');
  data.writeUInt16BE(sampleLength / 2, 42);
  data[45] = 48;
  data.writeUInt16BE(sampleLength / 2, 48);
  data[950] = patternCount;
  data.write('M.K.', 1080, 'ascii');
  for (let pattern = 0; pattern < patternCount; pattern++) {
    data[952 + pattern] = pattern;
    for (let row = 0; row < 64; row += 8) {
      const offset = 1084 + pattern * 1024 + row * 16;
      data.writeUInt16BE(428, offset);
      data[offset + 2] = 0x10;
    }
  }
  for (let i = 0; i < sampleLength; i++) {
    data.writeInt8(Math.round(Math.sin(i * 2 * Math.PI / sampleLength) * 112), sampleOffset + i);
  }
  return data;
}
const RATE = 48000;

function rms(a: Float32Array): number {
  let s = 0;
  for (const v of a) s += v * v;
  return Math.sqrt(s / a.length);
}

/** Renders roughly `seconds` of audio in 128-frame blocks, like an AudioWorklet does. */
function play(e: XmpEngine, seconds: number, onBlock?: () => void): number {
  let energy = 0;
  const blocks = Math.ceil((seconds * RATE) / 128);
  for (let i = 0; i < blocks; i++) {
    const { left } = e.render(128);
    energy += rms(left);
    onBlock?.();
  }
  return energy / blocks;
}

describe('XmpEngine (libxmp WASM)', () => {
  it('loads a MOD and reports metadata', async () => {
    const e = await XmpEngine.create(wasm);
    const meta = e.load(makeModule(), RATE);
    expect(meta.channels).toBe(4);
    expect(meta.length).toBeGreaterThan(0);
    expect(meta.orderRows.length).toBe(meta.length);
    expect(meta.format).toBe('Fast Tracker M.K.');
    expect(meta.durationMs).toBeGreaterThan(10_000);
  });

  it('restart rewinds to the start with fresh state, as after loading (used after the loudness meter)', async () => {
    const e = await XmpEngine.create(wasm);
    e.load(makeModule(), RATE);
    const fresh = Array.from(e.render(2048).left);
    e.setPosition(2);
    e.setTempoRelative(1.5);
    for (let i = 0; i < 40; i++) e.render(1024);
    e.restart();
    expect(e.info()).toMatchObject({ pos: 0, row: 0 });
    expect(Array.from(e.render(2048).left)).toEqual(fresh);
  });

  it('renders non-silent audio and advances rows', async () => {
    const e = await XmpEngine.create(wasm);
    e.load(makeModule(), RATE);
    const energy = play(e, 4);
    expect(energy).toBeGreaterThan(0.01);
    const info = e.info();
    expect(info.timeMs).toBeGreaterThan(3000);
    expect(info.bpm).toBeGreaterThan(0);
  });

  it('muting every channel silences output, unmuting restores it', async () => {
    const e = await XmpEngine.create(wasm);
    const meta = e.load(makeModule(), RATE);
    play(e, 1);
    for (let c = 0; c < meta.channels; c++) e.setMute(c, true);
    play(e, 0.2); // let voices that were already sounding pass
    expect(play(e, 1)).toBeLessThan(1e-4);
    for (let c = 0; c < meta.channels; c++) e.setMute(c, false);
    expect(play(e, 2)).toBeGreaterThan(0.005);
  });

  it('jumping on the last tick of a pattern lands on row 0 of the target order', async () => {
    const e = await XmpEngine.create(wasm);
    const meta = e.load(makeModule(), RATE);
    const target = Math.min(3, meta.length - 1);
    let jumped = false;
    let landed: { pos: number; row: number } | null = null;
    play(e, 20, () => {
      const i = e.info();
      if (!jumped && i.pos === 0 && i.row === i.numRows - 1 && i.frame === i.speed - 1) {
        e.setPosition(target);
        jumped = true;
      } else if (jumped && !landed && i.frame === 0) {
        // libxmp reports the new order at once but finishes the current tick first: the next row heard is the target's row 0.
        landed = { pos: i.pos, row: i.row };
      }
    });
    expect(jumped).toBe(true);
    expect(landed).toEqual({ pos: target, row: 0 });
  });

  it('relative tempo factor changes playback speed', async () => {
    const normal = await XmpEngine.create(wasm);
    normal.load(makeModule(), RATE);
    play(normal, 5);
    const slow = await XmpEngine.create(wasm);
    slow.load(makeModule(), RATE);
    slow.setTempoRelative(1.25);
    play(slow, 5);
    const ratio = normal.info().timeMs / slow.info().timeMs;
    expect(ratio).toBeGreaterThan(1.15);
    expect(ratio).toBeLessThan(1.35);
  });

  it('seeks to an exact row on a freshly loaded deck and can restart that same order', async () => {
    const e = await XmpEngine.create(wasm);
    e.load(makeModule(), RATE);
    e.setPosition(2, 16);
    const { left } = e.render(128);
    expect(e.info()).toMatchObject({ pos: 2, row: 16, frame: 0 });
    expect(rms(left)).toBeGreaterThan(0.01);

    e.setPosition(2);
    play(e, 0.03);
    expect(e.info()).toMatchObject({ pos: 2, row: 0 });
  });

  it('handles a beat-quantized jump when a tracker effect starts the next pattern early', async () => {
    type TestWorklet = {
      process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean;
    };
    type WorkletOptions = { processorOptions: { module: WebAssembly.Module } };
    let makeWorklet: ((options: WorkletOptions) => TestWorklet) | undefined;
    let send: (cmd: MixerCommand) => void = () => {};
    const events: MixerEvent[] = [];
    let ready: () => void = () => {};
    const workletReady = new Promise<void>((resolve) => { ready = resolve; });
    vi.stubGlobal('sampleRate', RATE);
    vi.stubGlobal('currentTime', 0);
    vi.stubGlobal('AudioWorkletProcessor', class {
      port = {
        set onmessage(handler: (message: { data: MixerCommand }) => void) {
          send = (data) => handler({ data });
        },
        postMessage(event: MixerEvent) {
          events.push(event);
          if (event.type === 'ready') ready();
        },
      };
    });
    vi.stubGlobal('registerProcessor', (_name: string, Constructor: new (options: WorkletOptions) => TestWorklet) => {
      makeWorklet = (options) => new Constructor(options);
    });
    try {
      await import('../src/audio/dj-worklet');
      const worklet = makeWorklet!({ processorOptions: { module: wasm } });
      await workletReady;
      const module = makeModule();
      module.set([0x0d, 0x05], 1084 + 6); // D05: break to row 5 of the next order after the first row.
      send({ type: 'load', deck: 0, id: 1, data: Uint8Array.from(module).buffer });
      send({ type: 'play', deck: 0 });
      const outputs = Array.from({ length: 2 }, () => [new Float32Array(128), new Float32Array(128)]);
      worklet.process([], outputs);
      send({ type: 'jump', deck: 0, order: 3, quantize: 'beat' });
      for (let frame = 128; frame < RATE / 4; frame += 128) {
        Object.assign(globalThis, { currentTime: frame / RATE });
        worklet.process([], outputs);
      }
      expect(events).toContainEqual(expect.objectContaining({ type: 'pattern', deck: 0, pos: 3 }));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('two decks run independently', async () => {
    const a = await XmpEngine.create(wasm);
    const b = await XmpEngine.create(wasm);
    a.load(makeModule(), RATE);
    b.load(makeModule(), RATE);
    play(a, 2);
    expect(a.info().timeMs).toBeGreaterThan(1500);
    expect(b.info().timeMs).toBe(0);
  });

  it('rejects data that is not a module', async () => {
    const e = await XmpEngine.create(wasm);
    expect(() => e.load(new Uint8Array(2048).fill(7), RATE)).toThrow();
  });
});
