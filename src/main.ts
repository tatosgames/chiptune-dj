import './style.css';
import { Mixer } from './audio/mixer';
import { Player } from './dj/player';
import { Library } from './library/library';
import { LibraryController } from './library/controller';
import { View } from './ui/view';
import { Tutorial } from './tutorial/tutorial';
import { icon } from './ui/icons';
import { AppError } from './errors';
import { installGlobalErrorHandlers, reportError } from './error-center';
import { Updater } from './update/updater';
import { activateWaitingWorker, registerOnReconnect, watchWaitingWorker } from './update/service-worker';
import { mountUpdateUi } from './ui/update-ui';
import { mountDebugOverlay } from './ui/debug-overlay';

installGlobalErrorHandlers();
console.info(`[Chiptune DJ] build ${__BUILD_ID__} (${__BUILD_TIME__})`);

const app = document.getElementById('app')!;
const params = new URLSearchParams(location.search);
const benchmarkMode = params.has('benchmark');
if (params.get('benchmark') === 'ab' || (params.get('benchmark') === 'runner' && params.get('suite') === 'ab')) {
  void import('./benchmark/latency-ab').then(({ mountLatencyAB }) => mountLatencyAB(app, params));
} else {
  mountPlayer();
}

function mountPlayer() {
  const gate = document.createElement('div');
  gate.className = 'gate';
  const startBtn = document.createElement('button');
  startBtn.className = 'icon-btn';
  startBtn.append(icon('play'));
  startBtn.setAttribute('aria-label', 'Start audio');
  startBtn.disabled = true;
  const startError = document.createElement('div');
  startError.className = 'error';
  startError.hidden = true;
  startError.setAttribute('role', 'status');
  gate.append(startBtn, startError);
  document.body.append(gate);

  function showStartError(error: unknown) {
    startBtn.replaceChildren(icon('remove'));
    const info = reportError(
      error instanceof AppError ? error : new AppError('AUDIO_INIT_FAILED', 'Audio could not start in this browser', { cause: error }),
      'main.init', {}, 'failed',
    );
    startError.textContent = info.message;
    startError.hidden = false;
  }

  let mixer: Mixer;
  try {
    mixer = new Mixer();
  } catch (error) {
    showStartError(error);
    return;
  }
  const library = benchmarkMode ? undefined : new Library();
  const player = new Player(mixer, !benchmarkMode, library?.bundledTitles);
  const collection = library && new LibraryController(library, player, mixer);
  const lifetime = new AbortController();
  const { signal } = lifetime;
  const disconnect: (() => void)[] = [];
  let audioReady = false;

  // Test hook: ?debug exposes the audio objects to automated browser tests.
  if (params.has('debug')) {
    Object.assign(window, { __dj: { mixer, player, preview: collection?.preview } });
  }

  const tutorial = benchmarkMode ? undefined : new Tutorial();
  if (tutorial) disconnect.push(() => tutorial.destroy());
  const view = new View(app, player, mixer, {
    onTutorial: tutorial && (() => tutorial.start()),
    onAddFiles: (files) => void collection?.addFiles(files),
    onRemove: (track) => collection?.removeFromQueue(track.id),
    onClearQueue: () => collection?.clearQueue(),
    onOpenLibrary: (opener) => collection?.open(opener),
  });
  if (collection) collection.onDownloadProgress = (saved, total) => view.setDownloadProgress(saved, total);

  // ?debug also shows the performance diagnostics overlay (src/ui/debug-overlay.ts).
  if (params.has('debug') && !benchmarkMode) disconnect.push(mountDebugOverlay(mixer, view.visualizer));

  let shownPlaylist = player.playlist;
  disconnect.push(player.onChange(() => {
    if (shownPlaylist === player.playlist) return;
    shownPlaylist = player.playlist;
    view.setTracks([...shownPlaylist]);
  }));

  function setupMediaSession() {
    if (!('mediaSession' in navigator)) return;
    const ms = navigator.mediaSession;
    function bind(action: MediaSessionAction, handler: MediaSessionActionHandler) {
      ms.setActionHandler(action, handler);
      disconnect.push(() => ms.setActionHandler(action, null));
    }
    bind('play', () => { if (!collection?.preview.busy && !player.playing) player.togglePlay(); });
    bind('pause', () => { if (!collection?.preview.busy && player.playing) player.togglePlay(); });
    bind('nexttrack', () => { if (!collection?.preview.busy) player.next(); });
    bind('previoustrack', () => { if (!collection?.preview.busy) player.prev(); });
    disconnect.push(player.onTrackChange(() => {
      const meta = mixer.meta[player.active];
      ms.metadata = new MediaMetadata({
        title: meta?.title || player.track?.name || 'Chiptune DJ',
        artist: meta?.format ?? '',
        album: 'Chiptune DJ',
      });
    }));
    disconnect.push(player.onChange(() => {
      ms.playbackState = player.playing ? 'playing' : 'paused';
    }));
  }

  // The context can be interrupted by the OS (calls, other apps); resume on the next touch.
  if (!benchmarkMode) {
    const networkChanged = () => player.networkChanged();
    window.addEventListener('online', networkChanged, { signal });
    window.addEventListener('offline', networkChanged, { signal });
    document.addEventListener('pointerdown', () => {
      if (gate.hidden) void mixer.unlock().catch(() => {
        if (signal.aborted) return;
        startBtn.setAttribute('aria-label', 'Resume');
        gate.hidden = false;
      });
    }, { passive: true, signal });
  }

  startBtn.onclick = async () => {
    try {
      await mixer.unlock();
      if (mixer.ctx.state !== 'running') throw new Error('Audio context is not running');
    } catch (cause) {
      if (signal.aborted) return;
      const info = reportError(new AppError('AUDIO_INIT_FAILED', 'Tap Resume to enable audio', { cause }),
        'main.unlock', { retry: 'user-gesture' }, 'deferred');
      startBtn.setAttribute('aria-label', 'Resume');
      startError.textContent = info.message;
      startError.hidden = false;
      return;
    }
    if (signal.aborted) return;
    startError.hidden = true;
    gate.hidden = true;
    if (player.index < 0 && player.playlist.length) await player.playIndex(0);
  };

  (async () => {
    try {
      await mixer.init();
      if (signal.aborted) return;
      audioReady = true;
      if (benchmarkMode) {
        const { mountBenchmark } = await import('./benchmark/benchmark');
        if (signal.aborted) return;
        mountBenchmark({ app, gate, startBtn, player, mixer, visualizer: view.visualizer, params });
      } else {
        await collection?.init().catch((err) => reportError(err, 'main.library'));
        if (signal.aborted) return;
        setupMediaSession();
      }
      startBtn.disabled = false;
    } catch (err) {
      if (signal.aborted) return;
      showStartError(err);
      void mixer.close().catch(() => {});
    }
  })();

  window.addEventListener('pagehide', (event) => {
    if (event.persisted) return;
    lifetime.abort();
    for (const dispose of disconnect.splice(0)) dispose();
    collection?.dispose();
    view.dispose();
    gate.remove();
    if (params.has('debug')) Reflect.deleteProperty(window, '__dj');
    if (audioReady && mixer.ctx.state !== 'closed') player.stop();
    void mixer.close().catch((error) => reportError(error, 'main.close'));
  }, { signal });

  // PWA updates (src/update/updater.ts): version.json is checked at start, every 15 minutes, when the app
  // returns to the foreground and when back online; the service worker downloads the new version in the
  // background and the top-bar update button applies it and reloads the app.
  if ('serviceWorker' in navigator && !import.meta.env.DEV && !benchmarkMode) {
    disconnect.push(mountUpdates(navigator.serviceWorker));
  }
}

