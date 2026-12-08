/**
 * Renders a console track and measures it for the Auto DJ (src/dj/audio-analysis.ts): beat grid, intro, outro and key.
 * Runs in src/audio/audio-analysis-worker.ts, off the audio thread.
 */
import { ConsoleEngine } from './console-engine';
import { AudioAnalyzer } from '../dj/audio-analysis';
import type { TrackAnalysis } from '../dj/analysis';
import type { ErrorInfo } from '../errors';

export interface AnalysisRequest {
  id: number;
  module: WebAssembly.Module;
  format: string;
  data: ArrayBuffer;
  companions?: Record<string, ArrayBuffer>;
  subsong?: number;
}

export type AnalysisResponse = { id: number; analysis?: TrackAnalysis; error?: ErrorInfo };

/** Low enough to render quickly, high enough for the noise channel that carries most chip drums. */
const RATE = 22050;
const FRAMES = 128;
/** Longest stretch measured; longer tracks are measured up to here and keep the fixed exit rule for their end. */
const MAX_ANALYSIS_MS = 8 * 60 * 1000;
const SEGMENT_SECONDS = 10;

export function analyzeConsoleTrack(request: Omit<AnalysisRequest, 'id'>): TrackAnalysis | undefined {
  const engine = new ConsoleEngine(request.module, request.format, '', request.companions, request.subsong);
  try {
    const meta = engine.load(new Uint8Array(request.data), RATE);
    if (meta.durationMs > MAX_ANALYSIS_MS) return undefined;
    const analyzer = new AudioAnalyzer(RATE);
    const frames = Math.ceil((meta.durationMs / 1000) * RATE);
    for (let done = 0; done < frames && !engine.ended; done += FRAMES) {
      const { left, right } = engine.render(FRAMES);
      analyzer.addAudio(left, right, FRAMES);
      if (meta.capabilities.meters) analyzer.addMeters(engine.info().channel, FRAMES);
    }
    return analyzer.finish(meta.durationMs, SEGMENT_SECONDS);
  } finally {
    engine.dispose();
  }
}

