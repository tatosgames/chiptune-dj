import { AppError } from '../errors';
import { reportError } from '../error-center';

/**
 * App updater, modelled on desktop auto-updaters (Tauri's latest.json) and Construct's offline worker:
 * 1. read `version.json` from the server (never cached) and compare its build with the running one
 * 2. if newer, ask the service worker to download the new version in the background
 * 3. when it is fully downloaded, offer a one-click update and reload
 */

type UpdateState = { kind: 'idle' | 'checking' | 'applying' }
  | { kind: 'ready'; message?: string }
  | { kind: 'unavailable'; message: string };

export interface UpdaterDeps {
  currentBuild: string;
  /** Fetches version.json bypassing every cache. */
  fetchVersion(): Promise<{ build: string }>;
  /** Asks the service worker to look for a new version. */
  requestDownload(): Promise<void>;
  /** Activates the downloaded version and reloads the page. */
  applyUpdate(): Promise<void>;
}

const CHECK_INTERVAL_MS = 15 * 60 * 1000;

export class Updater {
  state: UpdateState = { kind: 'idle' };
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

  async check(): Promise<void> {
    if (this.state.kind !== 'idle') return;
    const checking = { kind: 'checking' } as const;
    this.set(checking);
    // Offline version checks are retried on the next timer or online event.
    const remote = await this.deps.fetchVersion().catch(() => null);
    try {
      if (this.state === checking && remote?.build && remote.build !== this.deps.currentBuild) {
        await this.deps.requestDownload();
      }
    } catch (err) {
      reportError(new AppError('NETWORK_FAILED', 'The new version could not be downloaded', { cause: err, details: { remote } }),
        'updater.download', { retry: 'next-update-check' }, 'deferred');
    } finally {
      // Only the waiting-worker event confirms success. An abandoned install can be retried.
      if (this.state === checking) this.set({ kind: 'idle' });
    }
  }

  /** Called by the service worker glue when a new version is fully downloaded and waiting. */
  downloaded(): void {
    if (this.state.kind === 'applying') return;
    this.set({ kind: 'ready' });
  }

  unavailable(message: string): void {
    this.set({ kind: 'unavailable', message });
  }

  async apply(): Promise<void> {
    if (this.state.kind !== 'ready') return;
    const ready = this.state;
    this.set({ kind: 'applying' });
    try {
      await this.deps.applyUpdate();
    } catch (err) {
      const { message } = reportError(new AppError('UNEXPECTED', 'Could not apply the update. Try again.', { cause: err }),
        'updater.apply', {}, 'failed');
      this.set({ ...ready, message });
    }
  }

  /** Starts automatic checks: now, every 15 minutes, when the app comes back to the foreground and when back online. */
  startAutoCheck(): () => void {
    const auto = () => void this.check();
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
