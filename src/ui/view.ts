import type { Mixer } from '../audio/mixer';
import type { Player, Track } from '../dj/player';
import { perceivedBpm } from '../dj/tempo';
import { Visualizer } from './visualizer';
import { icon, type IconName } from './icons';
import { onError } from '../error-center';

const NOTE_NAMES = ['C-', 'C#', 'D-', 'D#', 'E-', 'F-', 'F#', 'G-', 'G#', 'A-', 'A#', 'B-'];

function noteName(note: number): string {
  // libxmp reports the playing key, 0-based (0 = C-0).
  if (note < 0 || note >= 120) return '···';
  return `${NOTE_NAMES[note % 12]}${Math.floor(note / 12)}`;
}

function bpmLabel(min: number, max = min): string {
  const first = String(Math.round(min * 10) / 10);
  const last = String(Math.round(max * 10) / 10);
  return first === last ? `${first} BPM` : `${first}–${last} BPM`;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

export interface ViewHandlers {
  onAddFiles(files: File[]): void;
  onRemove(track: Track): void;
  onOpenLibrary(opener: HTMLElement): void;
}

/** Button with an icon from the Tabler set; `label` is the accessible name (and visible text when `showLabel`). */
function iconButton(cls: string, name: IconName, label: string, showLabel = false): HTMLButtonElement {
  const b = el('button', `${cls} icon-btn`.trim());
  b.append(icon(name));
  if (showLabel) b.append(el('span', '', label));
  else b.setAttribute('aria-label', label);
  return b;
}

/** Plain DOM view. Builds once, then updates text and styles in place. */
export class View {
  private root: HTMLElement;
  private title = el('div', 'title');
  private trackMeta = el('div', 'tag');
  private mixBanner = el('div', 'mix');
  private visual = el('canvas', 'visual');
  private playBtn = iconButton('play', 'play', 'Play');
  private autoBtn = iconButton('autodj', 'autoDj', 'Auto DJ', true);
  private loopBtn = iconButton('', 'loop', 'Loop pattern');
  private backBtn = iconButton('', 'patternBack', 'Previous pattern');
  private forwardBtn = iconButton('', 'patternForward', 'Next pattern');
  private shownPlayIcon: 'play' | 'pause' = 'play';
  private channels = el('div', 'channels');
  private list = el('ul', 'list');
  private error = el('div', 'error');
  private lastError = '';
  private strips: { root: HTMLElement; vu: HTMLElement; note: HTMLElement; solo: HTMLButtonElement }[] = [];
  private tracks: Track[] = [];
  private renderedListKey = '';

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
    onError((info) => {
      const track = typeof info.details.track === 'string' ? `${info.details.track}: ` : '';
      this.lastError = `${track}${info.message}`;
      this.update();
    });
    player.onTrackChange(() => {
      this.lastError = '';
      this.update();
    });
    new Visualizer(this.visual, mixer, player);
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
    now.append(this.title, this.trackMeta, this.visual, this.mixBanner);

    const transport = el('div', 'row transport');
    const prev = iconButton('', 'prev', 'Previous track');
    const next = iconButton('', 'next', 'Next track');
    prev.onclick = () => this.player.prev();
    next.onclick = () => this.player.next();
    this.playBtn.onclick = () => this.player.togglePlay();
    transport.append(prev, this.playBtn, next);

    const pattern = el('div', 'row');
    this.backBtn.onclick = () => this.player.jumpBy(-1);
    this.forwardBtn.onclick = () => this.player.jumpBy(1);
    this.loopBtn.onclick = () => this.player.toggleLoop();
    this.loopBtn.setAttribute('aria-pressed', 'false');
    pattern.append(this.backBtn, this.loopBtn, this.forwardBtn);

    const listCard = el('section', 'card');
    const add = iconButton('add', 'add', 'Add files');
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
    const library = iconButton('library-open', 'library', 'Library', true);
    library.onclick = () => this.handlers.onOpenLibrary(library);
    const tools = el('div', 'row queue-tools');
    tools.append(add, library);
    listCard.append(this.list, tools, input);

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
      hit.setAttribute('aria-label', `Mute channel ${ch + 1}`);
      hit.onclick = () => this.player.toggleMute(ch);
      const solo = iconButton('solo', 'solo', `Solo channel ${ch + 1}`);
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
    const playIcon = v.playing ? 'pause' : 'play';
    if (playIcon !== this.shownPlayIcon) {
      this.shownPlayIcon = playIcon;
      this.playBtn.replaceChildren(icon(playIcon));
      this.playBtn.setAttribute('aria-label', v.playing ? 'Pause' : 'Play');
    }
    this.loopBtn.setAttribute('aria-pressed', String(s.loopPattern));
    this.loopBtn.disabled = meta?.timeline === 'time';
    this.backBtn.disabled = this.forwardBtn.disabled = meta?.seekable === false;
    this.backBtn.setAttribute('aria-label', meta?.timeline === 'time' ? 'Previous time segment' : 'Previous pattern');
    this.forwardBtn.setAttribute('aria-label', meta?.timeline === 'time' ? 'Next time segment' : 'Next pattern');

    const track = p.track;
    this.title.textContent = meta?.title || track?.name || '';
    const liveBpm = meta && info ? perceivedBpm(info.bpm, info.speed, s.tempoFactor) : 0;
    const tempo = Number.isFinite(liveBpm) && liveBpm > 0 ? bpmLabel(liveBpm) : '';
    const trackMeta = meta ? [meta.format, tempo].filter(Boolean).join(' · ') : '';
    if (this.trackMeta.textContent !== trackMeta) this.trackMeta.textContent = trackMeta;
    this.trackMeta.hidden = !trackMeta;

    if (v.mix) {
      const nextMeta = this.mixer.meta[v.mix.to];
      this.mixBanner.textContent = `→ ${nextMeta?.title || this.tracks[v.index + 1]?.name || ''}`;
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

    this.error.textContent = v.error ?? this.lastError;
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
        const format = t.source === 'set' ? `set · ${t.ext}` : t.ext;
        const tag = t.bpm ? `${format} · ${bpmLabel(t.bpm.min, t.bpm.max)}` : format;
        pick.append(el('span', '', t.name), el('span', 'tag', tag));
        pick.onclick = () => void this.player.playIndex(i);
        li.append(pick);
        const rm = iconButton('remove', 'remove', `Remove ${t.name} from queue`);
        rm.onclick = () => this.handlers.onRemove(t);
        li.append(rm);
        return li;
      }),
    );
  }
}
