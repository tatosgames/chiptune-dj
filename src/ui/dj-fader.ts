import type { Player } from '../dj/player';
import { icon } from './icons';
import './dj-fader.css';

const SYNC_SETTING = 'chiptune-dj.fader-sync';
/** Movement that turns a touch into a drag, so a tap never starts a transition. */
const THRESHOLD = 4;
/** Share of the fader covered by one arrow key press. */
const KEY_STEP = 0.05;

interface Drag {
  pointerId: number;
  x: number;
  /** Position when the cap was taken. */
  from: number;
  moved: boolean;
}

/**
 * Manual transition to the next track: the cap moves right only, and springs back once the new track plays alone.
 * Player owns the transition (grabFader, moveFader, releaseFader); this class only follows the finger.
 */
export class DjFader {
  readonly element = document.createElement('section');
  /** Opens the transition menu shared with Auto DJ; View owns the menu. */
  readonly transition = document.createElement('button');
  private readonly slider = document.createElement('div');
  private readonly cap = document.createElement('span');
  private readonly sync = document.createElement('button');
  private drag: Drag | null = null;
  /** The transition ended while the cap was still held: it waits at the end for the release. */
  private spent = false;
  private keyboard = false;
  private active = false;
  private position = 0;

  constructor(private readonly player: Player) {
    this.element.className = 'dj-fader';
    this.element.dataset.tutorial = 'fader';
    this.element.setAttribute('aria-label', 'Manual transition');

    const { slider } = this;
    slider.className = 'dj-fader-track';
    slider.setAttribute('role', 'slider');
    slider.setAttribute('aria-label', 'Transition to the next track');
    slider.setAttribute('aria-valuemin', '0');
    slider.setAttribute('aria-valuemax', '100');
    const rail = document.createElement('span');
    rail.className = 'dj-fader-rail';
    this.cap.className = 'dj-fader-cap';
    rail.append(this.cap);
    slider.append(icon('patternBack'), rail, icon('patternForward'));
    slider.onpointerdown = (event) => this.press(event);
    slider.onpointermove = (event) => this.move(event);
    slider.onpointerup = (event) => {
      // A quick release can land further than the last move event.
      this.move(event);
      if (this.drag?.pointerId === event.pointerId) this.release();
    };
    slider.onpointercancel = slider.onlostpointercapture = (event) => {
      if (this.drag?.pointerId === event.pointerId) this.release();
    };
    slider.onkeydown = (event) => this.key(event);
    slider.onkeyup = slider.onblur = () => {
      if (this.keyboard) this.release();
    };

    this.transition.type = this.sync.type = 'button';
    this.transition.className = 'dj-fader-transition icon-btn';
    this.transition.setAttribute('aria-haspopup', 'menu');
    this.transition.setAttribute('aria-expanded', 'false');
    this.sync.className = 'dj-fader-sync';
    this.sync.textContent = 'SYNC';
    this.sync.setAttribute('aria-label', 'Sync BPM with the next track');
    this.sync.title = 'Sync: the next track enters on the beat, at the BPM that is playing';
    try {
      if (localStorage.getItem(SYNC_SETTING) === 'off') player.setFaderSync(false);
    } catch {
      // No storage: on by default.
    }
    this.sync.onclick = () => {
      const on = !player.faderSync;
      player.setFaderSync(on);
      try {
        localStorage.setItem(SYNC_SETTING, on ? 'on' : 'off');
      } catch {
        // Not remembered, still applied.
      }
    };
    this.element.append(slider, this.transition, this.sync);
    this.update();
  }

  update(): void {
    const state = this.player.fader();
    const using = this.drag !== null || this.keyboard;
    if (using && this.active && !state.active) {
      // Finished under the finger, or cancelled by another action.
      this.spent = true;
      this.position = this.position >= 0.9 ? 1 : 0;
    }
    this.active = state.active;
    if (!this.spent) this.position = using ? Math.max(this.position, state.position) : state.position;

    const enabled = state.enabled || using;
    const percent = String(Math.round(this.position * 100));
    this.slider.tabIndex = enabled ? 0 : -1;
    this.slider.setAttribute('aria-disabled', String(!enabled));
    this.slider.setAttribute('aria-valuenow', percent);
    this.slider.classList.toggle('active', this.position > 0);
    this.slider.classList.toggle('waiting', state.waiting);
    // Only the way back is animated: while a transition runs the cap must match what is heard.
    this.slider.classList.toggle('resting', !using && !state.active);
    this.slider.style.setProperty('--position', String(this.position));
    this.sync.setAttribute('aria-pressed', String(this.player.faderSync));
  }

  destroy(): void {
    if (this.drag || this.keyboard) this.release();
    this.element.remove();
  }

  private press(event: PointerEvent): void {
    if (!event.isPrimary || event.button !== 0 || this.drag || this.keyboard || !this.player.fader().enabled) return;
    this.slider.setPointerCapture(event.pointerId);
    this.player.grabFader();
    const { position } = this.player.fader();
    this.position = position;
    this.drag = { pointerId: event.pointerId, x: event.clientX, from: position, moved: false };
    this.update();
  }

  private move(event: PointerEvent): void {
    const { drag } = this;
    if (!drag || drag.pointerId !== event.pointerId || this.spent) return;
    const distance = event.clientX - drag.x;
    if (!drag.moved && Math.abs(distance) < THRESHOLD) return;
    drag.moved = true;
    const travel = this.cap.parentElement!.clientWidth - this.cap.offsetWidth;
    this.moveTo(drag.from + distance / Math.max(1, travel));
  }

  private moveTo(position: number): void {
    this.position = Math.max(this.position, Math.min(1, position));
    this.player.moveFader(this.position);
    this.update();
  }

  private key(event: KeyboardEvent): void {
    const forward = event.key === 'ArrowRight' || event.key === 'ArrowUp';
    if ((!forward && event.key !== 'End') || this.drag) return;
    event.preventDefault();
    if (!this.keyboard) {
      if (event.repeat || !this.player.fader().enabled) return;
      this.player.grabFader();
      this.keyboard = true;
    }
    if (!this.spent) this.moveTo(forward ? this.position + KEY_STEP : 1);
  }

  private release(): void {
    this.drag = null;
    this.keyboard = false;
    this.spent = false;
    this.player.releaseFader();
    this.update();
  }
}
