import { afterEach, describe, expect, it, vi } from 'vitest';
import { Updater, type UpdaterDeps } from '../src/update/updater';

const remote = { build: 'abc1234' };

function deps(over: Partial<UpdaterDeps> = {}): UpdaterDeps & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    currentBuild: 'old0000',
    fetchVersion: async () => remote,
    requestDownload: async () => void calls.push('download'),
    applyUpdate: async () => void calls.push('apply'),
    ...over,
  };
}

describe('Updater', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('retries once after 30 seconds, checks the worker directly and recovers on manual retry', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('document', new EventTarget());
    vi.stubGlobal('window', new EventTarget());
    const fetchVersion = vi.fn().mockRejectedValueOnce(new DOMException('timeout', 'TimeoutError'))
      .mockResolvedValueOnce({ build: '' }).mockResolvedValue(remote);
    const d = deps({ fetchVersion, currentBuild: remote.build });
    const u = new Updater(d);
    const stop = u.startAutoCheck();
    await vi.advanceTimersByTimeAsync(29_999);
    expect(fetchVersion).toHaveBeenCalledOnce();
    expect(u.state.kind).toBe('idle');
    await vi.advanceTimersByTimeAsync(1);
    expect(d.calls).toEqual(['download']);
    expect(u.state.kind).toBe('deferred');
    await u.check();
    expect(u.state.kind).toBe('idle');
    stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('preserves a waiting update found through the direct worker check', async () => {
    const u = new Updater(deps({
      fetchVersion: async () => { throw new TypeError('timeout'); },
      requestDownload: async () => { u.downloaded(); },
    }));
    await u.check();
    await u.check();
    expect(u.state.kind).toBe('ready');
  });

  it('skips download when the server build is the running one', async () => {
    const d = deps({ currentBuild: 'abc1234' });
    const u = new Updater(d);
    await u.check();
    expect(d.calls).toEqual([]);
    expect(u.state.kind).toBe('idle');
  });

  it('offers a newer build once the service worker confirms it is ready', async () => {
    const d = deps();
    const u = new Updater(d);
    const seen: string[] = [];
    u.onChange((s) => seen.push(s.kind));
    await u.check();
    expect(d.calls).toEqual(['download']);
    expect(u.state.kind).toBe('idle');
    u.downloaded();
    expect(u.state.kind).toBe('ready');
    await u.apply();
    expect(d.calls).toEqual(['download', 'apply']);
    expect(seen).toEqual(['checking', 'idle', 'ready', 'applying']);
  });

  it('applies a ready update once even if clicked repeatedly', async () => {
    const d = deps();
    const u = new Updater(d);
    u.downloaded();
    await Promise.all([u.apply(), u.apply(), u.check()]);
    u.downloaded();
    expect(u.state.kind).toBe('applying');
    expect(d.calls).toEqual(['apply']);
  });

  it('keeps the update ready with a local message when activation fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'groupCollapsed').mockImplementation(() => {});
    vi.spyOn(console, 'groupEnd').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'table').mockImplementation(() => {});
    const applyUpdate = vi.fn().mockRejectedValueOnce(new Error('Worker disappeared')).mockResolvedValueOnce(undefined);
    const u = new Updater(deps({ applyUpdate }));
    u.downloaded();
    await u.apply();
    expect(u.state).toEqual({ kind: 'ready', message: 'Could not apply the update. Try again.' });
    await u.apply();
    expect(applyUpdate).toHaveBeenCalledTimes(2);
    expect(u.state.kind).toBe('applying');
  });

  it('stays quiet when offline', async () => {
    vi.stubGlobal('navigator', { onLine: false });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const offline = deps({ fetchVersion: async () => Promise.reject(new TypeError('Failed to fetch')) });
    const u = new Updater(offline);
    await u.check();
    expect(u.state.kind).toBe('idle');
    expect(console.error).not.toHaveBeenCalled();
  });

  it('does not start a second check while one is running or an update is ready', async () => {
    const d = deps();
    const u = new Updater(d);
    await Promise.all([u.check(), u.check()]);
    u.downloaded();
    await u.check();
    expect(d.calls).toEqual(['download']);
  });

  it('retries when a download request produced no ready worker', async () => {
    const d = deps();
    const u = new Updater(d);
    await u.check();
    await u.check();
    expect(d.calls).toEqual(['download', 'download']);
  });

  it('keeps a ready notification that arrives during a failed version check', async () => {
    let reject!: (error: Error) => void;
    const u = new Updater(deps({ fetchVersion: () => new Promise((_, no) => { reject = no; }) }));
    const checking = u.check();
    u.downloaded();
    reject(new Error('offline'));
    await checking;
    expect(u.state.kind).toBe('ready');
  });

  it('offers a waiting worker even before a version check', () => {
    const u = new Updater(deps());
    u.downloaded();
    expect(u.state.kind).toBe('ready');
  });
});
