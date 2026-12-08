/** Web Worker: console track analysis off the main and audio threads (src/audio/console-analysis.ts). One at a time. */
import { analyzeConsoleTrack, type AnalysisRequest, type AnalysisResponse } from './console-analysis';
import { toErrorInfo } from '../errors';

const scope = globalThis as unknown as {
  onmessage: ((ev: MessageEvent<AnalysisRequest>) => void) | null;
  postMessage(message: AnalysisResponse): void;
};

scope.onmessage = (ev) => {
  const { id, ...request } = ev.data;
  try {
    scope.postMessage({ id, analysis: analyzeConsoleTrack(request) });
  } catch (err) {
    scope.postMessage({ id, error: toErrorInfo(err, 'analysis.worker', { format: request.format }) });
  }
};
