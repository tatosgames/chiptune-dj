import type { TrackAnalysis } from '../dj/analysis';
import { reportError } from '../error-center';
import { AppError } from '../errors';
import type { DeckId } from './protocol';

export type AnalysisSlot = DeckId | 'preview';

export interface AudioAnalysisInput {
  data: ArrayBuffer;
  ext?: string;
  companions?: Record<string, ArrayBuffer>;
  subsong?: number;
}

interface Request {
  job: { input: AudioAnalysisInput };
  result: Promise<TrackAnalysis | undefined>;
  resolve: (analysis?: TrackAnalysis) => void;
}

const TIMEOUT_MS = 60_000;

function sameInput(a: AudioAnalysisInput, b: AudioAnalysisInput): boolean {
  if (a.data !== b.data || a.ext !== b.ext || a.subsong !== b.subsong) return false;
  if (a.companions === b.companions) return true;
  const companions = Object.entries(a.companions ?? {});
  return companions.length === Object.keys(b.companions ?? {}).length &&
    companions.every(([name, data]) => b.companions?.[name] === data);
}

/** One analysis runs at a time, with only the latest request for each deck and the preview kept in memory. */
export class AudioAnalysisQueue {
  private readonly slots = new Map<AnalysisSlot, Request>();
  private active?: { job: Request['job']; controller: AbortController };
  private closed = false;

  constructor(private readonly analyze: (input: AudioAnalysisInput, signal: AbortSignal) => Promise<TrackAnalysis | undefined>) {}

  run(slot: AnalysisSlot, input: AudioAnalysisInput): Promise<TrackAnalysis | undefined> {
    if (this.closed) return Promise.resolve(undefined);
    const previous = this.slots.get(slot);
    if (previous && sameInput(previous.job.input, input)) return previous.result;
    const shared = [...this.slots.values()].find((request) => sameInput(request.job.input, input));
    this.cancel(slot);
    let resolve!: Request['resolve'];
    const result = new Promise<TrackAnalysis | undefined>((done) => { resolve = done; });
    this.slots.set(slot, { job: shared?.job ?? { input }, result, resolve });
    this.startNext();
    return result;
  }

  cancel(slot: AnalysisSlot): void {
    const request = this.slots.get(slot);
    if (!request) return;
    this.slots.delete(slot);
    request.resolve();
    if (this.active?.job === request.job && ![...this.slots.values()].some(({ job }) => job === request.job)) {
      this.active.controller.abort();
    }
  }

  close(): void {
    this.closed = true;
    for (const slot of this.slots.keys()) this.cancel(slot);
  }

  private startNext(): void {
    if (this.active || this.closed) return;
    const next = this.slots.values().next().value;
    if (!next) return;
    const controller = new AbortController();
    this.active = { job: next.job, controller };
    void this.execute(next.job, controller);
  }

  private async execute(job: Request['job'], controller: AbortController): Promise<void> {
    const { input } = job;
    const timeout = setTimeout(() => {
      controller.abort();
      reportError(new AppError('UNEXPECTED', 'Audio analysis timed out'), 'mixer.analyzeAudio',
        { ext: input.ext, alternative: 'fixed exit cue' }, 'recovered');
    }, TIMEOUT_MS);
    let analysis: TrackAnalysis | undefined;
    try {
      analysis = await this.analyze(input, controller.signal);
    } catch (error) {
      if (!controller.signal.aborted) reportError(error, 'mixer.analyzeAudio',
        { ext: input.ext, alternative: 'fixed exit cue' }, 'recovered');
    } finally {
      clearTimeout(timeout);
      for (const [slot, request] of this.slots) {
        if (request.job === job) {
          this.slots.delete(slot);
          request.resolve(controller.signal.aborted ? undefined : analysis);
        }
      }
      this.active = undefined;
      this.startNext();
    }
  }
}
