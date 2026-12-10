/**
 * Unified error model, shared by the main thread and the AudioWorklet (no DOM APIs here).
 * Every failure becomes an ErrorInfo: a stable code, a short English message for the UI,
 * and technical details for the console. Report it with `reportError` (src/error-center.ts).
 */

export type ErrorCode =
  | 'UNSUPPORTED_FORMAT' // no engine recognises the file
  | 'CORRUPT_FILE' // recognised format, but the data cannot be read
  | 'SOUNDFONT_MISSING' // a MIDI file was loaded before any SoundFont was available
  | 'SOUNDFONT_INVALID' // the SoundFont file could not be parsed
  | 'ENGINE_INIT_FAILED' // a WASM or JS engine failed to start
  | 'AUDIO_INIT_FAILED' // AudioContext, worklet or WASM download failed
  | 'AUDIO_PROCESSOR_CRASHED' // the AudioWorklet threw while rendering
  | 'STORAGE_FAILED' // IndexedDB read or write failed
  | 'NETWORK_FAILED' // fetching a bundled asset failed
  | 'UNEXPECTED'; // anything not classified above

export interface ErrorCause {
  name: string;
  message: string;
  stack?: string;
}

export type ErrorOutcome = 'recovered' | 'deferred' | 'failed';

export interface ErrorInfo {
  code: ErrorCode;
  /** Short English sentence shown in the UI. */
  message: string;
  /** Module or operation that failed, e.g. "worklet.load", "library.addFiles". */
  where: string;
  /** Technical context for the console: file name, size, header bytes, engine codes... */
  details: Record<string, unknown>;
  cause?: ErrorCause;
  outcome?: ErrorOutcome;
  /** ISO timestamp. */
  at: string;
}

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly details: Record<string, unknown>;
  readonly where?: string;

  constructor(code: ErrorCode, message: string, opts: { details?: Record<string, unknown>; cause?: unknown; where?: string } = {}) {
    super(message, opts.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = 'AppError';
    this.code = code;
    this.details = opts.details ?? {};
    this.where = opts.where;
  }

  /** Rebuilds an error that crossed a thread boundary as ErrorInfo. */
  static fromInfo(info: ErrorInfo): AppError {
    const e = new AppError(info.code, info.message, { details: info.details, where: info.where });
    (e as { info?: ErrorInfo }).info = info;
    return e;
  }
}

/** Classifies failures at a network boundary. A rate limit has its own recovery policy. */
export function networkErrorKind(error: unknown): 'transient' | 'rate-limited' | undefined {
  if (error instanceof TypeError || (error instanceof DOMException &&
    (error.name === 'NetworkError' || error.name === 'TimeoutError'))) return 'transient';
  if (!(error instanceof AppError) || error.code !== 'NETWORK_FAILED' || error.details.retryExhausted === true) return;
  const { status } = error.details;
  if (status === 429) return 'rate-limited';
  if (status === undefined || status === 408 || (typeof status === 'number' && status >= 500 && status < 600)) return 'transient';
}

export interface RetryResult<T> {
  value: T;
  retry?: { cause: unknown };
}

/** Carries the first failure to the caller so it can report the outcome after recovery. */
export async function retryOnce<T>(run: () => Promise<T>, shouldRetry: (error: unknown) => boolean): Promise<RetryResult<T>> {
  try {
    return { value: await run() };
  } catch (cause) {
    if (!shouldRetry(cause)) throw cause;
    return { value: await run(), retry: { cause } };
  }
}

function causeOf(value: unknown): ErrorCause | undefined {
  if (value instanceof Error) return { name: value.name, message: value.message, stack: value.stack };
  if (value === undefined || value === null) return undefined;
  return { name: typeof value, message: String(value) };
}

/** Normalises anything thrown into ErrorInfo, merging extra context. */
export function toErrorInfo(err: unknown, where: string, details: Record<string, unknown> = {}): ErrorInfo {
  const at = new Date().toISOString();
  const carried = (err as { info?: ErrorInfo } | null)?.info;
  if (carried) return { ...carried, details: { ...carried.details, ...details } };
  if (err instanceof AppError) {
    return {
      code: err.code,
      message: err.message,
      where: err.where ?? where,
      details: { ...err.details, ...details },
      cause: causeOf(err.cause) ?? { name: err.name, message: err.message, stack: err.stack },
      at,
    };
  }
  const cause = causeOf(err);
  return {
    code: 'UNEXPECTED',
    message: `Unexpected error: ${cause?.message ?? 'unknown'}`,
    where,
    details,
    cause,
    at,
  };
}

/** Header bytes of a file, to see in the console what was actually loaded. */
export function describeBytes(data: Uint8Array): Record<string, unknown> {
  const head = data.subarray(0, 16);
  const hex = Array.from(head, (b) => b.toString(16).padStart(2, '0')).join(' ');
  const ascii = Array.from(head, (b) => (b >= 32 && b < 127 ? String.fromCharCode(b) : '.')).join('');
  return { sizeBytes: data.length, headerHex: hex, headerAscii: ascii };
}

/** libxmp error codes (xmp.h) to readable names. */
export const LIBXMP_ERRORS: Record<number, string> = {
  2: 'XMP_ERROR_INTERNAL',
  3: 'XMP_ERROR_FORMAT (unrecognised format)',
  4: 'XMP_ERROR_LOAD (error loading file)',
  5: 'XMP_ERROR_DEPACK (error unpacking archive)',
  6: 'XMP_ERROR_SYSTEM',
  7: 'XMP_ERROR_INVALID (invalid parameter)',
  8: 'XMP_ERROR_STATE (invalid player state)',
};
