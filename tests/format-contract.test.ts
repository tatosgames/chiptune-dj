/**
 * Every format in src/formats/registry.ts against the systems built on it: detection, the engine that plays it and
 * the capabilities that engine declares. A capability is only declared when it works: muting must silence, seeking
 * must move, tempo must change the rate, meters must report. Samples come from the bundled catalog and test fixtures.
 */
import { existsSync, readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { ConsoleEngine } from '../src/audio/console-engine';
import { consoleDecoder } from '../src/audio/console-format';
import type { DeckEngine } from '../src/audio/deck-engine';
import { MidiEngine } from '../src/audio/midi-engine';
import { XmpEngine } from '../src/audio/xmp-engine';
import {
  FORMATS, ONLINE_AUDIO_EXTENSIONS, ONLINE_COMPANION_EXTENSIONS, detectFormat, isCompanionExtension, namesCompanions,
  playableExtension, tooLargeToPlay, validDownload,
} from '../src/formats/registry';
import { writeTestGsf } from './fixtures/gsf';
import { writeTestMdx } from './fixtures/mdx';
import { threeSongs } from './fixtures/sid';
import { writeTestMus } from './fixtures/mus';
import { convertForPlayback } from '../src/formats/convert';

const publicDir = new URL('../public/', import.meta.url);
const read = (path: string) => new Uint8Array(readFileSync(new URL(path, publicDir)));
const catalog = JSON.parse(readFileSync(new URL('song/catalog.json', publicDir), 'utf8')) as
  { tracks: { file?: string; dependencies?: string[] }[] };
const songPath = (file: string) => `song/${file.split('/').map(encodeURIComponent).join('/')}`;

interface Sample { name?: string; format: string; bytes: Uint8Array; companions?: Record<string, ArrayBuffer> }

/** One sample per format: the first bundled catalog track of that extension, plus fixtures. */
function samples(): Sample[] {
  const found = new Map<string, Sample>();
  for (const track of catalog.tracks) {
    if (!track.file) continue;
    const ext = track.file.split('.').at(-1)!.toUpperCase();
    const bytes = read(songPath(track.file));
    const spec = detectFormat(bytes, ext);
    if (!spec) continue;
    // Arcade VGMs play in their own decoder.
    const arcade = spec.id === 'VGZ' && consoleDecoder('VGZ', new Uint8Array(gunzipSync(bytes))) === 'arcade';
    const name = arcade ? 'VGZ (arcade)' : spec.id;
    if (found.has(name)) continue;
    const companions = Object.fromEntries((track.dependencies ?? []).map((file) =>
      [file.split('/').at(-1)!, read(songPath(file)).slice().buffer]));
    found.set(name, { name, format: spec.id, bytes, companions });
  }
  const { mdx, pdx } = writeTestMdx();
  found.set('MDX', { format: 'MDX', bytes: mdx, companions: { 'TEST.PDX': pdx.slice().buffer } });
  found.set('SID', { format: 'SID', bytes: threeSongs() });
  found.set('GSF', { format: 'GSF', bytes: writeTestGsf() });
  found.set('MUS', { format: 'MUS', bytes: writeTestMus() });
  found.set('V2M', { format: 'V2M', bytes: new Uint8Array(readFileSync(new URL('./fixtures/test.v2m', import.meta.url))) });
  return [...found.values()].map((sample) => ({ name: sample.format, ...sample }));
}

const xmpModule = new WebAssembly.Module(read('xmp.wasm'));
const sf2 = readFileSync(new URL('soundfont/GXSCC_gm_033.sf2', publicDir));
const bank = MidiEngine.parseBank(sf2.buffer.slice(sf2.byteOffset, sf2.byteOffset + sf2.byteLength) as ArrayBuffer);

async function engineFor(sample: Sample): Promise<{ engine: DeckEngine; bytes: Uint8Array }> {
  const spec = FORMATS.find((f) => f.id === sample.format)!;
  if (spec.engine === 'xmp') return { engine: await XmpEngine.create(xmpModule), bytes: sample.bytes };
  if (spec.engine === 'midi') {
    return { engine: new MidiEngine(() => bank), bytes: convertForPlayback(sample.bytes, spec.extensions[0]) };
  }
  const bytes = sample.format === 'VGZ' ? new Uint8Array(gunzipSync(sample.bytes)) : sample.bytes;
  const decoder = consoleDecoder(sample.format, bytes)!;
  return { engine: new ConsoleEngine(new WebAssembly.Module(read(`console/${decoder}.wasm`)), sample.format, '', sample.companions), bytes };
}

function rms(engine: DeckEngine, seconds: number, each?: () => void): number {
  let sum = 0;
  let n = 0;
  for (let i = 0; i < Math.ceil((seconds * 48000) / 128); i++) {
    const { left, right } = engine.render(128);
    for (let j = 0; j < left.length; j++) { sum += left[j] * left[j] + right[j] * right[j]; n += 2; }
    each?.();
  }
  return Math.sqrt(sum / Math.max(1, n));
}

describe('one decoder instance for several tracks', () => {
  it('plays a track the same in a reused instance as in a fresh one', async () => {
    const list = samples().filter((sample) => ['SPC', 'NSF', 'GBS'].includes(sample.format));
    expect(list.length).toBe(3);
    const module = new WebAssembly.Module(read('console/gme.wasm'));
    const pcm = (engine: ConsoleEngine, sample: Sample) => {
      engine.retarget(sample.format, '');
      engine.load(sample.bytes, 48000);
      const out = new Float32Array(48000);
      for (let i = 0; i < out.length; i += 128) out.set(engine.render(128).left, i);
      return out;
    };
    const shared = new ConsoleEngine(module, 'SPC', '');
    for (const sample of [...list, ...list]) expect(pcm(shared, sample)).toEqual(pcm(new ConsoleEngine(module, sample.format, ''), sample));
  });
});

describe('size limits', () => {
  it('refuses files a phone cannot load', () => {
    const midi = FORMATS.find((f) => f.id === 'MIDI')!;
    const big = new Uint8Array(2 * 1024 * 1024);
    big.set([0x4d, 0x54, 0x68, 0x64]);
    expect(tooLargeToPlay(big, midi)).toBe(true);
    expect(tooLargeToPlay(big.subarray(0, 500_000), midi)).toBe(false);
    // An RMI counts its MIDI chunk; the sound bank after it may be larger.
    const rmi = new Uint8Array(4 * 1024 * 1024);
    rmi.set([...'RIFF'].map((c) => c.charCodeAt(0)));
    rmi.set([...'RMIDdata'].map((c) => c.charCodeAt(0)), 8);
    new DataView(rmi.buffer).setUint32(16, 100_000, true);
    expect(tooLargeToPlay(rmi, midi)).toBe(false);
    new DataView(rmi.buffer).setUint32(16, 3_000_000, true);
    expect(tooLargeToPlay(rmi, midi)).toBe(true);
    expect(tooLargeToPlay(big, FORMATS.find((f) => f.id === 'XM'))).toBe(false);
  });
});

describe('format registry', () => {
  it('has a decoder for every console engine', () => {
    for (const spec of FORMATS.filter((f) => f.family === 'console')) {
      expect(existsSync(new URL(`console/${spec.engine}.wasm`, publicDir)), spec.id).toBe(true);
    }
  });

  it('keeps ids and extensions consistent', () => {
    expect(new Set(FORMATS.map((f) => f.id)).size).toBe(FORMATS.length);
    for (const spec of FORMATS) {
      expect(spec.extensions.length, spec.id).toBeGreaterThan(0);
      for (const ext of spec.extensions) expect(ext, spec.id).toBe(ext.toUpperCase());
      if (spec.online && !spec.companionFile) expect(spec.check ?? spec.signature, `${spec.id} needs a download check`).toBeTruthy();
    }
  });

  it('separates songs from companion files', () => {
    for (const ext of ['USFLIB', 'GSFLIB', 'PDX']) {
      expect(isCompanionExtension(ext)).toBe(true);
      expect(ONLINE_COMPANION_EXTENSIONS.has(ext)).toBe(true);
      expect(ONLINE_AUDIO_EXTENSIONS.has(ext)).toBe(false);
    }
    for (const ext of ['MINIUSF', 'MINIGSF', 'MDX']) expect(namesCompanions(ext)).toBe(true);
    expect(namesCompanions('NSF')).toBe(false);
    expect(playableExtension('xm')).toBe(true);
    expect(playableExtension('PDX')).toBe(false);
    expect(playableExtension('TXT')).toBe(false);
  });

  it('refuses an HTML error page for every online format', () => {
    const html = new TextEncoder().encode('<!DOCTYPE html><html><body>Not found</body></html>'.padEnd(2048, ' '));
    for (const ext of [...ONLINE_AUDIO_EXTENSIONS, ...ONLINE_COMPANION_EXTENSIONS]) expect(validDownload(html, ext), ext).toBe(false);
  });
});

describe.each(samples())('$name', (sample) => {
  it('is detected and accepted as a download', () => {
    const ext = FORMATS.find((f) => f.id === sample.format)!.extensions[0];
    expect(detectFormat(sample.bytes, ext)?.id).toBe(sample.format);
    expect(validDownload(sample.bytes, ext)).toBe(true);
  });

  // Emulated formats (Mega Drive VGZ) take about 5 s here when the whole suite runs in parallel.
  it('plays and keeps every capability it declares', { timeout: 20_000 }, async () => {
    const { engine, bytes } = await engineFor(sample);
    try {
      const meta = engine.load(bytes, 48000);
      const caps = meta.capabilities;
      expect(caps).toEqual(engine.capabilities);
      const spec = FORMATS.find((f) => f.id === sample.format)!;
      expect(caps.grid).toBe(spec.family !== 'console');
      // Seeking is free for sequence-only decoders; the others jump through a Web Worker.
      if (spec.family === 'console') expect(caps.instantSeek).toBe(spec.seek === 'instant');
      // render() runs on the audio thread: the same result object every call, no garbage.
      expect(engine.render(128)).toBe(engine.render(128));

      let metered = false;
      const base = rms(engine, 4, () => { if (engine.info().channel.some((c) => c.volume > 0)) metered = true; });
      expect(base).toBeGreaterThan(0.002);
      if (caps.meters) expect(metered).toBe(true);

      if (caps.seek) {
        engine.setPosition(Math.min(1, meta.length - 1), 0);
        if (meta.length > 1) expect(engine.info().timeMs).toBeGreaterThan(0);
        engine.setPosition(0, 0);
      }
      if (caps.mute) {
        for (let ch = 0; ch < meta.channels; ch++) engine.setMute(ch, true);
        engine.setPosition(0, 0);
        expect(rms(engine, 2)).toBeLessThan(base * 0.2);
        for (let ch = 0; ch < meta.channels; ch++) engine.setMute(ch, false);
        // Muting everything is not the end of the song, and the sound is back at once.
        expect(rms(engine, caps.grid ? 4 : 0.25)).toBeGreaterThan(base * 0.2);
      }
      if (caps.tempo) {
        engine.setPosition(0, 0);
        const before = engine.info().timeMs;
        engine.setTempoRelative(2);
        rms(engine, 2);
        const slow = engine.info().timeMs - before;
        engine.setTempoRelative(1);
        // Twice the duration per beat: about one second of song in two seconds of audio.
        expect(slow).toBeLessThan(1500);
        // And the music itself follows: the notes of three seconds take six, at the same pitches.
        if (spec.family === 'console' && caps.meters) {
          // When each combination of sounding notes is first heard, in seconds of audio.
          const firstHeard = (seconds: number) => {
            const seen = new Map<string, number>();
            let blocks = 0;
            rms(engine, seconds, () => {
              const now = engine.info().channel.map((c) => (c.volume > 0 ? (c.note >= 0 ? c.note : 'on') : 'off')).join(',');
              if (!seen.has(now)) seen.set(now, (blocks * 128) / 48000);
              blocks++;
            });
            return seen;
          };
          engine.setPosition(0, 0);
          const own = firstHeard(3);
          for (const factor of [2, 0.5]) {
            engine.setPosition(0, 0);
            engine.setTempoRelative(factor);
            const other = firstHeard(3 * factor);
            const ratios = [...own].filter(([chord, at]) => at > 0.5 && other.has(chord)).map(([chord, at]) => other.get(chord)! / at)
              .sort((x, y) => x - y);
            if (ratios.length >= 3) expect(ratios[ratios.length >> 1] / factor).toBeCloseTo(1, 1);
          }
          engine.setTempoRelative(1);
        }
      }
    } finally {
      engine.dispose?.();
    }
  });
});
