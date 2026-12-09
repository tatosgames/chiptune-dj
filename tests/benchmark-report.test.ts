import { afterEach, expect, it, vi } from 'vitest';
import type { Mixer } from '../src/audio/mixer';
import { readOutputStats, resetOutputLatency } from '../src/audio/output-stats';
import { benchmarkArtifacts, BenchmarkTelemetry, makeBenchmarkReport, uploadBenchmarkArtifacts } from '../src/benchmark/report';

afterEach(() => vi.unstubAllGlobals());

const artifacts = [
  { name: 'playback.webm', blob: new Blob(['recording']) },
  { name: 'report.txt', blob: new Blob(['results']) },
  { name: 'report.json', blob: new Blob(['{"failureCount":0,"cases":[]}'], { type: 'application/json' }) },
];

it('preserves the benchmark JSON and reports failed recording transfer separately', async () => {
  vi.stubGlobal('location', { hostname: '127.0.0.1' });
  const uploads = new Map<string, string>();
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    const name = url.split('/').at(-1)!;
    uploads.set(name, await (init.body as Blob).text());
    return new Response(null, { status: name === 'playback.webm' ? 507 : 201 });
  });
  vi.stubGlobal('fetch', fetch);

  const exported = await uploadBenchmarkArtifacts(artifacts, new URLSearchParams('benchmark=runner&token=test'));

  expect([...uploads.keys()].at(-1)).toBe('report.json');
  expect(JSON.parse(uploads.get('report.json')!)).toEqual({
    failureCount: 0,
    cases: [],
    exports: [
      { name: 'playback.webm', status: 'failed', error: 'HTTP 507' },
      { name: 'report.txt', status: 'saved' },
    ],
  });
  expect(exported[0]).toEqual({ name: 'playback.webm', status: 'failed', error: 'HTTP 507' });
  expect(exported.at(-1)).toEqual({ name: 'report.json', status: 'saved' });
});

it('keeps standalone benchmark artifacts on the device', async () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  expect(await uploadBenchmarkArtifacts(artifacts, new URLSearchParams('benchmark'))).toEqual([]);
  expect(fetch).not.toHaveBeenCalled();
});

it('preserves the current and legacy browser counters and distinguishes unavailable metrics', () => {
  const playbackStats = { underrunEvents: 0, underrunDuration: 0.025,
    averageLatency: 0.05, minimumLatency: 0.01, maximumLatency: 0.075 };
  const playoutStats = { fallbackFramesEvents: 2, fallbackFramesDuration: 25,
    averageLatency: 50, minimumLatency: 10, maximumLatency: 75 };
  expect(readOutputStats({ playbackStats, playoutStats } as unknown as AudioContext))
    .toEqual({ source: 'playbackStats', events: 0, ms: 25, latencyMs: 50, minLatencyMs: 10, maxLatencyMs: 75 });
  expect(readOutputStats({ playoutStats } as unknown as AudioContext))
    .toEqual({ source: 'playoutStats', events: 2, ms: 25, latencyMs: 50, minLatencyMs: 10, maxLatencyMs: 75 });
  expect(readOutputStats({} as AudioContext))
    .toEqual({ source: null, events: null, ms: null, latencyMs: null, minLatencyMs: null, maxLatencyMs: null });
});

it('resets the selected API latency window when supported', () => {
  const playbackStats = { resetLatency: vi.fn() };
  const playoutStats = { resetLatency: vi.fn() };
  expect(resetOutputLatency({ playbackStats, playoutStats } as unknown as AudioContext)).toBe(true);
  expect(playbackStats.resetLatency).toHaveBeenCalledOnce();
  expect(playoutStats.resetLatency).not.toHaveBeenCalled();
  expect(resetOutputLatency({ playoutStats } as unknown as AudioContext)).toBe(true);
  expect(playoutStats.resetLatency).toHaveBeenCalledOnce();
  expect(resetOutputLatency({} as AudioContext)).toBe(false);
});

it('retains the unlocked context latency in an export without recording', () => {
  vi.stubGlobal('navigator', { userAgent: 'test browser', platform: 'test', hardwareConcurrency: 1 });
  vi.stubGlobal('innerWidth', 390);
  vi.stubGlobal('innerHeight', 844);
  vi.stubGlobal('devicePixelRatio', 2);
  vi.stubGlobal('crossOriginIsolated', false);
  const ctx = { state: 'suspended', sampleRate: 48_000, baseLatency: 0.01, outputLatency: 0.05, playbackStats: {} };
  const telemetry = new BenchmarkTelemetry({ ctx } as unknown as Mixer);
  expect(telemetry.environment.baseLatencyMs).toBeNull();
  ctx.state = 'running';
  expect(telemetry.environment.outputLatencyMs).toBe(50);
  ctx.state = 'closed';
  ctx.outputLatency = 0;
  const report = makeBenchmarkReport(telemetry, { cases: [{ name: 'Playback', status: 'pass' }] });
  expect(report.environment).toMatchObject({ baseLatencyMs: 10, outputLatencyMs: 50, outputStatsSource: 'playbackStats' });
  expect(report.status).toBe('pass');
  expect(report.recording.requested).toBe(false);
  expect(benchmarkArtifacts(report).map(({ name }) => name)).toEqual(['report.txt', 'report.json']);
});
