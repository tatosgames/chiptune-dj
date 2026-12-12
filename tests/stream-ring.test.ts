/**
 * Decoders rendered ahead in a Web Worker (src/audio/stream-producer.ts, src/audio/stream-engine.ts): what the deck
 * plays from the ring must be, sample for sample, what the same decoder gives on the audio thread, across loads,
 * jumps and read sizes that do not line up with the ring's blocks. Producer and reader run in one Node thread here,
 * talking over a real MessageChannel and a SharedArrayBuffer.
 */
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import { ConsoleEngine } from '../src/audio/console-engine';
import { GRID_CAPABILITIES } from '../src/audio/deck-engine';
import { openTrack, type Opened } from '../src/audio/engine-open';
import type { EngineImage } from '../src/audio/engine-image';
import type { MixerCommand, MixerEvent } from '../src/audio/protocol';
import { StreamEngine } from '../src/audio/stream-engine';
import { StreamProducer, type PortLike, type StreamCommand } from '../src/audio/stream-producer';
import {
  BLOCK, C_READ, C_RESTARTABLE, C_WAITING, C_WRITE, M_ENDED, M_EPOCH, M_HEAD, META_INTS, createRing, filled, ringViews,
} from '../src/audio/stream-ring';
import { detectFormat, rendersAhead } from '../src/formats/registry';

const RATE = 48000;
const publicDir = new URL('../public/', import.meta.url);
const read = (path: string) => new Uint8Array(readFileSync(new URL(path, publicDir)));
const song = (file: string) => read(`song/${file.split('/').map(encodeURIComponent).join('/')}`);

const usf = {
  decoder: 'usf',
  module: new WebAssembly.Module(read('console/usf.wasm')),
  format: 'MINIUSF',
  data: song('miniusf/N64 - Super Mario 64 - 02 Title Theme - BPM ND.miniusf'),
  companions: { 'NUS-NSME-USA.usflib': song('miniusf/NUS-NSME-USA.usflib').slice().buffer },
} satisfies Track;
const vgm = {
  decoder: 'gme',
  module: new WebAssembly.Module(read('console/gme.wasm')),
  format: 'VGZ',
  data: new Uint8Array(gunzipSync(song('vgz/GEN - Sonic 1 - 02 Green Hill Zone - ~150 BPM.vgz'))),
  companions: undefined,
} satisfies Track;
const gsf = {
  decoder: 'gsf',
  module: new WebAssembly.Module(read('console/gsf.wasm')),
  format: 'MINIGSF',
  data: song('minigsf/GBA - MK Super Circuit - 02 Title - BPM ND.minigsf'),
  companions: { 'AGB-AMKE-USA.gsflib': song('minigsf/AGB-AMKE-USA.gsflib').slice().buffer },
} satisfies Track;
const vrc7 = {
  decoder: 'gme',
  module: new WebAssembly.Module(read('console/gme.wasm')),
  format: 'NSFE',
  data: song('nsfe/NES - The Coffee Zone - BPM ND.nsfe'),
  companions: undefined,
} satisfies Track;
interface Track {
  decoder: 'gme' | 'gsf' | 'usf';
  module: WebAssembly.Module;
  format: string;
  data: Uint8Array;
  companions?: Record<string, ArrayBuffer>;
}

function open(track: Track, seekMs?: number): Promise<Opened> {
  return openTrack({
    engine: 'console', module: track.module, format: track.format, data: track.data.slice().buffer,
    companions: track.companions && Object.fromEntries(Object.entries(track.companions).map(([k, v]) => [k, v.slice(0)])),
    rate: RATE, seekMs,
  });
}

const cloneImage = (image: EngineImage): EngineImage => ({ memory: image.memory.slice(0), state: structuredClone(image.state) });

/** The reference: the same image played on one decoder instance, as the audio thread did before. */
function direct(track: Track, image: EngineImage, frames: number, setup?: (engine: ConsoleEngine) => void): Float32Array {
  const engine = new ConsoleEngine(track.module, track.format);
  engine.adopt(cloneImage(image));
  engine.stepAdoption(Infinity);
  setup?.(engine);
  const out = new Float32Array(frames * 2);
  for (let done = 0; done < frames; done += BLOCK) {
    const { left, right } = engine.render(BLOCK);
    for (let i = 0; i < BLOCK && done + i < frames; i++) {
      out[(done + i) * 2] = left[i];
      out[(done + i) * 2 + 1] = right[i];
    }
  }
  return out;
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 1));

