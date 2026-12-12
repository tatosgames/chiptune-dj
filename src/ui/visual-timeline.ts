interface TimelineState {
  length: number;
  order: number;
  canSeek: boolean;
}

interface Scrub {
  pointerId: number;
  length: number;
  position: number;
}

/** Pointer and keyboard control over the order strip drawn on the canvas. */
export class VisualTimeline {
  private readonly element = document.createElement('div');
  private scrub: Scrub | null = null;

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly state: () => TimelineState,
    seek: (order: number, rowFraction: number) => void,
  ) {
    const wrapper = document.createElement('div');
    const timeline = this.element;
    wrapper.className = 'visual-wrap';
    canvas.replaceWith(wrapper);
    wrapper.append(canvas, timeline);
    timeline.className = 'visual-timeline';
    timeline.setAttribute('role', 'slider');
    timeline.setAttribute('aria-label', 'Track position');
    timeline.setAttribute('aria-valuemin', '1');
    this.update();

    timeline.onpointerdown = (ev) => {
      const { length, canSeek } = this.state();
      if (ev.button !== 0 || this.scrub || length <= 0 || !canSeek) return;
      timeline.setPointerCapture(ev.pointerId);
      this.scrub = { pointerId: ev.pointerId, length, position: this.positionAt(ev.clientX, length) };
      this.update();
    };
    timeline.onpointermove = (ev) => {
      if (this.scrub?.pointerId !== ev.pointerId) return;
      this.scrub.position = this.positionAt(ev.clientX, this.scrub.length);
      this.update();
    };
    timeline.onpointerup = (ev) => {
      if (this.scrub?.pointerId !== ev.pointerId) return;
      const position = this.positionAt(ev.clientX, this.scrub.length);
      this.cancelScrub();
      const order = Math.floor(position);
      seek(order, position - order);
    };
    const cancelPointer = (ev: PointerEvent) => {
      if (this.scrub?.pointerId === ev.pointerId) this.cancelScrub();
    };
    timeline.onpointercancel = cancelPointer;
    timeline.onlostpointercapture = cancelPointer;
    timeline.onkeydown = (ev) => {
      const state = this.state();
      if (!state.length || this.scrub || !state.canSeek) return;
      let order = state.order;
      switch (ev.key) {
        case 'ArrowLeft':
        case 'ArrowDown': order--; break;
        case 'ArrowRight':
        case 'ArrowUp': order++; break;
        case 'Home': order = 0; break;
        case 'End': order = state.length - 1; break;
        default: return;
      }
      ev.preventDefault();
      seek(Math.max(0, Math.min(state.length - 1, order)), 0);
    };
  }

  get scrubPosition(): number | undefined {
    return this.scrub?.position;
  }

  dispose(): void {
    this.cancelScrub();
    const { element } = this;
    element.onpointerdown = element.onpointermove = element.onpointerup = null;
    element.onpointercancel = element.onlostpointercapture = element.onkeydown = null;
    const wrapper = element.parentElement;
    element.remove();
    if (wrapper?.parentNode) wrapper.replaceWith(this.canvas);
  }

  private positionAt(clientX: number, length: number): number {
    const { left, width } = this.element.getBoundingClientRect();
    const position = width > 0 ? (clientX - left) / width * length : 0;
    return Math.max(0, Math.min(length - 0.000001, position));
  }

  cancelScrub(): void {
    if (!this.scrub) return;
    const { pointerId } = this.scrub;
    this.scrub = null;
    if (this.element.hasPointerCapture(pointerId)) this.element.releasePointerCapture(pointerId);
    this.update();
  }

  update(): void {
    const { length, order, canSeek } = this.state();
    const position = this.scrub ? Math.floor(this.scrub.position) : order;
    const enabled = length > 0 && canSeek;
    const maximum = Math.max(1, length);
    this.element.tabIndex = enabled ? 0 : -1;
    this.element.setAttribute('aria-disabled', String(!enabled));
    this.element.setAttribute('aria-valuemax', String(maximum));
    this.element.setAttribute('aria-valuenow', String(Math.min(maximum, Math.max(1, position + 1))));
  }
}
