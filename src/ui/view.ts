import type { Mixer } from '../audio/mixer';
import type { Player, Track } from '../dj/player';
import { exitOrder, perceivedBpm } from '../dj/tempo';

const NOTE_NAMES = ['C-', 'C#', 'D-', 'D#', 'E-', 'F-', 'F#', 'G-', 'G#', 'A-', 'A#', 'B-'];

function noteName(note: number): string {
  // libxmp reports the playing key, 0-based (0 = C-0).
  if (note < 0 || note >= 120) return '···';
  return `${NOTE_NAMES[note % 12]}${Math.floor(note / 12)}`;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function fmtTime(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function pct(factor: number): string {
  const p = Math.round((1 / factor - 1) * 100);
  return p === 0 ? '±0%' : `${p > 0 ? '+' : ''}${p}%`;
}

export interface ViewHandlers {
  onAddFiles(files: File[]): void;
  onRemove(track: Track): void;
}

/** Plain DOM view. Builds once, then updates text and styles in place. */
export class View {
  private root: HTMLElement;
  private title = el('div', 'title');
  private meta = el('div', 'meta');
  private pos = el('div', 'pos');
  private orders = el('div', 'orders');
  private ordersFill = el('div', 'fill');
  private ordersExit = el('div', 'exit');
  private mixBanner = el('div', 'mix');
  private scope = el('canvas', 'scope');
  private playBtn = el('button', 'play', '▶');
  private autoBtn = el('button', 'autodj', 'Auto DJ');
  private loopBtn = el('button', '', '⟲ Loop');
  private channels = el('div', 'channels');
  private list = el('ul', 'list');
  private error = el('div', 'error');
  private strips: { root: HTMLElement; vu: HTMLElement; note: HTMLElement; solo: HTMLButtonElement }[] = [];
  private tracks: Track[] = [];
  private renderedListKey = '';
  private scopeData = new Float32Array(1024);
  private scopeRunning = false;

  constructor(
    mount: HTMLElement,
    private player: Player,
    private mixer: Mixer,
    private handlers: ViewHandlers,
  ) {
    this.root = el('div', 'app');
    mount.append(this.root);
    this.build();
    player.onChange(() => this.update());
    document.addEventListener('visibilitychange', () => this.toggleScope());
    this.toggleScope();
  }

  setTracks(tracks: Track[]): void {
    this.tracks = tracks;
    this.renderedListKey = '';
    this.update();
  }

  private build() {
    const top = el('div', 'top');
    top.append(el('h1', '', 'CHIPTUNE DJ'), this.autoBtn);
    this.autoBtn.setAttribute('aria-pressed', 'false');
    this.autoBtn.onclick = () => this.player.setAutoDj(!this.player.autoDj);

    const now = el('section', 'card now');
    this.orders.append(this.ordersFill, this.ordersExit);
    now.append(this.title, this.meta, this.pos, this.orders, this.scope, this.mixBanner);

    const transport = el('div', 'row transport');
    const prev = el('button', '', '⏮');
    const next = el('button', '', '⏭');
    prev.setAttribute('aria-label', 'Precedente');
    next.setAttribute('aria-label', 'Successivo');
    this.playBtn.setAttribute('aria-label', 'Play/Pausa');
    prev.onclick = () => this.player.prev();
    next.onclick = () => this.player.next();
    this.playBtn.onclick = () => this.player.togglePlay();
    transport.append(prev, this.playBtn, next);

    const pattern = el('div', 'row');
    const back = el('button', '', '◀ Pat');
    const fwd = el('button', '', 'Pat ▶');
    back.onclick = () => this.player.jumpBy(-1, 'pattern');
    fwd.onclick = () => this.player.jumpBy(1, 'pattern');
    this.loopBtn.onclick = () => this.player.toggleLoop();
    this.loopBtn.setAttribute('aria-pressed', 'false');
    pattern.append(back, this.loopBtn, fwd);

    const listCard = el('section', 'card');
    const add = el('button', 'add', '+ File');
    const input = el('input');
    input.type = 'file';
    input.multiple = true;
    input.hidden = true;
    add.onclick = () => input.click();
    input.onchange = () => {
      // Copy first: clearing the input empties its live FileList.
      const files = Array.from(input.files ?? []);
      input.value = '';
      if (files.length) this.handlers.onAddFiles(files);
    };
    listCard.append(this.list, add, input);

    this.root.append(top, now, transport, pattern, this.channels, this.error, listCard);
  }

  private buildStrips(count: number) {
    this.channels.replaceChildren();
    this.strips = [];
    for (let ch = 0; ch < count; ch++) {
      const root = el('div', 'strip');
      const vu = el('div', 'vu');
      const hit = el('button', 'hit');
      const num = el('span', 'num', String(ch + 1));
      const note = el('span', 'note', '···');
      hit.append(num, note);
      hit.setAttribute('aria-label', `Canale ${ch + 1}`);
      hit.onclick = () => this.player.toggleMute(ch);
      const solo = el('button', 'solo', 'S');
      solo.setAttribute('aria-label', `Solo canale ${ch + 1}`);
      solo.onclick = () => this.player.toggleSolo(ch);
      root.append(vu, hit, solo);
      this.channels.append(root);
      this.strips.push({ root, vu, note, solo });
    }
  }

  update(): void {
    const p = this.player;
    const v = p.view();
    const s = this.mixer.state[v.active];
    const meta = this.mixer.meta[v.active];
    const info = s.info;

    this.autoBtn.setAttribute('aria-pressed', String(v.autoDj));
    this.playBtn.textContent = v.playing ? '❚❚' : '▶';
    this.loopBtn.setAttribute('aria-pressed', String(s.loopPattern));

    const track = p.track;
    this.title.textContent = meta?.title || track?.name || '';
    if (meta && info) {
      const bpm = perceivedBpm(info.bpm, info.speed, s.tempoFactor);
      const parts = [meta.format, `${meta.channels} ch`, `${bpm.toFixed(1)} BPM`];
      if (Math.abs(s.tempoFactor - 1) > 0.001) parts.push(pct(s.tempoFactor));
      this.meta.replaceChildren(...parts.map((t) => el('span', '', t)));
      this.pos.innerHTML = '';
      this.pos.append(
        el('span', '', `Ord ${info.pos + 1}/${info.length}`),
        el('span', '', `Pat ${info.pattern}`),
        el('span', '', `Riga ${String(info.row).padStart(2, '0')}/${info.numRows}`),
        el('span', '', `${fmtTime(info.timeMs)} / ${fmtTime(info.totalMs)}`),
      );
      const progress = (info.pos + info.row / Math.max(1, info.numRows)) / Math.max(1, info.length);
      this.ordersFill.style.width = `${Math.min(100, progress * 100)}%`;
      this.ordersExit.style.left = `${(exitOrder(info.length, p.settings.exitPatterns) / info.length) * 100}%`;
    } else {
      this.meta.replaceChildren();
      this.pos.replaceChildren();
      this.ordersFill.style.width = '0';
    }
    this.orders.classList.toggle('autodj', v.autoDj);

    if (v.mix) {
      const nextMeta = this.mixer.meta[v.mix.to];
      const how = v.mix.match.matched ? `tempo ${pct(v.mix.match.factor)}` : 'fade';
      this.mixBanner.textContent = `→ ${nextMeta?.title || ''} · ${how}`;
    } else {
      this.mixBanner.textContent = '\u00a0';
    }
    this.mixBanner.classList.toggle('on', !!v.mix);

    const channels = info?.channels ?? 0;
    if (channels !== this.strips.length) this.buildStrips(channels);
    for (let ch = 0; ch < this.strips.length; ch++) {
      const strip = this.strips[ch];
      const c = info?.channel[ch];
      const effectiveMuted = v.solo >= 0 ? ch !== v.solo : !!v.muted[ch];
      strip.root.classList.toggle('muted', effectiveMuted);
      strip.root.classList.toggle('soloed', v.solo === ch);
      strip.solo.setAttribute('aria-pressed', String(v.solo === ch));
      const level = c && v.playing ? c.volume / 64 : 0;
      strip.vu.style.height = `calc(${Math.min(1, level) * 100}% - ${Math.min(1, level) * 36}px)`;
      strip.note.textContent = c && c.volume > 0 ? noteName(c.note) : '···';
    }

    this.error.textContent = v.error ?? '';
    this.renderList(v.index, v.nextReady);
  }

  private renderList(index: number, nextReady: boolean) {
    const key = `${this.tracks.map((t) => t.id).join('|')}#${index}#${nextReady}`;
    if (key === this.renderedListKey) return;
    this.renderedListKey = key;
    this.list.replaceChildren(
      ...this.tracks.map((t, i) => {
        const li = el('li');
        if (i === index) li.classList.add('current');
        if (nextReady && i === index + 1) li.classList.add('next');
        const pick = el('button', 'pick');
        pick.append(el('span', '', t.name), el('span', 'tag', t.source === 'set' ? `set · ${t.ext}` : t.ext));
        pick.onclick = () => void this.player.playIndex(i);
        li.append(pick);
        if (t.source === 'local') {
          const rm = el('button', 'remove', '✕');
          rm.setAttribute('aria-label', `Rimuovi ${t.name}`);
          rm.onclick = () => this.handlers.onRemove(t);
          li.append(rm);
        }
        return li;
      }),
    );
  }

  /** Master oscilloscope; stops drawing while the page is hidden to save battery. */
  private toggleScope() {
    const shouldRun = document.visibilityState === 'visible';
    if (shouldRun === this.scopeRunning) return;
    this.scopeRunning = shouldRun;
    if (shouldRun) requestAnimationFrame(() => this.drawScope());
  }

  private drawScope() {
    if (!this.scopeRunning) return;
    const c = this.scope;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = Math.round(c.clientWidth * dpr);
    const h = Math.round(c.clientHeight * dpr);
    if (c.width !== w || c.height !== h) {
      c.width = w;
      c.height = h;
    }
    const g = c.getContext('2d');
    if (g && w > 0) {
      this.mixer.analyser.getFloatTimeDomainData(this.scopeData);
      g.clearRect(0, 0, w, h);
      g.strokeStyle = '#7cf2c4';
      g.lineWidth = 1.5 * dpr;
      g.beginPath();
      const n = this.scopeData.length;
      for (let i = 0; i < n; i++) {
        const x = (i / (n - 1)) * w;
        const y = h / 2 - this.scopeData[i] * (h / 2) * 0.9;
        if (i === 0) g.moveTo(x, y);
        else g.lineTo(x, y);
      }
      g.stroke();
    }
    requestAnimationFrame(() => this.drawScope());
  }
}
