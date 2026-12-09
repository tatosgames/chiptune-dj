/**
 * Decoders rendered ahead in a Web Worker (src/audio/stream-producer.ts, src/audio/stream-engine.ts): what the deck
 * plays from the ring must be, sample for sample, what the same decoder gives on the audio thread, across loads,
 * jumps and read sizes that do not line up with the ring's blocks. Producer and reader run in one Node thread here,
 * talking over a real MessageChannel and a SharedArrayBuffer.
 */
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { ConsoleEngine } from '../src/audio/console-engine';
import { openTrack, type Opened } from '../src/audio/engine-open';
import type { EngineImage } from '../src/audio/engine-image';
import { StreamEngine } from '../src/audio/stream-engine';
import { StreamProducer, type PortLike } from '../src/audio/stream-producer';
import { BLOCK, createRing, filled, ringViews } from '../src/audio/stream-ring';

const RATE = 48000;
const publicDir = new URL('../public/', import.meta.url);
const read = (path: string) => new Uint8Array(readFileSync(new URL(path, publicDir)));
const song = (file: string) => read(`song/${file.split('/').map(encodeURIComponent).join('/')}`);

const usf = {
  module: new WebAssembly.Module(read('console/usf.wasm')),
  format: 'MINIUSF',
  data: song('miniusf/N64 - Super Mario 64 - 02 Title Theme - BPM ND.miniusf'),
  companions: { 'NUS-NSME-USA.usflib': song('miniusf/NUS-NSME-USA.usflib').slice().buffer },
};
const vgm = {
  module: new WebAssembly.Module(read('console/gme.wasm')),
  format: 'VGZ',
  data: new Uint8Array(gunzipSync(song('vgz/GEN - Sonic 1 - 02 Green Hill Zone - ~150 BPM.vgz'))),
  companions: undefined,
};
type Track = typeof usf | typeof vgm;

function open(track: Track, seekMs?: number): Promise<Opened> {
  return openTrack({
    engine: 'console', module: track.module, format: track.format, data: track.data.slice().buffer,
    companions: track.companions && Object.fromEntries(Object.entries(track.companions).map(([k, v]) => [k, v.slice(0)])),
    rate: RATE, seekMs,
  });
}

const cloneImage = (image: EngineImage): EngineImage => ({ memory: image.memory.slice(0), state: structuredClone(image.state) });

/** The reference: the same image played on one decoder instance, as the audio thread did before. */
function direct(track: Track, image: EngineImage, frames: number): Float32Array {
  const engine = new ConsoleEngine(track.module, track.format);
  engine.adopt(cloneImage(image));
  engine.stepAdoption(Infinity);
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
  const producer = new StreamProducer(ring, channel.port2 as unknown as PortLike);
  const engine = new StreamEngine(ring, channel.port1 as unknown as MessagePort, RATE);
  const { control } = ringViews(ring);
  return {
    engine,
    ring,
    async load(opened: Opened, keep = false) {
      if (!keep) engine.prepare(track.module, track.format, opened.meta);
      engine.adopt(cloneImage(opened.image), keep);
      for (let i = 0; !engine.stepAdoption(); i++) {
        if (i > 20000) throw new Error('The producer never filled the ring');
        await tick();
      }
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
  for (const track of [usf, vgm]) {
    it(`${track.format}: the ring plays the decoder's own samples, through a load and a jump`, async () => {
      const frames = RATE * 2;
      const start = await open(track);
      const deck = streamed(track);
      try {
        await deck.load(start);
        const heard = await deck.play(frames);
        expect(heard.some((v) => Math.abs(v) > 0.01)).toBe(true);
        expect(Buffer.from(heard.buffer).equals(Buffer.from(direct(track, start.image, frames).buffer))).toBe(true);
        expect(deck.engine.info().timeMs).toBeGreaterThanOrEqual(1990);

        // A jump made in another worker (as Mixer.seekInWorker does): audio rendered before it is never heard.
        const jumped = await open(track, 20_000);
        await deck.load(jumped, true);
        expect(deck.engine.info().timeMs).toBeGreaterThanOrEqual(20_000);
        expect(Buffer.from((await deck.play(frames, [128])).buffer).equals(Buffer.from(direct(track, jumped.image, frames).buffer))).toBe(true);
      } finally {
        deck.close();
      }
    }, 120_000);
  }

  it('ends with the track, then starts over from the start', async () => {
    const start = await open(vgm);
    const deck = streamed(vgm);
    try {
      await deck.load(start);
      const duration = start.meta.durationMs!;
      // A jump the deck makes itself (play after the end goes back to 0 this way).
      deck.engine.setPosition(Math.floor((duration - 1500) / 10_000), ((duration - 1500) % 10_000) / 1000);
      let heard = 0;
      for (let i = 0; !deck.engine.ended; i++) {
        if (i > 20000) throw new Error('The track never ended');
        await tick();
        if (filled(ringViews(deck.ring).control) >= BLOCK || deck.engine.ended) { deck.engine.render(BLOCK); heard++; }
      }
      expect(heard * BLOCK / RATE).toBeLessThan(2);
      expect(Array.from(deck.engine.render(BLOCK).left).every((v) => v === 0)).toBe(true);
      deck.engine.setPosition(0);
      const frames = RATE / 2;
      expect(Buffer.from((await deck.play(frames)).buffer).equals(Buffer.from(direct(vgm, start.image, frames).buffer))).toBe(true);
    } finally {
      deck.close();
    }
  }, 60_000);

  it('starves to silence and holds its place instead of skipping', async () => {
    const start = await open(vgm);
    const deck = streamed(vgm);
    try {
      await deck.load(start);
      // Read far more than the ring holds at once: the missing part is silence, counted as starved.
      let starved = 0;
      for (let i = 0; i < 400; i++) { deck.engine.render(128); starved += deck.engine.takeStarved(); }
      expect(starved).toBeGreaterThan(0);
    } finally {
      deck.close();
    }
  }, 60_000);
});
