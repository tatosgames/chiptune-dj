/**
 * Memory images (src/audio/engine-image.ts): a decoder opened or moved in one instance must continue bit for bit in
 * another instance of the same module. This is what lets a Web Worker do the slow part of a load or a seek.
 */
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import { analyzeConsoleTrack } from '../src/audio/console-analysis';
import { ConsoleEngine, SEGMENT_SECONDS } from '../src/audio/console-engine';
import { consoleDecoder } from '../src/audio/console-format';
import type { DeckEngine } from '../src/audio/deck-engine';
import { openTrack } from '../src/audio/engine-open';
import { XmpEngine } from '../src/audio/xmp-engine';
import { detectFormat } from '../src/formats/registry';
import { writeTestGsf } from './fixtures/gsf';
import { writeTestMdx } from './fixtures/mdx';
import { threeSongs } from './fixtures/sid';

const publicDir = new URL('../public/', import.meta.url);
const read = (path: string) => new Uint8Array(readFileSync(new URL(path, publicDir)));
const catalog = JSON.parse(readFileSync(new URL('song/catalog.json', publicDir), 'utf8')) as
  { tracks: { file?: string; dependencies?: string[] }[] };
const songPath = (file: string) => `song/${file.split('/').map(encodeURIComponent).join('/')}`;
const modules = new Map<string, WebAssembly.Module>();
const moduleOf = (name: string) => {
  if (!modules.has(name)) modules.set(name, new WebAssembly.Module(read(name)));
  return modules.get(name)!;
};

interface Sample { name: string; format: string; engine: 'console' | 'tracker'; module: WebAssembly.Module; bytes: Uint8Array; companions?: Record<string, ArrayBuffer> }

function samples(): Sample[] {
  const found = new Map<string, Sample>();
  const add = (format: string, raw: Uint8Array, companions?: Record<string, ArrayBuffer>) => {
    const bytes = format === 'VGZ' ? new Uint8Array(gunzipSync(raw)) : raw;
    const decoder = consoleDecoder(format, bytes);
    const name = decoder === 'arcade' ? `${format} (arcade)` : format;
    if (decoder && !found.has(name)) found.set(name, { name, format, engine: 'console', module: moduleOf(`console/${decoder}.wasm`), bytes, companions });
  };
  for (const track of catalog.tracks) {
    if (!track.file) continue;
    const bytes = read(songPath(track.file));
    const spec = detectFormat(bytes, track.file.split('.').at(-1)!.toUpperCase());
    if (!spec) continue;
    if (spec.engine === 'xmp' && !found.has(spec.id)) found.set(spec.id, { name: spec.id, format: spec.id, engine: 'tracker', module: moduleOf('xmp.wasm'), bytes });
    if (spec.family !== 'console') continue;
    add(spec.id, bytes, Object.fromEntries((track.dependencies ?? []).map((file) => [file.split('/').at(-1)!, read(songPath(file)).slice().buffer])));
  }
  const { mdx, pdx } = writeTestMdx();
  add('MDX', mdx, { 'TEST.PDX': pdx.slice().buffer });
  add('SID', threeSongs());
  add('GSF', writeTestGsf());
  add('V2M', new Uint8Array(readFileSync(new URL('./fixtures/test.v2m', import.meta.url))));
  return [...found.values()];
}

async function fresh(sample: Sample): Promise<DeckEngine> {
  return sample.engine === 'tracker' ? XmpEngine.create(sample.module) : new ConsoleEngine(sample.module, sample.format, '', clone(sample.companions));
}

const clone = (companions?: Record<string, ArrayBuffer>) =>
  companions && Object.fromEntries(Object.entries(companions).map(([name, bytes]) => [name, bytes.slice(0)]));

function hash(engine: DeckEngine, blocks: number): number {
  let h = 2166136261;
  for (let i = 0; i < blocks; i++) {
    const { left, right } = engine.render(128);
    const l = new Int32Array(left.buffer, left.byteOffset, left.length);
    const r = new Int32Array(right.buffer, right.byteOffset, right.length);
    for (let j = 0; j < l.length; j++) h = Math.imul(Math.imul(h ^ l[j], 16777619) ^ r[j], 16777619);
  }
  return h >>> 0;
}

function adopt(engine: DeckEngine, image: Parameters<NonNullable<DeckEngine['adopt']>>[0], keep = false) {
  engine.adopt!(image, keep);
  expect(engine.adopting).toBe(true);
  // Silent, and not crashing, while the copy is under way.
  expect(engine.render(128).left.every((v) => v === 0)).toBe(true);
  let steps = 0;
  while (!engine.stepAdoption!(64 * 1024)) steps++;
  expect(engine.adopting).toBe(false);
  return steps;
}

