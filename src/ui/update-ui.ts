import { icon } from './icons';
import type { Updater } from '../update/updater';

/** Adds the update button to the header's button group, before its last button (Auto DJ). */
export function mountUpdateUi(group: HTMLElement, updater: Updater): () => void {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'icon-btn update-btn';
  button.onclick = () => void updater.apply();
  const status = document.createElement('span');
  status.className = 'update-status';
  status.setAttribute('role', 'status');
  const autoDj = group.lastElementChild;
  const retry = document.createElement('button');
  retry.type = 'button';
  retry.className = 'update-retry';
  retry.textContent = 'Update check failed · Retry';
  retry.onclick = () => void updater.check();
  group.parentElement?.after(status, retry);
  group.insertBefore(button, autoDj);

  const render = (state: Updater['state']) => {
    const { kind } = state;
    retry.hidden = kind !== 'deferred';
    const applying = kind === 'applying';
    const ready = kind === 'ready';
    button.hidden = !ready && !applying;
    button.disabled = applying;
    button.classList.toggle('ready', ready);
    button.classList.toggle('spin', applying);
    button.setAttribute('aria-busy', String(applying));
    const label = applying ? 'Updating…' : 'Update and reload';
    button.setAttribute('aria-label', label);
    button.title = label;
    button.replaceChildren(icon(applying ? 'refresh' : 'download'));
    status.textContent = state.kind === 'ready' || state.kind === 'unavailable' ? state.message ?? '' : '';
    status.hidden = !status.textContent;
  };
  const unsubscribe = updater.onChange(render);
  render(updater.state);
  return () => {
    unsubscribe();
    button.remove();
    status.remove();
    retry.remove();
  };
}
