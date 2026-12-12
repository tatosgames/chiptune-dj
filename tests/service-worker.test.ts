import { afterEach, describe, expect, it, vi } from 'vitest';
import { errorHistory } from '../src/error-center';
import { activateWaitingWorker, registerOnReconnect, watchWaitingWorker } from '../src/update/service-worker';

function testRegistration() {
  return Object.assign(new EventTarget(), {
    active: null as ServiceWorker | null,
    waiting: null as ServiceWorker | null,
    installing: null as ServiceWorker | null,
  });
}

describe('service worker recovery', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('recovers without an online event and cancels pending retries on disposal', async () => {
    vi.useFakeTimers();
    const events = new EventTarget();
    const network = { events, isOnline: () => true };
    const register = vi.fn().mockRejectedValueOnce(new TypeError('timeout'))
      .mockRejectedValueOnce(new TypeError('timeout')).mockResolvedValue(testRegistration());
    const registered = vi.fn();
    const unavailable = vi.fn();
    registerOnReconnect(register, registered, network, unavailable);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(unavailable).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(900_000);
    expect(registered).toHaveBeenCalledOnce();
    const stop = registerOnReconnect(vi.fn().mockRejectedValue(new TypeError('timeout')), registered, network);
    await vi.advanceTimersByTimeAsync(1);
    stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('ignores registration completion and reconnect events after disposal', async () => {
    const registration = testRegistration() as unknown as ServiceWorkerRegistration;
    const registered = vi.fn();
    let finish!: (value: ServiceWorkerRegistration) => void;
    const register = vi.fn(() => new Promise<ServiceWorkerRegistration>((resolve) => { finish = resolve; }));
    const events = new EventTarget();
    const dispose = registerOnReconnect(register, registered, { events, isOnline: () => true });
    dispose();
    finish(registration);
    await Promise.resolve();
    events.dispatchEvent(new Event('offline'));
    events.dispatchEvent(new Event('online'));
    expect(registered).not.toHaveBeenCalled();
    expect(register).toHaveBeenCalledOnce();
  });

  it('unsubscribes from installing worker and registration events on disposal', () => {
    const registration = testRegistration();
    const worker = new EventTarget() as ServiceWorker;
    registration.active = registration.installing = worker;
    const available = vi.fn();
    const dispose = watchWaitingWorker(registration as unknown as ServiceWorkerRegistration, available);
    dispose();
    registration.waiting = worker;
    worker.dispatchEvent(new Event('statechange'));
    registration.dispatchEvent(new Event('updatefound'));
    expect(available).not.toHaveBeenCalled();
  });

  it('retries once per disconnect and stops listening after registration succeeds', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.spyOn(console, 'groupCollapsed').mockImplementation(() => {});
    vi.spyOn(console, 'groupEnd').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'table').mockImplementation(() => {});
    const registration = testRegistration() as unknown as ServiceWorkerRegistration;
    const registered = vi.fn();
    const register = vi.fn()
      .mockRejectedValueOnce(new TypeError('Network interrupted'))
      .mockRejectedValueOnce(new DOMException('Network interrupted', 'NetworkError'))
      .mockResolvedValueOnce(registration);
    const events = new EventTarget();
    let online = true;
    registerOnReconnect(register, registered, { events, isOnline: () => online });
    await Promise.resolve();
    expect(errorHistory().at(-1)?.outcome).toBe('deferred');

    const reconnect = async () => {
      online = false;
      events.dispatchEvent(new Event('offline'));
      online = true;
      events.dispatchEvent(new Event('online'));
      events.dispatchEvent(new Event('online'));
      await Promise.resolve();
    };
    await reconnect();
    expect(register).toHaveBeenCalledTimes(2);
    expect(registered).not.toHaveBeenCalled();
    await reconnect();
    expect(registered).toHaveBeenCalledExactlyOnceWith(registration);
    expect(errorHistory().at(-1)?.outcome).toBe('recovered');
    await reconnect();
    expect(register).toHaveBeenCalledTimes(3);
  });

  it('ignores install completion on first visit and offers an installed update', () => {
    const registration = testRegistration();
    const available = vi.fn();
    watchWaitingWorker(registration as unknown as ServiceWorkerRegistration, available);
    const worker = new EventTarget() as ServiceWorker;
    registration.installing = worker;
    registration.dispatchEvent(new Event('updatefound'));
    registration.waiting = worker;
    worker.dispatchEvent(new Event('statechange'));
    expect(available).not.toHaveBeenCalled();

    registration.active = worker;
    registration.waiting = null;
    const update = new EventTarget() as ServiceWorker;
    registration.installing = update;
    registration.dispatchEvent(new Event('updatefound'));
    registration.waiting = update;
    update.dispatchEvent(new Event('statechange'));
    expect(available).toHaveBeenCalledOnce();
  });

  it('does not retry a registration denied by the browser', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'groupCollapsed').mockImplementation(() => {});
    vi.spyOn(console, 'groupEnd').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'table').mockImplementation(() => {});
    const register = vi.fn().mockRejectedValue(new DOMException('Access denied', 'SecurityError'));
    const events = new EventTarget();
    const unavailable = vi.fn();
    registerOnReconnect(register, vi.fn(), { events, isOnline: () => true }, unavailable);
    await Promise.resolve();
    expect(errorHistory().at(-1)?.outcome).toBe('failed');
    expect(unavailable).toHaveBeenCalledExactlyOnceWith('Offline support could not be initialized');
    events.dispatchEvent(new Event('offline'));
    events.dispatchEvent(new Event('online'));
    expect(register).toHaveBeenCalledOnce();
  });

  it('waits for activation, including from an uncontrolled tab', async () => {
    const worker = Object.assign(new EventTarget(), { state: 'installed' as ServiceWorkerState, postMessage: vi.fn() });
    const activated = vi.fn();
    const update = activateWaitingWorker(worker as unknown as ServiceWorker).then(activated);
    expect(worker.postMessage).toHaveBeenCalledExactlyOnceWith({ type: 'SKIP_WAITING' });
    worker.state = 'activating';
    worker.dispatchEvent(new Event('statechange'));
    await Promise.resolve();
    expect(activated).not.toHaveBeenCalled();
    worker.state = 'activated';
    worker.dispatchEvent(new Event('statechange'));
    await update;
    expect(activated).toHaveBeenCalledOnce();
  });
});
