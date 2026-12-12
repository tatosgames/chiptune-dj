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
