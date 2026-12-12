import './tutorial.css';

interface SpotlightActions {
  next(): void;
  back(): void;
  close(): void;
}

interface Bounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

const GAP = 12;
const FOCUS_PADDING = 4;
const CARD_WIDTH = 368;

function button(text: string, action: () => void): HTMLButtonElement {
  const control = document.createElement('button');
  control.type = 'button';
  control.textContent = text;
  // An outside press can dismiss a popover and reposition this button before pointerup.
  control.onpointerdown = event => control.setPointerCapture(event.pointerId);
  control.addEventListener('click', action);
  return control;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(value, max));
}

function visibleTarget(target: HTMLElement, viewport: Bounds): Bounds | null {
  if (!target.isConnected || target.getClientRects().length === 0 || getComputedStyle(target).visibility === 'hidden') {
    return null;
  }
  const rect = target.getBoundingClientRect();
  let clip = viewport;
  // A result may still exist in the DOM after scrolling outside the library's results pane.
  for (let ancestor = target.parentElement; ancestor && ancestor !== document.body; ancestor = ancestor.parentElement) {
    const { overflowX, overflowY } = getComputedStyle(ancestor);
    if (overflowX === 'visible' && overflowY === 'visible') continue;
    const area = ancestor.getBoundingClientRect();
    const left = area.left + ancestor.clientLeft;
    const top = area.top + ancestor.clientTop;
    clip = {
      left: overflowX === 'visible' ? clip.left : Math.max(clip.left, left),
      right: overflowX === 'visible' ? clip.right : Math.min(clip.right, left + ancestor.clientWidth),
      top: overflowY === 'visible' ? clip.top : Math.max(clip.top, top),
      bottom: overflowY === 'visible' ? clip.bottom : Math.min(clip.bottom, top + ancestor.clientHeight),
    };
  }
  if (rect.left >= clip.right || rect.right <= clip.left || rect.top >= clip.bottom || rect.bottom <= clip.top) {
    return null;
  }
  const bounds = {
    left: Math.max(rect.left - FOCUS_PADDING, clip.left),
    right: Math.min(rect.right + FOCUS_PADDING, clip.right),
    top: Math.max(rect.top - FOCUS_PADDING, clip.top),
    bottom: Math.min(rect.bottom + FOCUS_PADDING, clip.bottom),
  };
  return bounds.right > bounds.left && bounds.bottom > bounds.top ? bounds : null;
}

export class Spotlight {
  private readonly root = document.createElement('div');
  private readonly safeArea = document.createElement('div');
  private readonly shade = document.createElement('div');
  private readonly ring = document.createElement('div');
  private readonly card = document.createElement('section');
  private readonly title = document.createElement('h2');
  private readonly count = document.createElement('span');
  private readonly progress = document.createElement('progress');
  private readonly back: HTMLButtonElement;
  private readonly next: HTMLButtonElement;
  private target: HTMLElement | null = null;
  private stop: AbortController | null = null;
  private observer: ResizeObserver | null = null;
  private frame = 0;
  private index = -1;

  constructor(actions: SpotlightActions) {
    const header = document.createElement('div');
    const footer = document.createElement('div');
    const close = button('×', actions.close);
    this.back = button('Back', actions.back);
    this.next = button('Continue', actions.next);

    this.root.className = 'tutorial-spotlight';
    this.safeArea.className = 'tutorial-safe-area';
    this.shade.className = 'tutorial-shade';
    this.ring.className = 'tutorial-ring';
    this.card.className = 'tutorial-card';
    this.card.setAttribute('aria-labelledby', 'tutorial-step-title');
    this.title.id = 'tutorial-step-title';
    this.title.tabIndex = -1;
    this.title.setAttribute('aria-describedby', 'tutorial-step-count');
    this.count.id = 'tutorial-step-count';
    this.progress.setAttribute('aria-label', 'Tutorial progress');
    header.className = 'tutorial-card-header';
    footer.className = 'tutorial-card-footer';
    close.className = 'tutorial-close';
    close.setAttribute('aria-label', 'Exit tutorial');
    this.next.className = 'tutorial-continue';

    header.append(this.count, this.progress, close);
    footer.append(this.back, this.next);
    this.card.append(header, this.title, footer);
    this.safeArea.setAttribute('aria-hidden', 'true');
    this.shade.setAttribute('aria-hidden', 'true');
    this.ring.setAttribute('aria-hidden', 'true');
    this.root.append(this.safeArea, this.shade, this.ring, this.card);
    // Keep guide navigation from dismissing menus through the library's outside-click listener.
    this.card.addEventListener('click', (event) => event.stopPropagation());
  }

