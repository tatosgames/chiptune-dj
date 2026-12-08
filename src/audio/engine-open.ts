/**
 * Opens tracks in a Web Worker for the decks (src/audio/engine-worker.ts): the slow part of a load (decompressing a
 * ROM, decoding a sample bank, parsing a MIDI file, walking a song for its analysis) and of a seek (emulating up to
 * the target) happens here. The deck receives the decoder's memory as an image to continue from
 * (src/audio/engine-image.ts), or for MIDI the parsed song.
 */
import { ConsoleEngine } from './console-engine';
import type { EngineImage } from './engine-image';
import { XmpEngine, type ModuleMeta } from './xmp-engine';
import { toErrorInfo } from '../errors';

export interface OpenRequest {
  engine: 'console' | 'tracker' | 'midi';
  /** The decoder (console and tracker). */
  module?: WebAssembly.Module;
  /** Console format name (registry id). */
  format?: string;
  data: ArrayBuffer;
  companions?: Record<string, ArrayBuffer>;
  subsong?: number;
  /** Sample rate of the deck that will play the image. */
  rate: number;
  /** Console tracks: position to seek to before the image is taken. */
  seekMs?: number;
}

export interface Opened {
  image: EngineImage;
  meta: ModuleMeta;
}

/** Instances larger than this are not kept between requests (the console emulators hold tens of megabytes). */
const KEEP_MAX_BYTES = 16 * 1024 * 1024;
/** A kept instance is let go when no request follows within this time. */
const KEEP_MS = 30_000;

/** The instance used last, kept for the next track of the same decoder. */
let kept: { module: WebAssembly.Module; engine: ConsoleEngine | XmpEngine } | null = null;
let release: ReturnType<typeof setTimeout> | undefined;

/** Takes the kept instance out. It goes back with `keep` only when the request ends well: a failed decoder may be inconsistent. */
function take(module: WebAssembly.Module): ConsoleEngine | XmpEngine | null {
  const engine = kept?.module === module ? kept.engine : null;
  kept = null;
  clearTimeout(release);
  return engine;
}

function keep(module: WebAssembly.Module, engine: ConsoleEngine | XmpEngine, bytes: number): void {
  if (bytes > KEEP_MAX_BYTES) return;
  kept = { module, engine };
  release = setTimeout(() => { kept = null; }, KEEP_MS);
  (release as { unref?: () => void }).unref?.();
}

export async function openTrack(request: OpenRequest): Promise<Opened> {
  if (request.engine === 'midi') {
    // Loaded on demand: the synthesizer library is most of this worker's code, and only MIDI needs it.
    const { MidiEngine } = await import('./midi-engine');
    return MidiEngine.open(new Uint8Array(request.data));
  }
  const module = request.module;
  if (!module) throw new Error('No decoder for this track');
  if (request.engine === 'tracker') {
    const engine = take(module) as XmpEngine | null ?? await XmpEngine.create(module);
    const meta = engine.load(new Uint8Array(request.data), request.rate);
    try {
      meta.analysis = engine.analyze();
    } catch (err) {
      // Not fatal: the Auto DJ falls back to fixed exit points.
      console.warn(toErrorInfo(err, 'open.analyze'));
    }
    const image = engine.image();
    keep(module, engine, image.memory.byteLength);
    return { image, meta };
  }
  let engine = take(module) as ConsoleEngine | null;
  if (engine) engine.retarget(request.format!, '', request.companions, request.subsong);
  else engine = new ConsoleEngine(module, request.format!, '', request.companions, request.subsong);
  const meta = engine.load(new Uint8Array(request.data), request.rate);
  if (request.seekMs) {
    const { order, row } = ConsoleEngine.positionOf(request.seekMs);
    engine.setPosition(order, row);
  }
  const image = engine.image();
  keep(module, engine, image.memory.byteLength);
  return { image, meta };
}
