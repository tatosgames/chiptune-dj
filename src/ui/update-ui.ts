import { icon } from './icons';
import type { Updater } from '../update/updater';

/** Adds the update button to the header's button group, before its last button (Auto DJ). */
export function mountUpdateUi(group: HTMLElement, updater: Updater): void {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'icon-btn update-btn';
  button.onclick = () => void updater.apply();
  group.insertBefore(button, group.lastElementChild);

  const render = ({ kind }: Updater['state']) => {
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
  };
  updater.onChange(render);
  render(updater.state);
}
