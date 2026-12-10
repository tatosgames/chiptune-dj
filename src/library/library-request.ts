import { networkErrorKind } from '../errors';

/** Owns the current request and at most one reconnect retry for a library view. */
export class LibraryRequest<Input> {
  private active?: AbortController;
  private retry?: { input: Input; error: unknown };

  get loading(): boolean {
    return this.active !== undefined;
  }

  begin(): AbortSignal {
    this.cancel();
    this.active = new AbortController();
    return this.active.signal;
  }

  isCurrent(signal: AbortSignal): boolean {
    return this.active?.signal === signal && !signal.aborted;
  }

  finish(signal: AbortSignal): boolean {
    if (!this.isCurrent(signal)) return false;
    this.active = undefined;
    return true;
  }

  cancel(): void {
    const active = this.active;
    this.active = undefined;
    this.retry = undefined;
    active?.abort();
  }

  defer(input: Input, error: unknown, retried: boolean): boolean {
    if (retried || networkErrorKind(error) === undefined) return false;
    this.retry = { input, error };
    return true;
  }

  takeRetry(): { input: Input; error: unknown } | undefined {
    if (this.loading) return;
    const retry = this.retry;
    this.retry = undefined;
    return retry;
  }
}
