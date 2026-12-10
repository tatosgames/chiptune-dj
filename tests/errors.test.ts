import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppError, describeBytes, networkErrorKind, retryOnce, toErrorInfo } from '../src/errors';
import { errorHistory, onError, reportError } from '../src/error-center';

describe('unified errors', () => {
  afterEach(() => vi.restoreAllMocks());

  it('distinguishes transient network failures, rate limits and definitive failures after a worker hop', () => {
    const failure = (status: number, retryExhausted = false) => AppError.fromInfo(toErrorInfo(
      new AppError('NETWORK_FAILED', 'Request failed', { details: { status, retryExhausted } }), 'worker.fetch',
    ));
    expect(networkErrorKind(failure(408))).toBe('transient');
    expect(networkErrorKind(failure(503))).toBe('transient');
    expect(networkErrorKind(failure(429))).toBe('rate-limited');
    expect(networkErrorKind(failure(503, true))).toBeUndefined();
    for (const status of [403, 404, 413, 422]) expect(networkErrorKind(failure(status))).toBeUndefined();
    expect(networkErrorKind(new TypeError('fetch failed'))).toBe('transient');
    expect(networkErrorKind(new DOMException('timed out', 'TimeoutError'))).toBe('transient');
    expect(networkErrorKind(new DOMException('cancelled', 'AbortError'))).toBeUndefined();
  });

  it('returns the original failure on recovery and skips any third attempt', async () => {
    const first = new TypeError('network failed');
    const last = new TypeError('network still down');
    const load = vi.fn().mockRejectedValueOnce(first).mockResolvedValueOnce('loaded')
      .mockRejectedValueOnce(first).mockRejectedValueOnce(last);
    const canRetry = (error: unknown) => networkErrorKind(error) === 'transient';
    await expect(retryOnce(load, canRetry)).resolves.toEqual({ value: 'loaded', retry: { cause: first } });
    await expect(retryOnce(load, canRetry)).rejects.toBe(last);
    expect(load).toHaveBeenCalledTimes(4);
  });

  it('keeps code, message and details of an AppError', () => {
    const err = new AppError('UNSUPPORTED_FORMAT', 'Unsupported file format', { details: { libxmpCode: -3 } });
    const info = toErrorInfo(err, 'worklet.load', { fileName: 'song.xyz' });
    expect(info.code).toBe('UNSUPPORTED_FORMAT');
    expect(info.message).toBe('Unsupported file format');
    expect(info.where).toBe('worklet.load');
    expect(info.details).toEqual({ libxmpCode: -3, fileName: 'song.xyz' });
  });

  it('classifies unknown throws as UNEXPECTED and keeps the original stack', () => {
    const info = toErrorInfo(new TypeError('boom'), 'player.load');
    expect(info.code).toBe('UNEXPECTED');
    expect(info.message).toContain('boom');
    expect(info.cause?.name).toBe('TypeError');
    expect(info.cause?.stack).toBeTruthy();
  });

  it('survives a thread hop: fromInfo carries the original info', () => {
    const original = toErrorInfo(new AppError('CORRUPT_FILE', 'Broken MIDI'), 'worklet.load', { deck: 1 });
    const rebuilt = AppError.fromInfo(original);
    const info = toErrorInfo(rebuilt, 'mixer.load', { track: 'x' });
    expect(info.code).toBe('CORRUPT_FILE');
    expect(info.where).toBe('worklet.load');
    expect(info.details).toEqual({ deck: 1, track: 'x' });
  });

  it('describes file headers for the console', () => {
    const d = describeBytes(new Uint8Array([0x4d, 0x54, 0x68, 0x64, 0, 0, 0, 6]));
    expect(d.headerHex).toBe('4d 54 68 64 00 00 00 06');
    expect(d.headerAscii).toBe('MThd....');
    expect(d.sizeBytes).toBe(8);
  });

  it('reportError logs to the console, stores history and notifies listeners', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'table').mockImplementation(() => {});
    vi.spyOn(console, 'groupCollapsed').mockImplementation(() => {});
    vi.spyOn(console, 'groupEnd').mockImplementation(() => {});
    const seen: string[] = [];
    const off = onError((i) => seen.push(i.code));
    const info = reportError(new AppError('STORAGE_FAILED', 'Could not save the file'), 'library.addFiles', { file: 'a.mod' });
    off();
    expect(info.message).toBe('Could not save the file');
    expect(seen).toEqual(['STORAGE_FAILED']);
    expect(errorHistory().at(-1)?.details).toMatchObject({ file: 'a.mod' });
    expect(errorHistory().at(-1)?.details.build).toEqual(expect.any(String));
    expect(spy.mock.calls[0][0]).toContain('STORAGE_FAILED in library.addFiles');
  });

  it('preserves a worker outcome and the alternative that was used', () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.spyOn(console, 'groupCollapsed').mockImplementation(() => {});
    vi.spyOn(console, 'groupEnd').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'table').mockImplementation(() => {});
    const original = toErrorInfo(new Error('Could not measure the intro'), 'worklet.analyze');
    const result = reportError(AppError.fromInfo({ ...original, outcome: 'recovered' }), 'mixer', { used: 'default-cue' });
    expect(result).toMatchObject({ where: 'worklet.analyze', outcome: 'recovered', details: { used: 'default-cue' } });
    expect(errorHistory().at(-1)).toBe(result);
  });
});
