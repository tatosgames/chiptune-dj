import { afterEach, expect, it, vi } from 'vitest';
import { readOutputStats } from '../src/audio/output-stats';
import { uploadBenchmarkArtifacts } from '../src/benchmark/report';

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
  expect(readOutputStats({ playbackStats: { underrunEvents: 0, underrunDuration: 0, averageLatency: 0.05 } } as unknown as AudioContext))
    .toEqual({ events: 0, ms: 0, latencyMs: 50 });
  expect(readOutputStats({ playoutStats: { fallbackFramesEvents: 2, fallbackDuration: 0.025 } } as unknown as AudioContext))
    .toEqual({ events: 2, ms: 25, latencyMs: null });
  expect(readOutputStats({} as AudioContext)).toEqual({ events: null, ms: null, latencyMs: null });
});
