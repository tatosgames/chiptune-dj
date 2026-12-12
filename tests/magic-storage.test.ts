import { expect, it } from 'vitest';
import { nextUsage, downloadInfo } from '../src/library/magic-storage';

it('counts companion bytes in old downloads and preserves a readable fallback name', () => {
  const key = JSON.stringify(['chiptune:legacy', 'MDX']);
  const audio = { data: new ArrayBuffer(7), companions: { bank: new ArrayBuffer(9) } };
  expect(downloadInfo(key, audio)).toEqual({ key, name: 'chiptune:legacy · MDX', bytes: 16 });
  expect(downloadInfo(key, audio, 'Tune').name).toBe('Tune');
});

it('checks net growth, preserving existing downloads even when lowering the limit', () => {
  expect(nextUsage({ bytes: 32, limit: 32 }, 8, 8)).toBe(32);
  expect(nextUsage({ bytes: 32, limit: 16 }, 8, 4)).toBe(28);
  expect(nextUsage({ bytes: 32, limit: 0 }, 0, 100)).toBe(132);
  expect(() => nextUsage({ bytes: 32, limit: 32 }, 7, 8)).toThrow(/limit/);
});
