import { afterEach, expect, it, vi } from 'vitest';
import type { TrackAnalysis } from '../src/dj/analysis';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetModules();
});

it('coalesces analysis writes, keeps immediate reads and flushes once on pagehide', async () => {
  vi.useFakeTimers();
  const page = new EventTarget();
  const setItem = vi.fn();
  vi.stubGlobal('window', page);
  vi.stubGlobal('localStorage', { removeItem: vi.fn(), getItem: () => null, setItem });
  const { audioAnalysis, rememberAudioAnalysis } = await import('../src/dj/analysis-cache');
  const value = { steps: [], intro: {}, outro: {} } as unknown as TrackAnalysis;
  for (let i = 0; i < 151; i++) rememberAudioAnalysis(String(i), value);
  expect(audioAnalysis('0')).toBeUndefined();
  expect(audioAnalysis('1')).toBe(value);
  expect(setItem).not.toHaveBeenCalled();
  page.dispatchEvent(new Event('pagehide'));
  expect(setItem).toHaveBeenCalledOnce();
  expect(JSON.parse(setItem.mock.calls[0][1])).toHaveLength(150);
  vi.runAllTimers();
  expect(setItem).toHaveBeenCalledOnce();
  rememberAudioAnalysis('new', value);
  vi.runAllTimers();
  expect(setItem).toHaveBeenCalledTimes(2);
});

it('refreshes analyses saved before voice roles were measured', async () => {
  const store = new Map([
    ['chiptune-dj.audio-analysis.2', JSON.stringify([['old', { steps: [], intro: {}, outro: {} }]])],
    ['chiptune-dj.audio-analysis.3', JSON.stringify([['new', { steps: [], intro: {}, outro: {}, roles: ['bass'], roleConfidence: [0.75] }]])],
  ]);
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => store.get(key),
    removeItem: (key: string) => store.delete(key),
  });
  const { audioAnalysis } = await import('../src/dj/analysis-cache');

  expect(audioAnalysis('old')).toBeUndefined();
  expect(store.has('chiptune-dj.audio-analysis.2')).toBe(false);
  expect(audioAnalysis('new')).toMatchObject({ roles: ['bass'], roleConfidence: [0.75] });
});