function mountUpdates(serviceWorkers: ServiceWorkerContainer) {
  let registration: ServiceWorkerRegistration | undefined;
  const updater = new Updater({
    currentBuild: __BUILD_ID__,
    async fetchVersion() {
      const res = await fetch(`${import.meta.env.BASE_URL}version.json?t=${Date.now()}`, {
        cache: 'no-store', signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
      return res.json();
    },
    async requestDownload() {
      if (registration && !registration.installing && !registration.waiting) await registration.update();
    },
    applyUpdate: async () => {
      const waiting = registration?.waiting;
      if (waiting) await activateWaitingWorker(waiting);
      location.reload();
    },
  });
  const disconnect: (() => void)[] = [];
  disconnect.push(registerOnReconnect(() => serviceWorkers.register(`${import.meta.env.BASE_URL}sw.js`), (reg) => {
    registration = reg;
    disconnect.push(watchWaitingWorker(reg, () => updater.downloaded()), updater.startAutoCheck());
  }, { events: window, isOnline: () => navigator.onLine }, (message) => updater.unavailable(message)));
  const actions = document.querySelector<HTMLElement>('.top-actions');
  if (actions) disconnect.push(mountUpdateUi(actions, updater));
  Object.assign(window, { __djUpdater: updater });
  return () => {
    for (const dispose of disconnect.splice(0)) dispose();
    Reflect.deleteProperty(window, '__djUpdater');
  };
}