function streamed(track: Track) {
  const ring = createRing(RATE);
  const channel = new MessageChannel();
  const producer = new StreamProducer(ring, channel.port2 as unknown as PortLike, RATE);
  const engine = new StreamEngine(ring, channel.port1 as unknown as MessagePort, RATE);
  const { control } = ringViews(ring);
  let loads = 0;
  const settle = async () => {
    for (let i = 0; !engine.stepAdoption(); i++) {
      if (i > 20000) throw new Error('The producer never filled the ring');
      await tick();
    }
  };
  return {
    engine,
    ring,
    settle,
    /** A load as the mixer makes it: the worker opens the track, the deck starts it. */
    async load() {
      const id = ++loads;
      const meta = producer.open(id, {
        decoder: track.decoder, module: track.module, format: track.format, data: track.data.slice().buffer, rate: RATE,
        companions: track.companions && Object.fromEntries(Object.entries(track.companions).map(([k, v]) => [k, v.slice(0)])),
      });
      // The worklet lets the deck's previous track go before it starts the new one, which the worker opened already.
      engine.dispose();
      engine.prepare(meta);
      engine.begin(id);
      await settle();
      return meta;
    },
    /** A jump worked out in another worker (Mixer.seekInWorker). */
    async adopt(opened: Opened) {
      engine.adopt(cloneImage(opened.image), true);
      await settle();
    },
    /** Reads `frames` in calls of changing sizes, waiting for the producer instead of starving. */
    async play(frames: number, sizes = [128, 37, 91, 128, 5, 64]): Promise<Float32Array> {
      const out = new Float32Array(frames * 2);
      let done = 0;
      for (let call = 0; done < frames; call++) {
        const n = Math.min(sizes[call % sizes.length], frames - done);
        for (let i = 0; filled(control) < n; i++) {
          if (i > 20000) throw new Error('The producer stopped');
          await tick();
        }
        const { left, right } = engine.render(n);
        for (let i = 0; i < n; i++) {
          out[(done + i) * 2] = left[i];
          out[(done + i) * 2 + 1] = right[i];
        }
        done += n;
      }
      expect(engine.takeStarved()).toBe(0);
      return out;
    },
    close() {
      producer.stop();
      channel.port1.close();
      channel.port2.close();
    },
  };
}

