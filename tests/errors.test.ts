import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppError, describeBytes, toErrorInfo } from '../src/errors';
import { errorHistory, onError, reportError } from '../src/error-center';

describe('unified errors', () => {
  afterEach(() => vi.restoreAllMocks());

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
});
