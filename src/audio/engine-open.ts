/**
 * Opens tracks in a Web Worker for the decks (src/audio/engine-worker.ts): the slow part of a load (decompressing a
 * ROM, decoding a sample bank, parsing a MIDI file, walking a song for its analysis) and of a seek (emulating up to
 * the target) happens here. The deck receives the decoder's memory as an image to continue from
 * (src/audio/engine-image.ts), or for MIDI the parsed song.
 */
import { ConsoleEngine } from './console-engine';
import { KEEP_MAX_BYTES, type EngineImage } from './engine-image';
import { XmpEngine, type ModuleMeta } from './xmp-engine';
import { AppError, toErrorInfo, type ErrorInfo } from '../errors';
import type { ConsoleEngineId } from '../formats/registry';

export interface OpenRequest {
  engine: 'console' | 'tracker' | 'midi';
  /** The decoder (console and tracker). */
  module?: WebAssembly.Module;
  /** One bundled module per decoder. This ID survives structured cloning. */
  decoder?: ConsoleEngineId | 'xmp';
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
  diagnostic?: ErrorInfo;
}

/** A kept instance is let go when no request follows within this time. */
const KEEP_MS = 30_000;

/** The instance used last, kept for the next track of the same decoder. */
type DecoderKey = NonNullable<OpenRequest['decoder'] | OpenRequest['module']>;
let kept: { key: DecoderKey; engine: ConsoleEngine | XmpEngine } | null = null;
let release: ReturnType<typeof setTimeout> | undefined;

/** Takes the kept instance out. It goes back with `keep` only when the request ends well: a failed decoder may be inconsistent. */
function take(key: DecoderKey): ConsoleEngine | XmpEngine | null {
  const engine = kept?.key === key ? kept.engine : null;
  kept = null;
  clearTimeout(release);
  return engine;
}

function keep(key: DecoderKey, engine: ConsoleEngine | XmpEngine, bytes: number): void {
  if (bytes > KEEP_MAX_BYTES) return;
  kept = { key, engine };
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
    const key = request.decoder === 'xmp' ? request.decoder : module;
    const previous = take(key);
    const engine = previous instanceof XmpEngine ? previous : await XmpEngine.create(module);
    const meta = engine.load(new Uint8Array(request.data), request.rate);
    let diagnostic: ErrorInfo | undefined;
    try {
      meta.analysis = engine.analyze();
    } catch (cause) {
      diagnostic = toErrorInfo(new AppError('UNEXPECTED', 'Track analysis failed', { cause }), 'open.analyze');
    }
    const image = engine.image();
    keep(key, engine, image.memory.byteLength);
    return { image, meta, diagnostic };
  }
  const key = request.decoder && request.decoder !== 'xmp' ? request.decoder : module;
  const previous = take(key);
  let engine = previous instanceof ConsoleEngine ? previous : null;
  if (engine) engine.retarget(request.format!, '', request.companions, request.subsong);
  else engine = new ConsoleEngine(module, request.format!, '', request.companions, request.subsong);
  const meta = engine.load(new Uint8Array(request.data), request.rate);
  if (request.seekMs) {
    const { order, row } = ConsoleEngine.positionOf(request.seekMs);
    engine.setPosition(order, row);
  }
  const image = engine.image();
  keep(key, engine, image.memory.byteLength);
  return { image, meta };
}
