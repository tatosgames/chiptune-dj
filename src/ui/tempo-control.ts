import { MAX_TEMPO_RATE, MIN_TEMPO_RATE, type Player } from '../dj/player';
import './tempo-control.css';

function button(text: string, label?: string): HTMLButtonElement {
  const element = document.createElement('button');
  element.type = 'button';
  element.textContent = text;
  if (label) element.setAttribute('aria-label', label);
  return element;
}

function bpmLabel(bpm: number): string {
  return `${Math.round(bpm * 10) / 10} BPM`;
}

export class TempoControl {
  readonly element = document.createElement('div');
  private readonly trigger = button('BPM', 'Tempo');
  private readonly panel = document.createElement('section');
  private readonly slider = document.createElement('input');
  private readonly decrease = button('−', 'Decrease tempo by 1 BPM');
  private readonly increase = button('+', 'Increase tempo by 1 BPM');
  private readonly listeners = new AbortController();

  constructor(private readonly player: Player) {
    this.element.className = 'tempo-control';
    this.trigger.className = 'tempo-trigger';
    this.element.dataset.tutorial = 'tempo';
    this.trigger.setAttribute('aria-controls', 'tempo-panel');
    this.trigger.setAttribute('aria-expanded', 'false');
    this.trigger.onclick = () => this.setOpen(this.panel.hidden);

    this.panel.className = 'tempo-panel';
    this.panel.id = 'tempo-panel';
    this.panel.hidden = true;
    this.panel.setAttribute('aria-label', 'Tempo controls');
    this.decrease.onclick = () => this.adjustBy(-1);
    this.increase.onclick = () => this.adjustBy(1);
    this.slider.type = 'range';
    this.slider.step = '0.1';
    this.slider.setAttribute('aria-label', 'Target tempo in BPM');
    this.slider.oninput = () => this.player.setBpm(this.slider.valueAsNumber);
    this.panel.append(this.decrease, this.slider, this.increase);
    this.element.append(this.trigger, this.panel);

    // Let the range handle own its pointer even when the player card accepts drag gestures.
    this.element.onpointerdown = (event) => event.stopPropagation();
    const { signal } = this.listeners;
    document.addEventListener('pointerdown', (event) => {
      if (!this.panel.hidden && event.target instanceof Node && !this.element.contains(event.target)) this.setOpen(false);
    }, { signal });
    this.element.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape' || this.panel.hidden) return;
      event.preventDefault();
      event.stopPropagation();
      this.setOpen(false, true);
    }, { signal });
    this.element.addEventListener('focusout', (event) => {
      if (event.relatedTarget instanceof Node && !this.element.contains(event.relatedTarget)) this.setOpen(false);
    }, { signal });
  }

  update(): void {
    const { bpm, original, enabled } = this.player.tempoControl();
    this.trigger.disabled = !enabled;
    if (!enabled && !this.panel.hidden) this.setOpen(false);
    this.element.hidden = !(bpm > 0);
    if (this.element.hidden) return;
    const liveLabel = bpmLabel(bpm);
    if (this.trigger.textContent !== liveLabel) {
      this.trigger.textContent = liveLabel;
      this.trigger.setAttribute('aria-label', `Tempo: ${liveLabel}`);
    }

    if (this.panel.hidden) return;
    this.slider.setAttribute('aria-valuetext', liveLabel);
    const min = original * MIN_TEMPO_RATE;
    const max = original * MAX_TEMPO_RATE;
    this.slider.min = String(Math.ceil(min * 10) / 10);
    this.slider.max = String(Math.floor(max * 10) / 10);
    this.slider.valueAsNumber = bpm;
    this.decrease.disabled = bpm <= min + 1e-6;
    this.increase.disabled = bpm >= max - 1e-6;
  }

  destroy(): void {
    this.listeners.abort();
    this.element.remove();
  }

  private adjustBy(delta: number): void {
    const { bpm } = this.player.tempoControl();
    this.player.setBpm(bpm + delta);
  }

  private setOpen(open: boolean, returnFocus = false): void {
    this.panel.hidden = !open;
    this.trigger.setAttribute('aria-expanded', String(open));
    if (open) this.update();
    if (returnFocus) this.trigger.focus({ preventScroll: true });
  }
}