describe('decoders rendered ahead in a worker', () => {
  it('lets the reader use the buffered lead before waking a short-lead decoder', () => {
    const ring = createRing(RATE);
    const { control, meta } = ringViews(ring);
    const engine = new StreamEngine(ring, { postMessage() {} } as unknown as MessagePort, RATE);
    const buffered = 56;
    const refill = 42;
    engine.begin(1);
    for (let slot = 0; slot < buffered; slot++) meta[slot * META_INTS + M_EPOCH] = 1;
    Atomics.store(control, C_WRITE, buffered * BLOCK);
    Atomics.store(control, C_WAITING, refill * BLOCK);
    expect(engine.stepAdoption()).toBe(true);

    for (let block = refill; block < buffered - 1; block++) {
      engine.render(BLOCK);
      expect(Atomics.load(control, C_WAITING)).toBe(refill * BLOCK);
    }

    engine.render(BLOCK);
    expect(filled(control)).toBe(refill * BLOCK);
    expect(Atomics.load(control, C_WAITING)).toBe(0);
    expect(engine.takeStarved()).toBe(0);
  });

  it('keeps the heard metadata even if the producer immediately reuses the released slot', () => {
    const ring = createRing(1000);
    const { audio, blocks, control, meta } = ringViews(ring);
    const port = { postMessage(command: StreamCommand) {
      if (command.type !== 'heard' || Atomics.load(control, C_READ) < BLOCK) return;
      // Simulate the writer filling slot zero as soon as the reader has returned it.
      meta[M_HEAD + 6] = 900;
      meta[M_ENDED] = 1;
    } } as unknown as MessagePort;
    const engine = new StreamEngine(ring, port, 1000);
    engine.begin(1);
    for (let slot = 0; slot < blocks; slot++) meta[slot * META_INTS + M_EPOCH] = 1;
    meta[M_HEAD + 6] = 3;
    audio[0] = 0.5;
    Atomics.store(control, C_RESTARTABLE, 1);
    Atomics.store(control, C_WRITE, blocks * BLOCK);
    expect(engine.stepAdoption()).toBe(true);

    expect(engine.render(BLOCK).left[0]).toBe(0.5);
    expect(Atomics.load(control, C_READ)).toBe(BLOCK);
    expect(engine.info().timeMs).toBe(3);
    expect(engine.ended).toBe(false);
  });

  it('plays the remainder of an end block on subsequent reads', () => {
    const ring = createRing(1000);
    const { audio, control, meta } = ringViews(ring);
    const engine = new StreamEngine(ring, { postMessage() {} } as unknown as MessagePort, 1000);
    engine.begin(1);
    audio.fill(0.5, 0, BLOCK * 2);
    meta[M_EPOCH] = 1;
    meta[M_ENDED] = 1;
    Atomics.store(control, C_WRITE, BLOCK);
    expect(engine.stepAdoption()).toBe(true);

    expect(Array.from(engine.render(37).left)).toEqual(Array(37).fill(0.5));
    expect(engine.ended).toBe(false);
    expect(Array.from(engine.render(91).left)).toEqual(Array(91).fill(0.5));
    expect(engine.ended).toBe(true);
    expect(engine.takeStarved()).toBe(0);
  });

  it('waits for the new epoch even when a jump starts with a full ring', () => {
    const ring = createRing(1000);
    const { audio, blocks, control, meta } = ringViews(ring);
    const engine = new StreamEngine(ring, { postMessage() {} } as unknown as MessagePort, 1000);
    engine.begin(1);
    for (let slot = 0; slot < blocks; slot++) meta[slot * META_INTS + M_EPOCH] = 1;
    audio.fill(0.5);
    Atomics.store(control, C_WRITE, blocks * BLOCK);
    expect(engine.stepAdoption()).toBe(true);

    engine.setPosition(1);
    expect(engine.adopting).toBe(true);
    expect(engine.stepAdoption()).toBe(false);
    expect(filled(control)).toBe(0);
    expect(Array.from(engine.render(BLOCK).left)).toEqual(Array(BLOCK).fill(0));
    expect(engine.takeStarved()).toBe(0);

    // The writer can now use the freed slots for samples of the new position.
    audio[0] = 0.25;
    meta[M_EPOCH] = 2;
    meta[M_HEAD + 6] = 10_000;
    Atomics.store(control, C_WRITE, (blocks + 1) * BLOCK);
    expect(engine.stepAdoption()).toBe(true);
    expect(engine.render(BLOCK).left[0]).toBe(0.25);
    expect(engine.info().timeMs).toBe(10_000);
    expect(engine.takeStarved()).toBe(0);
  });

  it('reports a worklet restart only after the new epoch is playable', async () => {
    type TestWorklet = { process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean };
    type Options = { processorOptions: { module: WebAssembly.Module } };
    const messages: MixerEvent[] = [];
    let send!: (command: MixerCommand) => void;
    let createWorklet!: (options: Options) => TestWorklet;
    const ready = new Promise<void>((done) => {
      vi.stubGlobal('AudioWorkletProcessor', class {
        port = {
          set onmessage(handler: (event: { data: MixerCommand }) => void) {
            send = (data) => handler({ data });
          },
          postMessage(event: MixerEvent) {
            messages.push(event);
            if (event.type === 'ready') done();
          },
        };
      });
    });
    vi.stubGlobal('sampleRate', RATE);
    vi.stubGlobal('currentTime', 0);
    vi.stubGlobal('registerProcessor', (_name: string, Constructor: new (options: Options) => TestWorklet) => {
      createWorklet = (options) => new Constructor(options);
    });
    try {
      await import('../src/audio/dj-worklet');
      const worklet = createWorklet({ processorOptions: { module: new WebAssembly.Module(read('xmp.wasm')) } });
      await ready;
      const ring = createRing(RATE);
      const { control, meta, audio } = ringViews(ring);
      const publishEnd = (epoch: number) => {
        const slot = epoch - 1;
        meta[slot * META_INTS + M_EPOCH] = epoch;
        meta[slot * META_INTS + M_ENDED] = 1;
        audio.fill(0.5, slot * BLOCK * 2, (slot + 1) * BLOCK * 2);
        Atomics.store(control, C_WRITE, epoch * BLOCK);
      };
      const port = { postMessage: vi.fn(), close: vi.fn(), onmessage: null } as unknown as MessagePort;
      send({ type: 'stream', deck: 0, ring, port });
      send({ type: 'load', deck: 0, id: 1, data: new ArrayBuffer(0), console: { module: vgm.module, format: vgm.format },
        stream: { meta: {
          title: 'Ring fixture', format: 'VGZ', channels: 1, length: 1, instruments: [], orderRows: [],
          durationMs: 1000, capabilities: { ...GRID_CAPABILITIES, grid: false },
        } } });
      const output = Array.from({ length: 2 }, () => [new Float32Array(BLOCK), new Float32Array(BLOCK)]);
      publishEnd(1);
      worklet.process([], output);
      send({ type: 'play', deck: 0 });
      worklet.process([], output);
      expect(messages.some(({ type }) => type === 'ended')).toBe(true);

      messages.length = 0;
      send({ type: 'play', deck: 0 });
      worklet.process([], output);
      expect(messages.some(({ type }) => type === 'started')).toBe(false);
      expect(output[0][0][0]).toBe(0);

      publishEnd(2);
      Object.assign(globalThis, { currentTime: 0.1 });
      worklet.process([], output);
      expect(messages).toContainEqual({ type: 'started', deck: 0, contextTime: 0.1 });
      expect(output[0][0][0]).toBe(0.5);

      send({ type: 'play', deck: 0 });
      port.onmessage?.(new MessageEvent('message', { data: { type: 'error', epoch: 3, message: 'Decoder failed' } }));
      worklet.process([], output);
      expect(messages).toContainEqual(expect.objectContaining({ type: 'error', deck: 0,
        error: expect.objectContaining({ details: expect.objectContaining({ loadId: 1 }) }) }));
      expect(port.postMessage).toHaveBeenCalledWith({ type: 'release' }, expect.anything());
      send({ type: 'releaseStream', deck: 0 });
      expect(port.close).toHaveBeenCalledOnce();
      expect(port.onmessage).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  for (const track of [usf, vgm, gsf, vrc7] as Track[]) {
    it(`${track.format}: the ring plays the decoder's own samples, through a load and a jump`, async () => {
      const frames = RATE * 2;
      const start = await open(track);
      const deck = streamed(track);
      try {
        await deck.load();
        // Loading again on the same deck (the worker reuses its decoder instance).
        await deck.load();
        const heard = await deck.play(frames);
        expect(heard.some((v) => Math.abs(v) > 0.01)).toBe(true);
        expect(Buffer.from(heard.buffer).equals(Buffer.from(direct(track, start.image, frames).buffer))).toBe(true);
        expect(deck.engine.info().timeMs).toBeGreaterThanOrEqual(1990);

        // A jump made in another worker (as Mixer.seekInWorker does): audio rendered before it is never heard.
        const jumped = await open(track, 20_000);
        await deck.adopt(jumped);
        expect(deck.engine.info().timeMs).toBeGreaterThanOrEqual(20_000);
        expect(Buffer.from((await deck.play(frames, [128])).buffer).equals(Buffer.from(direct(track, jumped.image, frames).buffer))).toBe(true);
      } finally {
        deck.close();
      }
    }, 120_000);
  }

  it('keeps GBA audio playing through a 350 ms producer stall', async () => {
    const deck = streamed(gsf);
    try {
      await deck.load();
      const { control } = ringViews(deck.ring);
      await vi.waitFor(() => expect(Atomics.load(control, C_WAITING)).toBeGreaterThan(0));
      const blocks = Math.ceil(RATE * 0.35 / BLOCK);
      // Consume a full stall's worth without yielding to the producer once.
      for (let i = 0; i < blocks; i++) deck.engine.render(BLOCK);
      expect(deck.engine.takeStarved()).toBe(0);
    } finally {
      deck.close();
    }
  });

  it('ends with the track, then starts over from the start', async () => {
    const start = await open(vgm);
    const deck = streamed(vgm);
    try {
      await deck.load();
      const duration = start.meta.durationMs!;
      // A jump the deck makes itself (play after the end goes back to 0 this way).
      deck.engine.setPosition(Math.floor((duration - 1500) / 10_000), ((duration - 1500) % 10_000) / 1000);
      await deck.settle();
      let heard = 0;
      for (let i = 0; !deck.engine.ended; i++) {
        if (i > 20000) throw new Error('The track never ended');
        await tick();
        if (filled(ringViews(deck.ring).control) >= BLOCK || deck.engine.ended) { deck.engine.render(BLOCK); heard++; }
      }
      expect(heard * BLOCK / RATE).toBeLessThan(2);
      expect(Array.from(deck.engine.render(BLOCK).left).every((v) => v === 0)).toBe(true);
      expect(deck.engine.takeStarved()).toBe(0);
      deck.engine.setPosition(0);
      await deck.settle();
      const frames = RATE / 2;
      expect(Buffer.from((await deck.play(frames)).buffer).equals(Buffer.from(direct(vgm, start.image, frames).buffer))).toBe(true);
    } finally {
      deck.close();
    }
  }, 60_000);

  it('mutes and tempo set before anything is heard apply from the start, sample for sample', async () => {
    const start = await open(vgm);
    const deck = streamed(vgm);
    try {
      await deck.load();
      deck.engine.setMute(0, true);
      deck.engine.setTempoRelative(1.1);
      deck.engine.setMute(3, true);
      expect(deck.engine.adopting).toBe(true);
      await deck.settle();
      const frames = RATE;
      const expected = direct(vgm, start.image, frames, (e) => { e.setMute(0, true); e.setTempoRelative(1.1); e.setMute(3, true); });
      expect(Buffer.from((await deck.play(frames)).buffer).equals(Buffer.from(expected.buffer))).toBe(true);
      // Once playing, a change no longer restarts: it is heard after the audio already rendered.
      deck.engine.setMute(1, true);
      expect(deck.engine.adopting).toBe(false);
    } finally {
      deck.close();
    }
  }, 60_000);

  it('starves to silence and holds its place instead of skipping', async () => {
    const deck = streamed(vgm);
    try {
      await deck.load();
      // Read far more than the ring holds at once: the missing part is silence, counted as starved.
      let starved = 0;
      for (let i = 0; i < 400; i++) { deck.engine.render(128); starved += deck.engine.takeStarved(); }
      expect(starved).toBeGreaterThan(0);
    } finally {
      deck.close();
    }
  }, 60_000);
});

describe('which files render ahead', () => {
  const ahead = (file: string) => {
    let bytes = song(file);
    const spec = detectFormat(bytes, file.split('.').at(-1)!.toUpperCase());
    if (spec?.id === 'VGZ') bytes = new Uint8Array(gunzipSync(bytes));
    return rendersAhead(spec, bytes);
  };
  it('N64, GBA and VRC7 NSF do; lighter chips, Mega Drive VGM included, do not', () => {
    expect(ahead('miniusf/N64 - Super Mario 64 - 02 Title Theme - BPM ND.miniusf')).toBe(true);
    expect(ahead('minigsf/GBA - MK Super Circuit - 02 Title - BPM ND.minigsf')).toBe(true);
    expect(ahead('vgz/GEN - Sonic 1 - 02 Green Hill Zone - ~150 BPM.vgz')).toBe(false);
    expect(ahead('nsfe/NES - The Coffee Zone - BPM ND.nsfe')).toBe(true);
    expect(ahead('nsf/NES - Castlevania III - BPM ND.nsf')).toBe(false);
    expect(ahead('nsf/NES - Super Mario Bros - BPM ND.nsf')).toBe(false);
    expect(ahead('nsfe/NES - Mega Man 2 - BPM ND.nsfe')).toBe(false);
    expect(ahead('vgz/ARC - AP Batrider - 02 Zero Cop - BPM ND.vgz')).toBe(false);
  });
});
