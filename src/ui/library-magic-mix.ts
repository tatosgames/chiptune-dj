import type { MagicMixAction, MagicMixViewState } from '../library/magic-mix';
import type { IconName } from './icons';
import { button, el } from './library-dom';

type MagicMixControl = Exclude<MagicMixAction, 'replace'>;

export class LibraryMagicMixControls {
  readonly element = el('div', 'library-magic-toolbar');
  private readonly generate = this.createButton('generate', 'New Mix', 'transitionAuto');
  private readonly play = this.createButton('play', 'Play Mix', 'play');
  private readonly remove = this.createButton('remove', 'Remove Mix', 'remove');
  private readonly preload = this.createButton('preload', 'Preload 8', 'importFile');
  private readonly download = this.createButton('download', 'Download for offline', 'download');
  private readonly cancel = this.createButton('cancel', 'Cancel download', 'remove');

  constructor(private readonly onAction: (action: MagicMixControl) => void) {
    this.element.setAttribute('role', 'group');
    this.element.setAttribute('aria-label', 'Magic Mix controls');
    this.element.append(this.generate, this.play, this.remove, this.preload, this.download, this.cancel);
  }

  render(mix: MagicMixViewState | undefined, onlineAvailable: boolean): void {
    const count = mix?.tracks.length ?? 0;
    const remaining = count - (mix?.active ? mix.consumed + Number(!!mix.playingId) : 0);
    const busy = !!mix?.busy;
    const downloading = !!mix?.downloading;

    this.generate.disabled = busy || !onlineAvailable;
    this.play.hidden = !count;
    this.play.disabled = busy || !!mix?.active;
    this.remove.hidden = !mix?.active;
    this.preload.hidden = !count;
    this.preload.disabled = busy || downloading || !remaining || !onlineAvailable;
    this.download.hidden = !count;
    this.download.disabled = busy || downloading || !onlineAvailable || (mix?.offline.length ?? 0) >= count;
    this.cancel.hidden = !downloading;
  }

  private createButton(action: MagicMixControl, label: string, glyph: IconName): HTMLButtonElement {
    const control = button(label, `library-magic-action library-magic-${action}`, glyph);
    control.append(el('span', '', label));
    control.onclick = () => this.onAction(action);
    return control;
  }
}

export function magicMixSummary(mix: MagicMixViewState | undefined, count: number): string {
  const parts = [`${count} ${count === 1 ? 'track' : 'tracks'}`];
  if (mix?.active) parts.push(`${mix.consumed} played`);
  if (mix?.ready.length) parts.push(`${mix.ready.length} ready`);
  if (mix?.savingOffline || mix?.offline.length) parts.push(`${mix.offline.length}/${count} offline`);
  return parts.join(' · ');
}
