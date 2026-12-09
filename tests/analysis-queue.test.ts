import { afterEach, describe, expect, it, vi } from 'vitest';
import { AudioAnalysisQueue, type AudioAnalysisInput } from '../src/audio/analysis-queue';
import type { TrackAnalysis } from '../src/dj/analysis';
import { reportError } from '../src/error-center';

vi.mock('../src/error-center', () => ({ reportError: vi.fn() }));

const result = { steps: [] } as unknown as TrackAnalysis;
const input = (): AudioAnalysisInput => ({ data: new ArrayBuffer(4), ext: 'NSF' });

function controlledQueue() {
  const jobs: { input: AudioAnalysisInput; signal: AbortSignal; finish: () => void }[] = [];
  const queue = new AudioAnalysisQueue((input, signal) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    jobs.push({ input, signal, finish: () => resolve(result) });
  }));
  return { queue, jobs };
}

afterEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
});

describe('console audio analysis queue', () => {
  it('only dispatches the last requested analysis per deck after the running job finishes', async () => {
    const { queue, jobs } = controlledQueue();
    const current = queue.run(0, input());
    const obsolete = Array.from({ length: 10 }, () => queue.run(1, input()));
    const next = input();
    const queued = queue.run(1, next);
    await expect(Promise.all(obsolete)).resolves.toEqual(Array(10).fill(undefined));
    expect(jobs).toHaveLength(1);
    jobs[0].finish();
    await expect(current).resolves.toBe(result);
    expect(jobs.map((job) => job.input).at(-1)).toBe(next);
    jobs[1].finish();
    await expect(queued).resolves.toBe(result);
  });

  it('shares the worker while resolving a canceled preview independently of the deck', async () => {
    const { queue, jobs } = controlledQueue();
    const source = input();
    const deck = queue.run(0, source);
    const preview = queue.run('preview', { ...source });
    expect(jobs).toHaveLength(1);
    queue.cancel('preview');
    expect(jobs[0].signal.aborted).toBe(false);
    await expect(preview).resolves.toBeUndefined();
    jobs[0].finish();
    await expect(deck).resolves.toBe(result);
  });

  it('aborts shared work once the last consumer cancels', async () => {
    const { queue, jobs } = controlledQueue();
    const source = input();
    const deck = queue.run(0, source);
    const preview = queue.run('preview', { ...source });
    queue.cancel('preview');
    queue.cancel(0);
    expect(jobs[0].signal.aborted).toBe(true);
    await expect(deck).resolves.toBeUndefined();
    await expect(preview).resolves.toBeUndefined();
  });

  it('can immediately request the same input again after cancelling it', async () => {
    const { queue, jobs } = controlledQueue();
    const source = input();
    const canceled = queue.run(0, source);
    queue.cancel(0);
    const current = queue.run(0, source);
    await expect(canceled).resolves.toBeUndefined();
    expect(jobs).toHaveLength(2);
    jobs[1].finish();
    await expect(current).resolves.toBe(result);
  });

  it('times out a stalled analysis and cancels all remaining work when it closes', async () => {
    vi.useFakeTimers();
    const { queue, jobs } = controlledQueue();
    const overdue = queue.run(0, input());
    const activeAfterTimeout = queue.run(1, input());
    const waitingPreview = queue.run('preview', input());
    await vi.advanceTimersByTimeAsync(60_000);
    await expect(overdue).resolves.toBeUndefined();
    expect(jobs).toHaveLength(2);
    expect(jobs[0].signal.aborted).toBe(true);
    expect(reportError).toHaveBeenCalledOnce();
    queue.close();
    expect(jobs[1].signal.aborted).toBe(true);
    await expect(activeAfterTimeout).resolves.toBeUndefined();
    await expect(waitingPreview).resolves.toBeUndefined();
    await expect(queue.run(0, input())).resolves.toBeUndefined();
  });
});