  show(host: HTMLElement, target: HTMLElement | null, text: string, index: number, total: number): void {
    const changedStep = index !== this.index;
    const changedHost = this.root.parentElement !== host;
    if (!this.stop) this.startTracking();
    if (changedHost) {
      if (this.root.parentElement) this.observer?.unobserve(this.root.parentElement);
      host.append(this.root);
      this.observer?.observe(host);
    }
    if (target !== this.target) {
      if (this.target) this.observer?.unobserve(this.target);
      this.target = target;
      if (target) this.observer?.observe(target);
    }
    this.index = index;
    if (this.title.textContent !== text) this.title.textContent = text;
    if (changedStep) {
      this.card.scrollTop = 0;
      this.back.disabled = index === 0;
      this.next.textContent = index === total - 1 ? 'Done' : 'Continue';
      this.count.textContent = `${index + 1} / ${total}`;
      this.progress.max = total;
      this.progress.value = index + 1;
    }
    this.layout();
    if (changedStep) this.title.focus({ preventScroll: true });
  }

  destroy(): void {
    this.stop?.abort();
    this.observer?.disconnect();
    this.stop = this.observer = null;
    cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.index = -1;
    this.target = null;
    this.root.remove();
  }

  private startTracking(): void {
    this.stop = new AbortController();
    const options = { passive: true, signal: this.stop.signal };
    window.addEventListener('resize', this.scheduleLayout, options);
    window.addEventListener('scroll', this.scheduleLayout, { ...options, capture: true });
    window.visualViewport?.addEventListener('resize', this.scheduleLayout, options);
    window.visualViewport?.addEventListener('scroll', this.scheduleLayout, options);
    this.observer = new ResizeObserver(this.scheduleLayout);
    this.observer.observe(this.card);
  }

  private readonly scheduleLayout = (): void => {
    if (this.frame) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      this.layout();
    });
  };

  private layout(): void {
    const safe = this.safeArea.getBoundingClientRect();
    const visual = window.visualViewport;
    const viewport = {
      left: Math.max(safe.left, visual?.offsetLeft ?? 0),
      top: Math.max(safe.top, visual?.offsetTop ?? 0),
      right: Math.min(safe.right, visual ? visual.offsetLeft + visual.width : safe.right),
      bottom: Math.min(safe.bottom, visual ? visual.offsetTop + visual.height : safe.bottom),
    };
    const focus = this.target && visibleTarget(this.target, viewport);
    this.shade.hidden = !!focus;
    this.ring.hidden = !focus;
    const minX = viewport.left + GAP;
    const maxX = viewport.right - GAP;
    const minY = viewport.top + GAP;
    const maxY = viewport.bottom - GAP;
    let width = Math.max(0, Math.min(CARD_WIDTH, maxX - minX));
    let height = Math.max(0, maxY - minY);
    let x = minX + (maxX - minX - width) / 2;
    let y = minY;
    this.card.style.width = `${width}px`;

    if (focus) {
      const { left, top, right, bottom } = focus;
      const focusWidth = right - left;
      const focusHeight = bottom - top;
      const round = Math.max(focusWidth, focusHeight) < 100
        && Math.max(focusWidth, focusHeight) <= Math.min(focusWidth, focusHeight) * 1.35;
      this.ring.classList.toggle('is-round', round);
      this.ring.style.left = `${left}px`;
      this.ring.style.top = `${top}px`;
      this.ring.style.width = `${focusWidth}px`;
      this.ring.style.height = `${focusHeight}px`;

      const above = top - GAP - minY;
      const below = maxY - bottom - GAP;
      const before = left - GAP - minX;
      const after = maxX - right - GAP;
      const naturalHeight = this.card.scrollHeight + 2;
      if (below >= naturalHeight || above >= naturalHeight || Math.max(before, after) < 238) {
        const placeBelow = below >= naturalHeight || below >= above;
        height = Math.min(height, Math.max(Math.min(height, 92), placeBelow ? below : above));
        x = clamp((left + right - width) / 2, minX, maxX - width);
        y = placeBelow ? bottom + GAP : top - GAP - Math.min(height, naturalHeight);
      } else {
        const placeRight = after >= before;
        width = Math.min(width, placeRight ? after : before);
        this.card.style.width = `${width}px`;
        x = placeRight ? right + GAP : left - GAP - width;
        y = (top + bottom - Math.min(height, this.card.scrollHeight + 2)) / 2;
      }
    } else {
      y += (height - Math.min(height, this.card.scrollHeight + 2)) / 2;
    }
    this.card.style.maxHeight = `${height}px`;
    this.card.style.left = `${x}px`;
    this.card.style.top = `${clamp(y, minY, maxY - this.card.offsetHeight)}px`;
  }
}
