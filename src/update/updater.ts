import { AppError } from '../errors';
import { reportError } from '../error-center';

/**
 * App updater, modelled on desktop auto-updaters (Tauri's latest.json) and Construct's offline worker:
 * 1. read `version.json` from the server (never cached) and compare its build with the running one
 * 2. if newer, ask the service worker to download the new version in the background
 * 3. when it is fully downloaded, offer a one-click update and reload
 */

type UpdateState = { kind: 'idle' | 'checking' | 'applying' | 'deferred' }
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
const RETRY_MS = 30_000;

export class Updater {
  state: UpdateState = { kind: 'idle' };
  private listeners = new Set<(s: UpdateState) => void>();
  private failures = 0;
  private retry?: ReturnType<typeof setTimeout>;
  private automatic = false;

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
    if (this.state.kind !== 'idle' && this.state.kind !== 'deferred') return;
    clearTimeout(this.retry);
    if (globalThis.navigator?.onLine === false) return;
    const checking = { kind: 'checking' } as const;
    this.set(checking);
    let remoteBuild: string | undefined;
    try {
      const remote = await this.deps.fetchVersion();
      if (this.state !== checking) return;
      if (!remote || typeof remote.build !== 'string' || !remote.build.trim()) throw new Error('Invalid version manifest');
      remoteBuild = remote.build;
      if (remoteBuild !== this.deps.currentBuild) await this.deps.requestDownload();
      this.failures = 0;
    } catch (err) {
      if (this.state !== checking) return;
      const first = ++this.failures === 1;
      reportError(new AppError('NETWORK_FAILED', 'Update check failed', { cause: err, details: { remoteBuild } }),
        'updater.check', { retry: first ? 'short-delay' : 'next-update-check' }, 'deferred');
      if (first) {
        if (this.automatic) this.retry = setTimeout(() => void this.check(), RETRY_MS);
      } else {
        // A missing manifest need not prevent the browser from checking sw.js directly.
        if (!remoteBuild) {
          try {
            await this.deps.requestDownload();
          } catch (cause) {
            reportError(new AppError('NETWORK_FAILED', 'Update download failed', { cause }),
              'updater.download', { retry: 'next-update-check' }, 'deferred');
          }
        }
        if (this.state === checking) this.set({ kind: 'deferred' });
      }
    } finally {
      // Only the waiting-worker event confirms success. An abandoned install can be retried.
      if (this.state === checking) this.set({ kind: 'idle' });
    }
  }

  /** Called by the service worker glue when a new version is fully downloaded and waiting. */
  downloaded(): void {
    if (this.state.kind === 'applying') return;
    clearTimeout(this.retry);
    this.failures = 0;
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
    if (this.state.kind === 'unavailable') this.set({ kind: 'idle' });
    this.automatic = true;
    const auto = () => void this.check();
    const onVisible = () => {
      if (document.visibilityState === 'visible') auto();
    };
    const timer = setInterval(auto, CHECK_INTERVAL_MS);
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('online', auto);
    auto();
    return () => {
      this.automatic = false;
      clearTimeout(this.retry);
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('online', auto);
    };
  }
}