const open = (sample: Sample, seekMs?: number) => openTrack({
  engine: sample.engine, module: sample.module, format: sample.format, data: sample.bytes.slice().buffer,
  companions: clone(sample.companions), rate: 48000, seekMs,
});

describe('memory images', () => {
  const list = samples();

  it('reuses instances across cloned module messages while preserving playback', async () => {
    const tracker = list.find((sample) => sample.engine === 'tracker')!;
    const consoleSample = list.find((sample) => sample.format === 'SPC')!;
    const requests = [
      { ...tracker, decoder: 'xmp' as const },
      { ...consoleSample, decoder: 'gme' as const },
    ] as const;
    const create = vi.spyOn(XmpEngine, 'create');
    const retarget = vi.spyOn(ConsoleEngine.prototype, 'retarget');
    try {
      for (const { module, bytes, ...sample } of requests) {
        const request = { ...sample, data: bytes.slice().buffer, rate: 48000 };
        const firstModule = structuredClone(module);
        const secondModule = structuredClone(module);
        expect(firstModule).not.toBe(secondModule);
        const first = await openTrack({ ...request, module: firstModule });
        const second = await openTrack({ ...request, module: secondModule });
        if (sample.engine === 'tracker') expect(create).toHaveBeenCalledTimes(1);
        else expect(retarget).toHaveBeenCalledTimes(1);
        const direct = await fresh({ ...sample, module, bytes });
        direct.load(bytes, 48000);
        const expected = hash(direct, 100);
        for (const { image } of [first, second]) {
          const adopted = await fresh({ ...sample, module, bytes });
          adopt(adopted, image);
          expect(hash(adopted, 100)).toBe(expected);
        }
      }

      const { decoder, format, bytes, module } = requests[1];
      const analysis = { decoder, format, data: bytes.slice().buffer };
      retarget.mockClear();
      const first = analyzeConsoleTrack({ ...analysis, module: structuredClone(module) });
      const second = analyzeConsoleTrack({ ...analysis, module: structuredClone(module) });
      expect(second).toBeDefined();
      expect(second).toEqual(first);
      expect(retarget).toHaveBeenCalledTimes(1);
    } finally {
      create.mockRestore();
      retarget.mockRestore();
    }
  });

  it('covers every decoder', () => {
    const decoders = new Set(list.map((s) => s.engine === 'tracker' ? 'xmp' : consoleDecoder(s.format, s.bytes)));
    for (const name of ['xmp', 'gme', 'arcade', 'usf', 'gsf', 'sid', 'mdx', 'v2m']) expect(decoders, name).toContain(name);
  });

  for (const sample of list) {
    it(`${sample.name}: a track opened elsewhere plays the same as one opened here`, async () => {
      const direct = await fresh(sample);
      const meta = direct.load(sample.bytes.slice(), 48000);
      const opened = await open(sample);
      expect(opened.meta.title).toBe(meta.title);
      expect(opened.meta.durationMs).toBe(meta.durationMs);
      expect(opened.meta.capabilities).toEqual(meta.capabilities);
      const adopted = await fresh(sample);
      adopt(adopted, opened.image);
      expect(hash(adopted, 300)).toBe(hash(direct, 300));
      // Controls still reach the adopted decoder.
      if (meta.capabilities?.mute) {
        direct.setMute(0, true);
        adopted.setMute(0, true);
        expect(hash(adopted, 100)).toBe(hash(direct, 100));
      }
      direct.setPosition(0);
      adopted.setPosition(0);
      expect(hash(adopted, 100)).toBe(hash(direct, 100));
    }, 120000);
  }

  for (const sample of list.filter((s) => s.engine === 'console')) {
    it(`${sample.name}: a jump made elsewhere lands where a jump made here does`, async () => {
      const direct = await fresh(sample);
      const meta = direct.load(sample.bytes.slice(), 48000);
      if (!meta.capabilities?.seek) return;
      const ms = Math.min(20000, Math.floor(meta.durationMs / 2));
      const { order, row } = ConsoleEngine.positionOf(ms);
      expect((order * SEGMENT_SECONDS + row) * 1000).toBeCloseTo(ms, 6);
      const playing = await fresh(sample);
      playing.load(sample.bytes.slice(), 48000);
      hash(playing, 50);
      // The deck's mutes are applied again once the image is in place.
      if (meta.capabilities.mute) playing.setMute(0, true);
      direct.setPosition(order, row);
      if (meta.capabilities.mute) direct.setMute(0, true);
      adopt(playing, (await open(sample, ms)).image, true);
      expect(playing.info().timeMs).toBe(direct.info().timeMs);
      expect(hash(playing, 200)).toBe(hash(direct, 200));
    }, 120000);
  }
});
