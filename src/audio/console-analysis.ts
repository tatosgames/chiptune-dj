/**
 * Renders a console track and measures it for the Auto DJ (src/dj/audio-analysis.ts): beat grid, intro, outro and key.
 * The same render also measures note patterns for voice roles. Runs in src/audio/engine-worker.ts, off the audio thread.
 */
import { ConsoleEngine } from './console-engine';
import { KEEP_MAX_BYTES } from './engine-image';
import { AudioAnalyzer } from '../dj/audio-analysis';
import type { ConsoleEngineId } from '../formats/registry';
import type { TrackAnalysis } from '../dj/analysis';

export interface AnalysisRequest {
  id: number;
  module: WebAssembly.Module;
  /** Stable ID of the bundled module after structured cloning. */
  decoder?: ConsoleEngineId;
  format: string;
  data: ArrayBuffer;
  companions?: Record<string, ArrayBuffer>;
  subsong?: number;
}

/** Low enough to render quickly, high enough for the noise channel that carries most chip drums. */
const RATE = 22050;
const FRAMES = 128;
/** Longer tracks are not measured (rendering them would take too long); they keep the fixed exit rule. */
const MAX_ANALYSIS_MS = 8 * 60 * 1000;
const SEGMENT_SECONDS = 10;

/** The decoder used last, kept for the next track of the same decoder (its memory is tens of megabytes). */
type DecoderKey = ConsoleEngineId | WebAssembly.Module;
let last: { key: DecoderKey; engine: ConsoleEngine } | null = null;

export function analyzeConsoleTrack(request: Omit<AnalysisRequest, 'id'>): TrackAnalysis | undefined {
  let engine: ConsoleEngine;
  const key = request.decoder ?? request.module;
  if (last?.key === key) {
    engine = last.engine;
    engine.retarget(request.format, '', request.companions, request.subsong);
  } else {
    engine = new ConsoleEngine(request.module, request.format, '', request.companions, request.subsong);
  }
  last = null;
  clearTimeout(release);
  try {
    const meta = engine.load(new Uint8Array(request.data), RATE);
    if (meta.durationMs > MAX_ANALYSIS_MS) {
      engine.dispose();
      keep(key, engine);
      return undefined;
    }
    const analyzer = new AudioAnalyzer(RATE, meta.roles);
    const frames = Math.ceil((meta.durationMs / 1000) * RATE);
    for (let done = 0; done < frames && !engine.ended; done += FRAMES) {
      const { left, right } = engine.render(FRAMES);
      analyzer.addAudio(left, right, FRAMES);
      if (meta.capabilities.meters) analyzer.addMeters(engine.channelStates(), FRAMES);
    }
    const analysis = analyzer.finish(meta.durationMs, SEGMENT_SECONDS);
    engine.dispose();
    keep(key, engine);
    return analysis;
  } catch (error) {
    // The instance may be inconsistent after an error: it is not kept.
    engine.dispose();
    throw error;
  }
}

let release: ReturnType<typeof setTimeout> | undefined;
let largeInstance = false;

/** Whether the last analysis used an instance too large to keep (the worker is then closed to free it). */
export function analysisWasLarge(): boolean { return largeInstance; }

/** Keeps the instance for the next analysis, and lets its memory go when none follows within half a minute. */
function keep(key: DecoderKey, engine: ConsoleEngine): void {
  largeInstance = engine.memoryBytes > KEEP_MAX_BYTES;
  if (largeInstance) return;
  last = { key, engine };
  clearTimeout(release);
  release = setTimeout(() => { last = null; }, 30_000);
  (release as { unref?: () => void }).unref?.();
}

