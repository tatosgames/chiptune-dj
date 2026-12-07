import './style.css';
import { Mixer } from './audio/mixer';
import { Player, type Track } from './dj/player';
import { Library } from './library/library';
import { View } from './ui/view';
import { icon } from './ui/icons';
import { AppError } from './errors';
import { installGlobalErrorHandlers, reportError } from './error-center';
import { Updater } from './update/updater';
import { mountUpdateUi } from './ui/update-ui';

installGlobalErrorHandlers();
console.info(`[Chiptune DJ] build ${__BUILD_ID__} (${__BUILD_TIME__})`);

const app = document.getElementById('app')!;
const gate = document.createElement('div');
gate.className = 'gate';
const startBtn = document.createElement('button');
startBtn.className = 'icon-btn';
startBtn.append(icon('play'));
startBtn.setAttribute('aria-label', 'Avvia');
startBtn.disabled = true;
gate.append(startBtn);
document.body.append(gate);

const mixer = new Mixer();
const player = new Player(mixer);
const library = new Library();
let tracks: Track[] = [];

// Test hook: ?debug exposes the audio objects to automated browser tests.
if (new URLSearchParams(location.search).has('debug')) Object.assign(window, { __dj: { mixer, player } });

async function refreshTracks(): Promise<void> {
  const [set, local] = await Promise.all([library.setTracks(), library.localTracks()]);
  tracks = [...set, ...local];
  player.setPlaylist(tracks);
  view.setTracks(tracks);
}

const view = new View(app, player, mixer, {
  async onAddFiles(files) {
    try {
      await library.addFiles(files);
      await refreshTracks();
    } catch (err) {
      reportError(err, 'main.onAddFiles', { files: files.map((f) => f.name) });
    }
  },
  async onRemove(track) {
    try {
      await library.remove(track.id);
      await refreshTracks();
    } catch (err) {
      reportError(new AppError('STORAGE_FAILED', `${track.name} could not be removed`, { cause: err }), 'main.onRemove', { track: track.id });
    }
  },
});

function setupMediaSession() {
  if (!('mediaSession' in navigator)) return;
  const ms = navigator.mediaSession;
  ms.setActionHandler('play', () => player.togglePlay());
  ms.setActionHandler('pause', () => player.togglePlay());
  ms.setActionHandler('nexttrack', () => player.next());
  ms.setActionHandler('previoustrack', () => player.prev());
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
document.addEventListener('pointerdown', () => void mixer.unlock(), { passive: true });

startBtn.onclick = async () => {
  await mixer.unlock();
  gate.hidden = true;
  if (player.index < 0 && tracks.length) await player.playIndex(0);
};

(async () => {
  try {
    await mixer.init();
    await refreshTracks();
    setupMediaSession();
    startBtn.disabled = false;
  } catch (err) {
    startBtn.replaceChildren(icon('remove'));
    view.update();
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
// background and the user applies it from the banner (or it starts at the next app launch).
if ('serviceWorker' in navigator && !import.meta.env.DEV) {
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
        if (!registration) return false;
        await registration.update();
        return !!(registration.installing || registration.waiting);
      },
      applyUpdate: () => updateSW(true),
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
    const top = document.querySelector<HTMLElement>('.top');
    if (top) mountUpdateUi(top, updater);
    Object.assign(window, { __djUpdater: updater });
  });
}
