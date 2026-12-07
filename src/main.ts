import './style.css';
import { Mixer } from './audio/mixer';
import { Player, type Track } from './dj/player';
import { Library } from './library/library';
import { View } from './ui/view';
import { icon } from './ui/icons';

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
    await library.addFiles(files);
    await refreshTracks();
  },
  async onRemove(track) {
    await library.remove(track.id);
    await refreshTracks();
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
    console.error(err);
    const msg = document.createElement('div');
    msg.className = 'error';
    msg.textContent = `Audio non disponibile: ${(err as Error).message}`;
    gate.append(msg);
  }
})();
