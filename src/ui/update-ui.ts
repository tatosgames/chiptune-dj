import { icon, type IconName } from './icons';
import type { Updater, UpdateState } from '../update/updater';
import type { Player } from '../dj/player';

/**
 * Update button in the top bar plus a banner when a new version is ready.
 * Button: tap to check now; it shows checking, downloading, ready (dot), up to date and error states.
 * Banner: new version, build and notes, with "Aggiorna" (available during a pause) and "Più tardi".
 */
export function mountUpdateUi(top: HTMLElement, updater: Updater, player: Pick<Player, 'playing' | 'onChange'>): void {
  const btn = document.createElement('button');
  btn.className = 'icon-btn update-btn';
  const banner = document.createElement('section');
  banner.className = 'card update-banner';
  banner.hidden = true;
  const title = document.createElement('div');
  title.className = 'update-title';
  const notes = document.createElement('div');
  notes.className = 'update-notes';
  const actions = document.createElement('div');
  actions.className = 'row';
  const now = document.createElement('button');
  now.className = 'update-now';
  now.textContent = 'Aggiorna';
  const updateAvailability = () => {
    now.disabled = player.playing;
    now.title = player.playing ? 'Metti in pausa per aggiornare' : '';
  };
  player.onChange(updateAvailability);
  updateAvailability();
  const later = document.createElement('button');
  later.textContent = 'Più tardi';
  actions.append(later, now);
  banner.append(title, notes, actions);

  top.insertBefore(btn, top.lastElementChild);
  top.after(banner);

  let dismissed = false;
  let showCheckUntil = 0;

  const render = (s: UpdateState) => {
    let name: IconName = 'refresh';
    let label = 'Controlla aggiornamenti';
    btn.classList.remove('spin', 'ready', 'failed');
    switch (s.kind) {
      case 'checking':
        btn.classList.add('spin');
        label = 'Controllo aggiornamenti in corso';
        break;
      case 'downloading':
        name = 'download';
        btn.classList.add('spin');
        label = `Download versione ${s.remote.version} (${s.remote.build})`;
        break;
      case 'ready':
        name = 'download';
        btn.classList.add('ready');
        label = 'Nuova versione pronta';
        break;
      case 'upToDate':
        if (Date.now() < showCheckUntil) name = 'check';
        label = 'App aggiornata, controlla di nuovo';
        break;
      case 'error':
        name = 'alert';
        btn.classList.add('failed');
        label = s.message;
        break;
    }
    btn.replaceChildren(icon(name));
    btn.setAttribute('aria-label', label);
    btn.title = label;

    banner.hidden = s.kind !== 'ready' || dismissed;
    if (s.kind === 'ready') {
      const r = s.remote;
      title.textContent = r ? `Versione ${r.version} · ${r.build}` : 'Nuova versione';
      notes.textContent = r?.notes ?? '';
      notes.hidden = !r?.notes;
    }
  };

  btn.onclick = () => {
    if (updater.state.kind === 'ready') {
      dismissed = false;
      render(updater.state);
      return;
    }
    showCheckUntil = Date.now() + 3000;
    void updater.check(true).then(() => setTimeout(() => render(updater.state), 3100));
  };
  now.onclick = () => void updater.apply();
  later.onclick = () => {
    dismissed = true;
    render(updater.state);
  };

  updater.onChange(render);
  render(updater.state);
}
