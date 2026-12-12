import { AppError, networkErrorKind } from '../errors';
import { reportError } from '../error-center';

/** A server outage does not necessarily trigger an offline/online event. */
export function registerOnReconnect(
  register: () => Promise<ServiceWorkerRegistration>,
  onRegistered: (registration: ServiceWorkerRegistration) => void,
  network: { events: EventTarget; isOnline(): boolean },
  onUnavailable?: (message: string) => void,
): () => void {
  let connection = 0;
  let wasOffline = !network.isOnline();
  let lastAttempt = -1;
  let pending = false;
  let firstError: unknown;
  let disposed = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let failures = 0;

  function stop() {
    clearTimeout(retry);
    network.events.removeEventListener('offline', disconnected);
    network.events.removeEventListener('online', reconnected);
  }

  function disconnected() {
    wasOffline = true;
  }

  function reconnected() {
    if (!wasOffline) return;
    wasOffline = false;
    connection++;
    void attempt();
  }

  async function attempt() {
    if (disposed || pending || lastAttempt === connection || !network.isOnline()) return;
    clearTimeout(retry);
    lastAttempt = connection;
    pending = true;
    let registration: ServiceWorkerRegistration;
    try {
      registration = await register();
    } catch (error) {
      if (disposed) return;
      const transient = networkErrorKind(error) === 'transient' ||
        (error instanceof DOMException ? error.name === 'AbortError' : !network.isOnline());
      if (!transient) stop();
      if (firstError === undefined || !transient) {
        firstError = error;
        const { message } = reportError(new AppError('NETWORK_FAILED', 'Offline support could not be initialized', { cause: error }),
          'main.serviceWorker', { retry: transient ? 'timer-or-reconnect' : undefined }, transient ? 'deferred' : 'failed');
        if (!transient) onUnavailable?.(message);
      }
      pending = false;
      if (!transient) return;
      failures++;
      if (lastAttempt !== connection) void attempt();
      else if (network.isOnline()) {
        if (failures === 2) onUnavailable?.('Updates unavailable. Retrying automatically.');
        retry = setTimeout(() => {
          lastAttempt = -1;
          void attempt();
        }, failures === 1 ? 30_000 : 15 * 60_000);
      }
      return;
    }
    stop();
    if (disposed) return;
    if (firstError !== undefined || lastAttempt > 0) {
      reportError(new AppError('NETWORK_FAILED', 'Offline support restored', { cause: firstError }),
        'main.serviceWorker', { used: 'service-worker-registration' }, 'recovered');
    }
    onRegistered(registration);
  }

  network.events.addEventListener('offline', disconnected);
  network.events.addEventListener('online', reconnected);
  void attempt();
  return () => {
    disposed = true;
    stop();
  };
}

/** A first install works silently. An installed update stays waiting for the update button. */
export function watchWaitingWorker(registration: ServiceWorkerRegistration, onWaiting: () => void): () => void {
  let offered: ServiceWorker | null = null;
  let installing: ServiceWorker | null = null;
  const check = () => {
    const waiting = registration.waiting;
    if (waiting && waiting !== offered && registration.active) {
      offered = waiting;
      onWaiting();
    }
  };
  const watch = () => {
    installing?.removeEventListener('statechange', check);
    installing = registration.installing;
    installing?.addEventListener('statechange', check);
    check();
  };
  registration.addEventListener('updatefound', watch);
  watch();
  return () => {
    registration.removeEventListener('updatefound', watch);
    installing?.removeEventListener('statechange', check);
  };
}

/** Activation includes precache cleanup. Wait for it before navigating, even from an uncontrolled tab. */
export function activateWaitingWorker(worker: ServiceWorker): Promise<void> {
  return new Promise((resolve, reject) => {
    function finish(error?: unknown) {
      clearTimeout(timeout);
      worker.removeEventListener('statechange', onState);
      if (error) reject(error);
      else resolve();
    }

    function onState() {
      if (worker.state === 'activated') finish();
      else if (worker.state === 'redundant') finish(new Error('The update worker stopped before activation'));
    }

    const timeout = setTimeout(() => finish(new Error('The update worker did not activate in time')), 10_000);
    worker.addEventListener('statechange', onState);
    try {
      if (worker.state === 'installed') worker.postMessage({ type: 'SKIP_WAITING' });
      onState();
    } catch (error) {
      finish(error);
    }
  });
}
