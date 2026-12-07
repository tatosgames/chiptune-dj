import { afterEach, describe, expect, it, vi } from 'vitest';
import { Updater, type UpdaterDeps, type VersionInfo } from '../src/update/updater';

const remote: VersionInfo = { version: '0.2.0', build: 'abc1234', date: '2026-12-07T18:00:00Z', notes: 'New icons' };

function deps(over: Partial<UpdaterDeps> = {}): UpdaterDeps & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    currentBuild: 'old0000',
    fetchVersion: async () => remote,
    requestDownload: async () => {
      calls.push('download');
      return true;
    },
    applyUpdate: async () => void calls.push('apply'),
    ...over,
  };
}

describe('Updater', () => {
  afterEach(() => vi.restoreAllMocks());

  it('reports up to date when the server build is the running one', async () => {
    const u = new Updater(deps({ currentBuild: 'abc1234' }));
    await u.check(true);
    expect(u.state.kind).toBe('upToDate');
  });

  it('downloads a newer build, then offers it with its version and notes', async () => {
    const d = deps();
    const u = new Updater(d);
    const seen: string[] = [];
    u.onChange((s) => seen.push(s.kind));
    await u.check();
    expect(d.calls).toEqual(['download']);
    expect(u.state).toEqual({ kind: 'downloading', remote });
    u.downloaded();
    expect(u.state).toEqual({ kind: 'ready', remote });
    await u.apply();
    expect(d.calls).toEqual(['download', 'apply']);
    expect(seen).toEqual(['checking', 'downloading', 'ready']);
  });

  it('stays quiet when an automatic check is offline, but reports a manual one', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'table').mockImplementation(() => {});
    vi.spyOn(console, 'groupCollapsed').mockImplementation(() => {});
    vi.spyOn(console, 'groupEnd').mockImplementation(() => {});
    const offline = deps({ fetchVersion: async () => Promise.reject(new TypeError('Failed to fetch')) });
    const u = new Updater(offline);
    await u.check(false);
    expect(u.state.kind).toBe('idle');
    await u.check(true);
    expect(u.state).toMatchObject({ kind: 'error', message: 'Could not check for updates; try again later' });
  });

  it('does not start a second download while one is running or ready', async () => {
    const d = deps();
    const u = new Updater(d);
    await u.check();
    await u.check(true);
    u.downloaded();
    await u.check(true);
    expect(d.calls).toEqual(['download']);
  });

  it('waits silently when version.json is ahead of the published service worker', async () => {
    const d = deps({ requestDownload: async () => false });
    const u = new Updater(d);
    await u.check(false);
    expect(u.state.kind).toBe('idle');
  });

  it('a new version found by the service worker alone is offered without notes', () => {
    const u = new Updater(deps());
    u.downloaded();
    expect(u.state).toEqual({ kind: 'ready', remote: null });
  });
});
