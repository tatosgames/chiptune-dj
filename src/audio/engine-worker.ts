/**
 * Web Worker for the work that must stay off the main and audio threads: opening and seeking tracks for the decks
 * (src/audio/engine-open.ts) and the Auto DJ analysis of console tracks (src/audio/console-analysis.ts).
 * One request at a time; the mixer runs one worker per kind of job.
 */
import { analysisWasLarge, analyzeConsoleTrack, type AnalysisRequest } from './console-analysis';
import { KEEP_MAX_BYTES } from './engine-image';
import { openTrack, type Opened, type OpenRequest } from './engine-open';
import type { TrackAnalysis } from '../dj/analysis';
import { toErrorInfo, type ErrorInfo } from '../errors';

export type WorkerRequest =
  | ({ id: number; kind: 'analyze' } & Omit<AnalysisRequest, 'id'>)
  | ({ id: number; kind: 'open'; measureOpen?: boolean } & OpenRequest);

export interface WorkerResponse {
  id: number;
  analysis?: TrackAnalysis;
  opened?: Opened;
  openMs?: number;
  /** The worker holds the garbage of a large decoder: close it to free that memory now. */
  release?: boolean;
  error?: ErrorInfo;
}

const scope = globalThis as unknown as {
  onmessage: ((ev: MessageEvent<WorkerRequest>) => void) | null;
  postMessage(message: WorkerResponse, transfer?: Transferable[]): void;
};

scope.onmessage = async (ev) => {
  const request = ev.data;
  try {
    if (request.kind === 'open') {
      const start = request.measureOpen ? performance.now() : undefined;
      const opened = await openTrack(request);
      const openMs = start === undefined ? undefined : performance.now() - start;
      scope.postMessage({ id: request.id, opened, openMs, release: opened.image.memory.byteLength > KEEP_MAX_BYTES }, [opened.image.memory]);
    } else {
      const analysis = analyzeConsoleTrack(request);
      scope.postMessage({ id: request.id, analysis, release: analysisWasLarge() });
    }
  } catch (err) {
    // A failed decoder is not kept, whatever its size: closing the worker frees it now.
    scope.postMessage({ id: request.id, error: toErrorInfo(err, `worker.${request.kind}`), release: true });
  }
};
