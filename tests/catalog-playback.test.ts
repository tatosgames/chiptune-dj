import { readFileSync } from 'node:fs';
import type { ConsoleEngineId } from '../src/formats/registry';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { ConsoleEngine } from '../src/audio/console-engine';
import { consoleDecoder, consoleFormat } from '../src/audio/console-format';
import type { DeckEngine } from '../src/audio/deck-engine';
import { isMidi } from '../src/formats/registry';
import { convertForPlayback } from '../src/formats/convert';
import { MidiEngine } from '../src/audio/midi-engine';
import { XmpEngine } from '../src/audio/xmp-engine';
import { supportedFormat } from '../src/library/library';
import { resolveCompanions } from '../src/library/psf-companions';

const publicDir = new URL('../public/', import.meta.url);
const catalog = JSON.parse(readFileSync(new URL('song/catalog.json', publicDir), 'utf8')) as {
  tracks: { file?: string; dependencies?: string[] }[];
};
const tracks = catalog.tracks.filter((track): track is { file: string; dependencies?: string[] } => !!track.file);
const modules = new Map<ConsoleEngineId, WebAssembly.Module>();

function moduleFor(decoder: ConsoleEngineId): WebAssembly.Module {
  let module = modules.get(decoder);
  if (!module) {
    module = new WebAssembly.Module(readFileSync(new URL(`console/${decoder}.wasm`, publicDir)));
    modules.set(decoder, module);
  }
  return module;
}

function readTrack(file: string): Buffer {
  return readFileSync(new URL(`song/${file.split('/').map(encodeURIComponent).join('/')}`, publicDir));
}

function companionsFor(track: (typeof tracks)[number]): Record<string, ArrayBuffer> {
  return Object.fromEntries((track.dependencies ?? []).map((file) => [
    file.split('/').at(-1)!, Uint8Array.from(readTrack(file)).buffer,
  ]));
}

function hasAudibleOutput(engine: Pick<DeckEngine, 'render'>): boolean {
  for (let total = 0; total < 384_000; total += 128) {
    const { left, right } = engine.render(128);
    if (left.some((sample) => Math.abs(sample) > 0.001) || right.some((sample) => Math.abs(sample) > 0.001)) return true;
  }
  return false;
}

describe('bundled console catalog', () => {
  const consoleTracks = tracks.filter(({ file }) => consoleDecoder(file.split('.').at(-1)!));
  it('offers every catalog format for playback', () => {
    expect(consoleTracks).toHaveLength(133);
    expect(tracks.filter(({ file }) => !supportedFormat(file.split('.').at(-1)!.toUpperCase()))).toEqual([]);
  });

  it.each(consoleTracks)('produces audible PCM from $file', (track) => {
    const ext = track.file.split('.').at(-1)!.toUpperCase();
    const file = readTrack(track.file);
    const format = consoleFormat(file, ext)!;
    expect(format).toBe(ext);
    const bytes = format === 'VGZ' ? gunzipSync(file) : file;
    const engine = new ConsoleEngine(moduleFor(consoleDecoder(format, bytes)!), format, '', companionsFor(track));
    try {
      expect(engine.load(bytes, 48_000)).toMatchObject({ format, capabilities: { grid: false } });
      expect(hasAudibleOutput(engine)).toBe(true);
      expect(engine.info()).toMatchObject({ bpm: 0 });
    } finally {
      engine.dispose();
    }
  });

  it('resolves an imported MiniUSF companion and reports a missing file', async () => {
    const track = consoleTracks.find(({ file }) => file.endsWith('.miniusf'))!;
    const source = Uint8Array.from(readTrack(track.file)).buffer;
    const files = companionsFor(track);
    await expect(resolveCompanions(source, async (path) => files[path])).resolves.toEqual(files);
    await expect(resolveCompanions(source, async () => undefined)).rejects.toThrow(/NUS-NSME-USA\.usflib/);
    const engine = new ConsoleEngine(moduleFor('usf'), 'MINIUSF');
    expect(() => engine.load(new Uint8Array(source), 48_000)).toThrow(/decode/);
  });

  it('routes Game Boy Advance PSF files and preserves their companion path', async () => {
    const tag = new TextEncoder().encode('[TAG]_lib=game/Sound.gsflib\n');
    const track = new Uint8Array(16 + tag.length);
    track.set([0x50, 0x53, 0x46, 0x22]);
    track.set(tag, 16);
    const companion = new ArrayBuffer(16);
    expect(consoleFormat(track, 'MINIGSF')).toBe('MINIGSF');
    expect(consoleDecoder('MINIGSF')).toBe('gsf');
    await expect(resolveCompanions(track.buffer, async (path) => path === 'game/Sound.gsflib' ? companion : undefined)).resolves.toEqual({
      'game/Sound.gsflib': companion,
    });
  });

  it('limits a render to its allocated PCM buffer and advances by the returned frames', () => {
    const track = consoleTracks.find(({ file }) => file.endsWith('.spc'))!;
    const engine = new ConsoleEngine(moduleFor('gme'), 'SPC');
    try {
      engine.load(readTrack(track.file), 48000);
      expect(engine.render(256).left).toHaveLength(128);
      expect(engine.info().timeMs).toBe(2);
    } finally {
      engine.dispose();
    }
  });
});

describe('bundled MIDI and tracker catalog', () => {
  const trackerModule = new WebAssembly.Module(readFileSync(new URL('xmp.wasm', publicDir)));
  const soundFont = readFileSync(new URL('soundfont/GXSCC_gm_033.sf2', publicDir));
  const bank = MidiEngine.parseBank(Uint8Array.from(soundFont).buffer);
  const tracksForExistingEngines = tracks.filter(({ file }) => !consoleDecoder(file.split('.').at(-1)!));

  it.each(tracksForExistingEngines)('produces audible PCM from $file', async ({ file }) => {
    // Formats played by another engine (Doom MUS as MIDI) are converted first, as the mixer does.
    const bytes = convertForPlayback(readTrack(file), file.split('.').at(-1)!.toUpperCase());
    const engine: DeckEngine = isMidi(bytes) ? new MidiEngine(() => bank) : await XmpEngine.create(trackerModule);
    try {
      engine.load(bytes, 48_000);
      expect(hasAudibleOutput(engine)).toBe(true);
    } finally {
      engine.dispose?.();
    }
  });
});
