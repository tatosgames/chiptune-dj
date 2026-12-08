/**
 * Web Worker for the work that must stay off the main and audio threads: opening and seeking tracks for the decks
 * (src/audio/engine-open.ts) and the Auto DJ analysis of console tracks (src/audio/console-analysis.ts).
 * One request at a time; the mixer runs one worker per kind of job.
 */
import { analyzeConsoleTrack, type AnalysisRequest } from './console-analysis';
import { openTrack, type Opened, type OpenRequest } from './engine-open';
import type { TrackAnalysis } from '../dj/analysis';
import { toErrorInfo, type ErrorInfo } from '../errors';

export type WorkerRequest =
  | ({ id: number; kind: 'analyze' } & Omit<AnalysisRequest, 'id'>)
  | ({ id: number; kind: 'open' } & OpenRequest);

export interface WorkerResponse {
  id: number;
  analysis?: TrackAnalysis;
  opened?: Opened;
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
      const opened = await openTrack(request);
      scope.postMessage({ id: request.id, opened }, [opened.image.memory]);
    } else {
      scope.postMessage({ id: request.id, analysis: analyzeConsoleTrack(request) });
    }
  } catch (err) {
    scope.postMessage({ id: request.id, error: toErrorInfo(err, `worker.${request.kind}`) });
  }
};
