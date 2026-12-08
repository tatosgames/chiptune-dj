/**
 * Opens tracks in a Web Worker for the decks (src/audio/engine-worker.ts): the slow part of a load (decompressing a
 * ROM, decoding a sample bank, parsing a MIDI file, walking a song for its analysis) and of a seek (emulating up to
 * the target) happens here. The deck receives the decoder's memory as an image to continue from
 * (src/audio/engine-image.ts), or for MIDI the parsed song.
 */
import { ConsoleEngine } from './console-engine';
import { MidiEngine } from './midi-engine';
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

let consoleEngine: { module: WebAssembly.Module; engine: ConsoleEngine } | null = null;
let tracker: { module: WebAssembly.Module; engine: XmpEngine } | null = null;

export async function openTrack(request: OpenRequest): Promise<Opened> {
  if (request.engine === 'midi') return MidiEngine.open(new Uint8Array(request.data));
  if (!request.module) throw new Error('No decoder for this track');
  if (request.engine === 'tracker') {
    if (tracker?.module !== request.module) tracker = { module: request.module, engine: await XmpEngine.create(request.module) };
    const engine = tracker.engine;
    const meta = engine.load(new Uint8Array(request.data), request.rate);
    try {
      meta.analysis = engine.analyze();
    } catch (err) {
      // Not fatal: the Auto DJ falls back to fixed exit points.
      console.warn(toErrorInfo(err, 'open.analyze'));
    }
    return { image: engine.image(), meta };
  }
  let engine: ConsoleEngine;
  if (consoleEngine?.module === request.module) {
    engine = consoleEngine.engine;
    engine.retarget(request.format!, '', request.companions, request.subsong);
  } else {
    engine = new ConsoleEngine(request.module, request.format!, '', request.companions, request.subsong);
  }
  // Dropped unless this request ends well: a decoder that failed may be in an inconsistent state.
  consoleEngine = null;
  const meta = engine.load(new Uint8Array(request.data), request.rate);
  if (request.seekMs) {
    const { order, row } = ConsoleEngine.positionOf(request.seekMs);
    engine.setPosition(order, row);
  }
  const image = engine.image();
  if (image.memory.byteLength <= KEEP_MAX_BYTES) consoleEngine = { module: request.module, engine };
  return { image, meta };
}
