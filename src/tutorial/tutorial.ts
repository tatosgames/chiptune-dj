import { Spotlight } from './spotlight';
import { steps } from './steps';

function find(name: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(`[data-tutorial="${name}"]`);
}

/** Navigation is manual. UI changes can move the highlight, never the step. */
export class Tutorial {
  private index = -1;
  private readonly spotlight = new Spotlight({
    next: () => this.next(), back: () => this.back(), close: () => this.close(),
  });
  private readonly observer = new MutationObserver(() => this.render());
  private current?: { host: HTMLElement; target: HTMLElement | null; index: number; description: string };

  start(): void {
    if (this.index >= 0) return;
    document.addEventListener('keydown', this.escape, { capture: true });
    const dialog = find('library-dialog');
    if (dialog) this.observer.observe(dialog, {
      attributes: true, attributeFilter: ['open', 'hidden'], childList: true, subtree: true,
    });
    for (const name of ['tempo-panel', 'transitions', 'next', 'loop', 'channels', 'transport']) {
      const el = find(name);
      if (el) this.observer.observe(el, {
        attributes: true, attributeFilter: ['hidden', 'disabled'], childList: name === 'channels', subtree: name === 'transport',
      });
    }
    this.go(0);
  }

  next(): void {
    if (this.index < 0) return;
    if (this.index === steps.length - 1) this.close();
    else this.go(this.index + 1);
  }

  back(): void {
    if (this.index > 0) this.go(this.index - 1);
  }

  close(): void {
    if (this.index < 0) return;
    this.destroy();
    find(this.libraryOpen() ? 'return' : 'help')?.focus({ preventScroll: true });
  }

  destroy(): void {
    this.index = -1;
    this.current = undefined;
    this.observer.disconnect();
    document.removeEventListener('keydown', this.escape, { capture: true });
    this.spotlight.destroy();
  }

  private readonly escape = (event: KeyboardEvent) => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    this.close();
  };

  private libraryOpen(): boolean {
    return !!find('library-dialog')?.hasAttribute('open');
  }

  private go(index: number): void {
    this.index = index;
    const library = !!steps[index].library;
    if (library !== this.libraryOpen()) find(library ? 'library' : 'return')?.click();
    this.render();
  }

  private render(): void {
    const step = steps[this.index];
    if (!step) return;
    const open = this.libraryOpen();
    const host = open ? find('library-dialog')! : document.body;
    let description = step.text;
    let names = step.targets;
    if (open !== !!step.library) {
      if (open && names.includes('library')) {
        names = ['tabs'];
        description = 'This is your music library.';
      } else {
        names = [open ? 'return' : 'library'];
        description = open ? 'This takes you back to the player.' : 'This opens your library.';
      }
    }
    const target = names.map(find).find(el => el && el.offsetWidth && el.offsetHeight) ?? null;
    const name = target?.dataset.tutorial;
    if (step.fallback && names === step.targets && name === names.at(-1)) description = step.fallback;
    if (name === 'next' && target?.matches(':disabled')) {
      description = 'A mix needs another track in the queue.';
    } else if (name === 'loop' && target?.matches(':disabled')) {
      description = 'Loop repeats part of a loaded track.';
    } else if (name === 'transport' && !step.fallback && !target?.querySelector('button:enabled')) {
      description = 'Add music to the queue to start playing.';
    }
    const last = this.current;
    if (last?.index === this.index && last.target === target && last.host === host && last.description === description) return;
    if (last?.index !== this.index || last.host !== host) {
      target?.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
    }
    this.current = { index: this.index, host, target, description };
    this.spotlight.show(host, target, description, this.index, steps.length);
  }
}
