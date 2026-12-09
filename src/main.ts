import './style.css';
import { Mixer } from './audio/mixer';
import { Player } from './dj/player';
import { Library } from './library/library';
import { LibraryController } from './library/controller';
import { View } from './ui/view';
import { icon } from './ui/icons';
import { AppError } from './errors';
import { installGlobalErrorHandlers, reportError } from './error-center';
import { Updater } from './update/updater';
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
  gate.append(startBtn);
  document.body.append(gate);

  const mixer = new Mixer();
  const player = new Player(mixer, !benchmarkMode);
  const collection = benchmarkMode ? undefined : new LibraryController(new Library(), player, mixer);

  // Test hook: ?debug exposes the audio objects to automated browser tests.
  if (params.has('debug')) {
    Object.assign(window, { __dj: { mixer, player, preview: collection?.preview } });
  }

  const view = new View(app, player, mixer, {
    onAddFiles: (files) => void collection?.addFiles(files),
    onRemove: (track) => collection?.removeFromQueue(track.id),
    onClearQueue: () => collection?.clearQueue(),
    onOpenLibrary: (opener) => collection?.open(opener),
  });

  // ?debug also shows the performance diagnostics overlay (src/ui/debug-overlay.ts).
  if (params.has('debug') && !benchmarkMode) mountDebugOverlay(mixer, view.visualizer);

  let shownPlaylist = player.playlist;
  player.onChange(() => {
    if (shownPlaylist === player.playlist) return;
    shownPlaylist = player.playlist;
    view.setTracks([...shownPlaylist]);
  });

  function setupMediaSession() {
    if (!('mediaSession' in navigator)) return;
    const ms = navigator.mediaSession;
    ms.setActionHandler('play', () => { if (!collection?.preview.busy && !player.playing) player.togglePlay(); });
    ms.setActionHandler('pause', () => { if (!collection?.preview.busy && player.playing) player.togglePlay(); });
    ms.setActionHandler('nexttrack', () => { if (!collection?.preview.busy) player.next(); });
    ms.setActionHandler('previoustrack', () => { if (!collection?.preview.busy) player.prev(); });
    player.onTrackChange(() => {
      const meta = mixer.meta[player.active];
      ms.metadata = new MediaMetadata({
        title: meta?.title || player.track?.name || 'Chiptune DJ',
        artist: meta?.format ?? '',
        album: 'Chiptune DJ',
      });
    });
    player.onChange(() => {
      ms.playbackState = player.playing ? 'playing' : 'paused';
    });
  }

  // The context can be interrupted by the OS (calls, other apps); resume on the next touch.
  if (!benchmarkMode) document.addEventListener('pointerdown', () => void mixer.unlock(), { passive: true });

  startBtn.onclick = async () => {
    await mixer.unlock();
    gate.hidden = true;
    if (player.index < 0 && player.playlist.length) await player.playIndex(0);
  };

  (async () => {
    try {
      await mixer.init();
      if (benchmarkMode) {
        const { mountBenchmark } = await import('./benchmark/benchmark');
        mountBenchmark({ app, gate, startBtn, player, mixer, visualizer: view.visualizer, params });
      } else {
        await collection?.init().catch((err) => reportError(err, 'main.library'));
        setupMediaSession();
      }
      startBtn.disabled = false;
    } catch (err) {
      startBtn.replaceChildren(icon('remove'));
      const info = reportError(
        err instanceof AppError ? err : new AppError('AUDIO_INIT_FAILED', 'Audio could not start in this browser', { cause: err }),
        'main.init',
      );
      const msg = document.createElement('div');
      msg.className = 'error';
      msg.textContent = info.message;
      gate.append(msg);
    }
  })();

  // PWA updates (src/update/updater.ts): version.json is checked at start, every 15 minutes, when the app
  // returns to the foreground and when back online; the service worker downloads the new version in the
  // background and the top-bar update button applies it and reloads the app.
  if ('serviceWorker' in navigator && !import.meta.env.DEV && !benchmarkMode) {
    void import('virtual:pwa-register').then(({ registerSW }) => {
      let registration: ServiceWorkerRegistration | undefined;
      const updater = new Updater({
        currentBuild: __BUILD_ID__,
        async fetchVersion() {
          const res = await fetch(`${import.meta.env.BASE_URL}version.json?t=${Date.now()}`, { cache: 'no-store' });
          if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
          return res.json();
        },
        async requestDownload() {
          if (registration && !registration.installing && !registration.waiting) await registration.update();
        },
        applyUpdate: async () => {
          // A page not controlled yet (first visit) or a worker that already activated: a plain reload loads it.
          if (!registration?.waiting || !navigator.serviceWorker.controller) {
            location.reload();
            return;
          }
          await updateSW(true); // tells the waiting worker to take over, then reloads
          setTimeout(() => location.reload(), 3000); // safety net if the reload event never comes
        },
      });
      const updateSW = registerSW({
        immediate: true,
        onNeedRefresh: () => updater.downloaded(),
        onRegisteredSW(_url, reg) {
          registration = reg;
          updater.startAutoCheck();
        },
        onRegisterError: (err) => reportError(err, 'main.serviceWorker'),
      });
      // Inside the header's button group, so the bar keeps one line on a phone.
      const actions = document.querySelector<HTMLElement>('.top-actions');
      if (actions) mountUpdateUi(actions, updater);
      Object.assign(window, { __djUpdater: updater });
    });
  }
}
