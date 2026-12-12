import type { MagicMixAction, MagicMixViewState } from '../library/magic-mix';
import type { IconName } from './icons';
import { button, el } from './library-dom';
import { showDownloads, type ManageDownloads } from './library-downloads';

export class LibraryMagicMixControls {
  readonly element = el('div', 'library-actions library-magic-actions');
  private readonly generate = button('New Mix', 'library-new-mix', 'transitionAuto');
  private readonly options = button('Magic Mix options', 'library-heading-icon', 'more');
  private readonly menu = el('div', 'library-actions-menu');
  private readonly preload = this.actionButton('preload', 'Preload 8', 'importFile');
  private readonly download = this.actionButton('download', 'Download for offline', 'download');
  private readonly cancel = this.actionButton('cancel', 'Cancel download', 'remove');

  private readonly manage = button('Manage downloads', 'library-text-action', 'library');

  constructor(private readonly onAction: (action: MagicMixAction) => void, manageDownloads?: ManageDownloads) {
    this.element.setAttribute('role', 'group');
    this.element.setAttribute('aria-label', 'Magic Mix controls');
    this.generate.append(el('span', '', 'New Mix'));
    this.generate.onclick = () => {
      this.closeMenu();
      this.onAction('generate');
    };
    this.menu.id = 'library-magic-options';
    this.menu.setAttribute('role', 'group');
    this.menu.setAttribute('aria-label', 'Magic Mix downloads');
    this.menu.append(this.preload, this.download, this.cancel);
    if (manageDownloads) {
      this.manage.append(el('span', '', 'Manage downloads'));
      this.manage.onclick = () => {
        this.closeMenu(true);
        showDownloads(this.element, manageDownloads);
      };
      this.menu.append(this.manage);
    }
    this.options.title = 'Magic Mix options';
    this.options.setAttribute('aria-controls', this.menu.id);
    this.options.setAttribute('aria-expanded', 'false');
    this.options.onclick = () => {
      if (this.closeMenu()) return;
      this.menu.hidden = false;
      this.options.setAttribute('aria-expanded', 'true');
    };
    this.menu.hidden = true;
    this.element.append(this.generate, this.options, this.menu);
  }

  closeMenu(restoreFocus = false): boolean {
    if (this.menu.hidden) return false;
    this.menu.hidden = true;
    this.options.setAttribute('aria-expanded', 'false');
    if (restoreFocus) this.options.focus();
    return true;
  }

  render(mix: MagicMixViewState | undefined, onlineAvailable: boolean, selected: ReadonlySet<string>): void {
    const tracks = mix?.tracks ?? [];
    const scope = selected.size ? tracks.filter(({ id }) => selected.has(id)) : tracks;
    const busy = !!mix?.busy;
    const downloading = !!mix?.downloading;
    const offline = new Set(mix?.offline);

    this.generate.disabled = busy || !onlineAvailable;
    this.options.hidden = tracks.length === 0 && !this.manage.parentNode;
    this.manage.disabled = busy || downloading;
    if (this.options.hidden) this.closeMenu();
    this.preload.disabled = busy || downloading || !onlineAvailable || scope.length === 0;
    this.download.disabled = this.preload.disabled || scope.every(({ id }) => offline.has(id));
    this.cancel.hidden = !downloading;
  }

  private actionButton(action: MagicMixAction, label: string, glyph: IconName): HTMLButtonElement {
    const control = button(label, 'library-text-action', glyph);
    control.append(el('span', '', label));
    control.onclick = () => {
      this.closeMenu(true);
      this.onAction(action);
    };
    return control;
  }
}

export function magicMixSummary(mix: MagicMixViewState | undefined, count: number): string {
  const parts = [`${count} ${count === 1 ? 'track' : 'tracks'}`];
  if (mix?.ready.length) parts.push(`${mix.ready.length} ready`);
  if (mix?.savingOffline || mix?.offline.length) parts.push(`${mix.offline.length}/${mix.tracks.length} offline`);
  return parts.join(' · ');
}
