import type { Player } from '../dj/player';

interface TimelineState {
  length: number;
  order: number;
  canSeek: boolean;
  baseBpm: number;
}

interface Drag {
  pointerId: number;
  x: number;
  y: number;
  rate: number;
  axis?: 'seek' | 'tempo';
  position?: number;
}

const THRESHOLD = 8;

/** The card accepts drags. Only the narrow position strip also accepts taps. */
export class VisualTimeline {
  private readonly element = document.createElement('div');
  private readonly feedback = document.createElement('div');
  private readonly card: HTMLElement;
  private drag: Drag | null = null;

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly state: () => TimelineState,
    private readonly player: Player,
  ) {
    this.card = canvas.parentElement!;
    const wrapper = document.createElement('div');
    const timeline = this.element;
    wrapper.className = 'visual-wrap';
    canvas.replaceWith(wrapper);
    wrapper.append(canvas, timeline, this.feedback);
    this.feedback.className = 'gesture-feedback';
    timeline.className = 'visual-timeline';
    timeline.setAttribute('role', 'slider');
    timeline.setAttribute('aria-label', 'Track position');
    timeline.setAttribute('aria-valuemin', '1');
    this.update();

    this.card.onpointerdown = (ev) => {
      if (!ev.isPrimary || ev.button !== 0 || this.drag || (ev.target as Element).closest('button, select')) return;
      const { length, canSeek } = this.state();
      if (!length || (!canSeek && !player.canAdjustTempo)) return;
      this.card.setPointerCapture(ev.pointerId);
      this.drag = {
        pointerId: ev.pointerId, x: ev.clientX, y: ev.clientY, rate: player.tempoRate,
        position: canSeek && ev.target === timeline ? this.positionAt(ev.clientX, length) : undefined,
      };
      this.update();
    };
    this.card.onpointermove = (ev) => this.move(ev);
    this.card.onpointerup = (ev) => {
      if (this.drag?.pointerId !== ev.pointerId) return;
      this.move(ev);
      const position = this.drag.position;
      this.cancelScrub();
      if (position === undefined || !this.state().canSeek) return;
      const order = Math.floor(position);
      void player.seek(order, position - order);
    };
    const cancelPointer = (ev: PointerEvent) => {
      if (this.drag?.pointerId === ev.pointerId) this.cancelScrub();
    };
    this.card.onpointercancel = this.card.onlostpointercapture = cancelPointer;
    timeline.onkeydown = (ev) => {
      const state = this.state();
      if (!state.length || this.drag) return;
      if (player.canAdjustTempo && ['ArrowUp', 'ArrowDown', '0'].includes(ev.key)) {
        ev.preventDefault();
        const step = 1 / (state.baseBpm || 100);
        player.setTempoRate(ev.key === '0' ? 1 : player.tempoRate + (ev.key === 'ArrowUp' ? step : -step));
        return;
      }
      if (!state.canSeek) return;
      let order = state.order;
      switch (ev.key) {
        case 'ArrowLeft': order--; break;
        case 'ArrowRight': order++; break;
        case 'Home': order = 0; break;
        case 'End': order = state.length - 1; break;
        default: return;
      }
      ev.preventDefault();
      void player.seek(Math.max(0, Math.min(state.length - 1, order)), 0);
    };
  }

  private move(ev: PointerEvent): void {
    const drag = this.drag;
    if (!drag || drag.pointerId !== ev.pointerId) return;
    const dx = Math.abs(ev.clientX - drag.x);
    const dy = drag.y - ev.clientY;
    if (!drag.axis) {
      if (Math.max(dx, Math.abs(dy)) < THRESHOLD) return;
      drag.axis = dx >= Math.abs(dy) ? 'seek' : 'tempo';
      drag.position = undefined;
    }
    const { length, canSeek } = this.state();
    if (drag.axis === 'seek' && canSeek) {
      drag.position = this.positionAt(ev.clientX, length);
    } else if (drag.axis === 'tempo' && this.player.canAdjustTempo) {
      // Four CSS pixels per percentage point, with a neutral zone around the origin.
      const distance = Math.sign(dy) * Math.max(0, Math.abs(dy) - THRESHOLD);
      this.player.setTempoRate(drag.rate + distance / 400);
    }
    this.update();
  }

  get scrubPosition(): number | undefined {
    return this.drag?.position;
  }

  dispose(): void {
    this.cancelScrub();
    this.card.onpointerdown = this.card.onpointermove = this.card.onpointerup = null;
    this.card.onpointercancel = this.card.onlostpointercapture = this.element.onkeydown = null;
    const wrapper = this.element.parentElement;
    if (wrapper?.parentNode) wrapper.replaceWith(this.canvas);
  }

  private positionAt(clientX: number, length: number): number {
    const { left, width } = this.element.getBoundingClientRect();
    const position = width > 0 ? (clientX - left) / width * length : 0;
    return Math.max(0, Math.min(length - 0.000001, position));
  }

  cancelScrub(): void {
    if (!this.drag) return;
    const { pointerId } = this.drag;
    this.drag = null;
    if (this.card.hasPointerCapture(pointerId)) this.card.releasePointerCapture(pointerId);
    this.update();
  }

  update(): void {
    const { length, order, canSeek, baseBpm } = this.state();
    const target = this.scrubPosition;
    const position = target === undefined ? order : Math.floor(target);
    const enabled = length > 0 && canSeek;
    const maximum = Math.max(1, length);
    this.card.classList.toggle('gestures', enabled || this.player.canAdjustTempo);
    this.element.tabIndex = enabled ? 0 : -1;
    this.element.setAttribute('aria-disabled', String(!enabled));
    this.element.setAttribute('aria-valuemax', String(maximum));
    this.element.setAttribute('aria-valuenow', String(Math.min(maximum, Math.max(1, position + 1))));
    const rate = this.player.tempoRate;
    const tempo = baseBpm ? (baseBpm * rate).toFixed(1) + ' BPM' : (rate * 100).toFixed(1) + '% speed';
    const label = target !== undefined ? 'Seek ' + (target / maximum * 100).toFixed(1) + '%'
      : this.drag?.axis === 'tempo' && this.player.canAdjustTempo ? tempo : '';
    if (this.feedback.textContent !== label) this.feedback.textContent = label;
  }
}
