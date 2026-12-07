import './style.css';
import { Mixer } from './audio/mixer';
import { Player, type Track } from './dj/player';
import { Library } from './library/library';
import { View } from './ui/view';
import { icon } from './ui/icons';
import { AppError } from './errors';
import { installGlobalErrorHandlers, reportError } from './error-center';

installGlobalErrorHandlers();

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
