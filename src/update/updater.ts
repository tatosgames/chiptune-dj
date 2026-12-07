import { AppError } from '../errors';
import { reportError } from '../error-center';

/**
 * App updater, modelled on desktop auto-updaters (Tauri's latest.json) and Construct's offline worker:
 * 1. read `version.json` from the server (never cached) and compare its build with the running one
 * 2. if newer, ask the service worker to download the new version in the background
 * 3. when it is fully downloaded, offer it; the user applies it now (reload) or later (next app start)
 */

/** Contents of version.json, written by vite.config.ts at build time. */
export interface VersionInfo {
  version: string;
  build: string;
  date: string;
  notes: string;
}

export type UpdateState =
  | { kind: 'idle' }
  | { kind: 'checking'; manual: boolean }
  | { kind: 'upToDate'; checkedAt: number }
  | { kind: 'downloading'; remote: VersionInfo }
  | { kind: 'ready'; remote: VersionInfo | null }
  | { kind: 'error'; message: string };

export interface UpdaterDeps {
  currentBuild: string;
  /** Fetches version.json bypassing every cache. */
  fetchVersion(): Promise<VersionInfo>;
  /**
   * Asks the service worker to look for (and download) a new version.
   * Resolves false when the server does not serve the new files yet (Pages CDN still propagating).
   */
  requestDownload(): Promise<boolean>;
  /** Activates the downloaded version and reloads the page. */
  applyUpdate(): Promise<void>;
}

export const CHECK_INTERVAL_MS = 15 * 60 * 1000;

export class Updater {
  state: UpdateState = { kind: 'idle' };
  private remote: VersionInfo | null = null;
  private listeners = new Set<(s: UpdateState) => void>();

  constructor(private deps: UpdaterDeps) {}

  onChange(fn: (s: UpdateState) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private set(state: UpdateState) {
    this.state = state;
    for (const fn of this.listeners) fn(state);
  }

  /** Checks for a new version. Automatic checks are silent when nothing changed or the network is down. */
  async check(manual = false): Promise<void> {
    if (this.state.kind === 'checking' || this.state.kind === 'downloading' || this.state.kind === 'ready') return;
    this.set({ kind: 'checking', manual });
    let remote: VersionInfo;
    try {
      remote = await this.deps.fetchVersion();
    } catch (err) {
      if (manual) {
        const info = reportError(new AppError('NETWORK_FAILED', 'Could not check for updates; try again later', { cause: err }), 'updater.check');
        this.set({ kind: 'error', message: info.message });
      } else {
        this.set({ kind: 'idle' });
      }
      return;
    }
    if (!remote.build || remote.build === this.deps.currentBuild) {
      this.set({ kind: 'upToDate', checkedAt: Date.now() });
      return;
    }
    this.remote = remote;
    this.set({ kind: 'downloading', remote });
    try {
      const found = await this.deps.requestDownload();
      if (!found) {
        // version.json is ahead of the published files: try again at the next check.
        this.remote = null;
        if (manual) {
          const info = reportError(new AppError('NETWORK_FAILED', 'A new version is still being published; try again in a minute', { details: { remote } }), 'updater.download');
          this.set({ kind: 'error', message: info.message });
        } else {
          this.set({ kind: 'idle' });
        }
        return;
      }
    } catch (err) {
      const info = reportError(new AppError('NETWORK_FAILED', 'The new version could not be downloaded', { cause: err, details: { remote } }), 'updater.download');
      this.set({ kind: 'error', message: info.message });
    }
  }

  /** Called by the service worker glue when a new version is fully downloaded and waiting. */
  downloaded(): void {
    this.set({ kind: 'ready', remote: this.remote });
  }

  async apply(): Promise<void> {
    if (this.state.kind !== 'ready') return;
    try {
      await this.deps.applyUpdate();
    } catch (err) {
      const info = reportError(new AppError('UNEXPECTED', 'The update could not be applied; reopen the app', { cause: err }), 'updater.apply');
      this.set({ kind: 'error', message: info.message });
    }
  }

  /** Starts automatic checks: now, every 15 minutes, when the app comes back to the foreground and when back online. */
  startAutoCheck(): () => void {
    const auto = () => void this.check(false);
    const onVisible = () => {
      if (document.visibilityState === 'visible') auto();
    };
    const timer = setInterval(auto, CHECK_INTERVAL_MS);
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('online', auto);
    auto();
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('online', auto);
    };
  }
}
