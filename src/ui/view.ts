import { capabilitiesOf, onGrid } from '../audio/deck-engine';
import type { Mixer } from '../audio/mixer';
import type { Player, Track } from '../dj/player';
import { deckBpm } from '../dj/tempo';
import { TempoControl } from './tempo-control';
import { DjFader } from './dj-fader';
import { tagLine } from '../formats/tags';
import { Visualizer } from './visualizer';
import { icon, type IconName } from './icons';
import { onError } from '../error-center';
import { camelotLabel, keyColor, keyName } from '../dj/key';
import type { ChannelRole, VoiceWave } from '../dj/roles';
import { TRANSITION_LABELS, TRANSITION_MODES, type TransitionKind, type TransitionMode } from '../dj/transitions';

const TRANSITION_ICONS: Record<TransitionMode, IconName> = {
  auto: 'transitionAuto', fade: 'transitionFade', filter: 'transitionFilter',
  echo: 'transitionEcho', cut: 'transitionCut', swap: 'transitionSwap',
};
const TRANSITION_SETTING = 'chiptune-dj.transition';
const NORMALIZE_SETTING = 'chiptune-dj.normalize';
/** Hold time on the DJ button that opens the transition menu instead of toggling Auto DJ. */
const HOLD_MS = 450;
const QUEUE_PREVIEW_SIZE = 4;

const NOTE_NAMES = ['C-', 'C#', 'D-', 'D#', 'E-', 'F-', 'F#', 'G-', 'G#', 'A-', 'A#', 'B-'];

function noteName(note: number): string {
  // libxmp reports the playing key, 0-based (0 = C-0).
  if (note < 0 || note >= 120) return '···';
  return `${NOTE_NAMES[note % 12]}${Math.floor(note / 12)}`;
}

function bpmLabel(min: number, max = min): string {
  const first = String(Math.round(min * 10) / 10);
  const last = String(Math.round(max * 10) / 10);
  return first === last ? `${first} BPM` : `${first}-${last} BPM`;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

export interface ViewHandlers {
  onTutorial?(): void;
  onAddFiles(files: File[]): void;
  onRemove(track: Track): void;
  onClearQueue(): void;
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
const ROLE_ICONS: Record<ChannelRole, IconName> = {
  drums: 'roleDrums', percussion: 'rolePercussion', bass: 'roleBass', piano: 'rolePiano', bells: 'roleBells',
  organ: 'roleOrgan', guitar: 'roleGuitar', strings: 'roleStrings', choir: 'roleChoir', brass: 'roleBrass',
  reed: 'roleReed', flute: 'roleFlute', lead: 'roleLead', pad: 'rolePad', fx: 'roleFx', ethnic: 'roleEthnic',
};
const ROLE_LABELS: Record<ChannelRole, string> = {
  drums: 'drums', percussion: 'percussion', bass: 'bass', piano: 'piano', bells: 'bells and mallets',
  organ: 'organ', guitar: 'guitar', strings: 'strings', choir: 'choir and voice', brass: 'brass',
  reed: 'saxophone and reeds', flute: 'flute and pipes', lead: 'synth lead', pad: 'synth pad', fx: 'effects', ethnic: 'world instrument',
};
type VoiceTag = { label: string; color: string } & ({ icon: IconName } | { badge: string });
const VOICE_TAGS: Record<VoiceWave, VoiceTag> = {
  square: { label: 'square wave', icon: 'waveSquare', color: '#67ccff' },
  triangle: { label: 'triangle wave', icon: 'waveTriangle', color: '#b59aff' },
  saw: { label: 'saw wave', icon: 'waveSaw', color: '#ffac62' },
  noise: { label: 'noise', icon: 'waveNoise', color: '#ffda66' },
  wavetable: { label: 'wavetable', icon: 'waveSine', color: '#739cff' },
  sample: { label: 'samples', icon: 'waveSample', color: '#50ddca' },
  fm: { label: 'FM', badge: 'FM', color: '#fa87da' },
  psg: { label: 'PSG', badge: 'PSG', color: '#91df88' },
  sid: { label: 'SID', badge: 'SID', color: '#d8a1ff' },
  v2: { label: 'V2 synth', badge: 'V2', color: '#ff8479' },
  ay: { label: 'AY', badge: 'AY', color: '#87b9ff' },
  beeper: { label: 'Beeper', badge: 'BEEP', color: '#ffbf52' },
};

export class View {
  private readonly tempo: TempoControl;
  private readonly fader: DjFader;
  private root: HTMLElement;
  private title = el('div', 'title');
  private trackMeta = el('div', 'tag');
  private mixBanner = el('div', 'mix');
  private gestureHint = el('span', 'gesture-hint');
  private resetTempo = el('button', 'reset-tempo');
  private mixFrame = 0;
  private mixIcon = el('span', 'mix-icon');
  private mixText = el('span', 'mix-text');
  private shownMixKind: TransitionKind | null = null;
  private keyChip = el('span', 'key-chip');
  /** Song picker for files that hold several songs (NSF, GBS, SID...): the native list opens on tap. */
  private songSelect = el('select', 'song-chip');
  private transitionBadge = el('span', 'transition-badge');
  /** One menu for Auto DJ and the manual fader; it moves next to the button that opens it. */
  private transitionMenu = el('div', 'transition-menu');
  private shownTransition: TransitionMode | null = null;
  private visual = el('canvas', 'visual');
  readonly visualizer: Visualizer;
  private playBtn = iconButton('play', 'play', 'Play');
  private prevBtn = iconButton('', 'prev', 'Previous track');
  private nextBtn = iconButton('', 'next', 'Next track');
  private autoBtn = iconButton('autodj', 'autoDj', 'Auto DJ', true);
  private transitionOpener = this.autoBtn;
  private normalizeBtn = iconButton('normalize', 'volumeMatch', 'Volume matching');
  private loopBtn = iconButton('', 'loop', 'Loop pattern');
  private backBtn = iconButton('', 'patternBack', 'Previous pattern');
  private forwardBtn = iconButton('', 'patternForward', 'Next pattern');
  private shownPlayIcon: 'play' | 'pause' = 'play';
  private channels = el('div', 'channels');
  private unmuteBtn = iconButton('unmute-all', 'volumeMatch', 'Unmute all');
  private list = el('ul', 'list');
  private queueProgress = el('progress', 'library-download-progress');
  private queueToggle = el('button', 'queue-toggle');
  private queueExpanded = false;
  private error = el('div', 'error');
  private lastError = '';
  private strips: { root: HTMLElement; vu: HTMLElement; level: number; note: HTMLElement; solo: HTMLButtonElement; tags: HTMLElement; hit: HTMLButtonElement; shown: string }[] = [];
  private tracks: Track[] = [];
  private renderedListKey = '';

  constructor(
    mount: HTMLElement,
    private player: Player,
    private mixer: Mixer,
    private handlers: ViewHandlers,
  ) {
    this.root = el('div', 'app');
    this.tempo = new TempoControl(player);
    this.fader = new DjFader(player);
    mount.append(this.root);
    this.build();
    this.disconnect.push(player.onChange(() => this.update()));
    this.disconnect.push(onError((info) => {
      if (info.outcome === 'recovered' || info.outcome === 'deferred') return;
      if (info.where === 'player.preloadNext') return;
      if (!/^(?:player\.|mixer\.(?:processor|stream|seek)$|worklet\.render$)/.test(info.where)) return;
      const track = typeof info.details.track === 'string' ? `${info.details.track}: ` : '';
      this.lastError = `${track}${info.message}`;
      this.update();
    }));
    this.disconnect.push(player.onTrackChange(() => {
      this.lastError = '';
      this.update();
    }));
    this.visualizer = new Visualizer(this.visual, mixer, player);
    this.update();
  }

  private readonly disconnect: (() => void)[] = [];
  private clearBtn = this.clearButton();

  dispose(): void {
    this.tempo.destroy();
    this.fader.destroy();
    for (const disconnect of this.disconnect.splice(0)) disconnect();
    if (this.mixFrame) cancelAnimationFrame(this.mixFrame);
    this.mixFrame = 0;
    this.visualizer.dispose();
    this.root.remove();
  }

  setDownloadProgress(saved: number, total: number): void {
    this.queueProgress.hidden = !total;
    if (!total) return;
    this.queueProgress.max = total;
    this.queueProgress.value = saved;
    this.queueProgress.title = `${saved} of ${total} tracks saved offline`;
  }

  setTracks(tracks: Track[]): void {
    this.tracks = tracks;
    this.renderedListKey = '';
    this.update();
  }

  /**
   * DJ button: a tap toggles Auto DJ; holding it (touch) or a right click opens the transition menu.
   * The chosen style is remembered on this device.
   */
  private buildTransitionMenu(top: HTMLElement) {
    try {
      const saved = localStorage.getItem(TRANSITION_SETTING) as TransitionMode | null;
      if (saved && TRANSITION_MODES.includes(saved)) this.player.setTransition(saved);
    } catch {
      // No storage: start from the default.
    }
    this.autoBtn.append(this.transitionBadge);
    this.autoBtn.setAttribute('aria-haspopup', 'menu');
    this.autoBtn.title = 'Tap: Auto DJ on/off · Hold or right-click: transition';
    const menu = this.transitionMenu;
    menu.setAttribute('role', 'menu');
    menu.setAttribute('aria-label', 'Transition');
    menu.hidden = true;
    for (const mode of TRANSITION_MODES) {
      const item = el('button', 'transition-item');
      item.setAttribute('role', 'menuitemradio');
      item.dataset.mode = mode;
      item.append(icon(TRANSITION_ICONS[mode]), el('span', '', TRANSITION_LABELS[mode]));
      item.onclick = () => {
        this.player.setTransition(mode);
        try {
          localStorage.setItem(TRANSITION_SETTING, mode);
        } catch {
          // Not remembered, still applied.
        }
        this.closeTransitionMenu(true);
      };
      menu.append(item);
    }
    menu.addEventListener('keydown', (e) => {
      const items = [...menu.querySelectorAll<HTMLButtonElement>('.transition-item')];
      const i = items.indexOf(document.activeElement as HTMLButtonElement);
      if (e.key === 'Escape') this.closeTransitionMenu(true);
      else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        items[(i + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length]?.focus();
      }
    });
    top.append(menu);

    let holdTimer: ReturnType<typeof setTimeout> | null = null;
    let held = false;
    const cancelHold = () => {
      if (holdTimer) clearTimeout(holdTimer);
      holdTimer = null;
    };
    this.autoBtn.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      held = false;
      cancelHold();
      holdTimer = setTimeout(() => {
        held = true;
        holdTimer = null;
        navigator.vibrate?.(12);
        this.openTransitionMenu(this.autoBtn, top);
      }, HOLD_MS);
    });
    for (const type of ['pointerup', 'pointerleave', 'pointercancel'] as const) this.autoBtn.addEventListener(type, cancelHold);
    this.autoBtn.addEventListener('contextmenu', (e) => {
      // Right click, or the long-press menu some mobile browsers fire: open ours instead.
      e.preventDefault();
      cancelHold();
      held = true;
      this.openTransitionMenu(this.autoBtn, top);
    });
    this.fader.transition.onclick = () => {
      if (!menu.hidden && this.transitionOpener === this.fader.transition) this.closeTransitionMenu(true);
      else this.openTransitionMenu(this.fader.transition, this.fader.element);
    };
    this.autoBtn.onclick = () => {
      if (held) {
        held = false; // the hold opened the menu; this click is its release
        return;
      }
      this.player.setAutoDj(!this.player.autoDj);
    };
    const closeOnOutsidePress = (e: PointerEvent) => {
      if (!menu.hidden && !menu.contains(e.target as Node) && !this.transitionOpener.contains(e.target as Node)) this.closeTransitionMenu(false);
    };
    document.addEventListener('pointerdown', closeOnOutsidePress);
    this.disconnect.push(cancelHold, () => document.removeEventListener('pointerdown', closeOnOutsidePress));
  }

  /** Header toggle for volume matching between tracks; remembered on this device. */
  private buildNormalize() {
    try {
      if (localStorage.getItem(NORMALIZE_SETTING) === 'off') this.player.setNormalize(false);
    } catch {
      // No storage: on by default.
    }
    this.normalizeBtn.title = 'Volume matching: every track at the same loudness';
    this.normalizeBtn.onclick = () => {
      const on = !this.player.normalize;
      this.player.setNormalize(on);
      try {
        localStorage.setItem(NORMALIZE_SETTING, on ? 'on' : 'off');
      } catch {
        // Not remembered, still applied.
      }
    };
  }

  private openTransitionMenu(opener: HTMLButtonElement, host: HTMLElement) {
    if (!this.transitionMenu.hidden) this.closeTransitionMenu(false);
    this.transitionOpener = opener;
    host.append(this.transitionMenu);
    this.transitionMenu.hidden = false;
    opener.setAttribute('aria-expanded', 'true');
    const current = this.transitionMenu.querySelector<HTMLButtonElement>(`[data-mode="${this.player.settings.transition}"]`);
    current?.focus();
  }

  private closeTransitionMenu(restoreFocus: boolean) {
    this.transitionMenu.hidden = true;
    this.transitionOpener.setAttribute('aria-expanded', 'false');
    if (restoreFocus) this.transitionOpener.focus();
  }

  private syncTransition() {
    const mode = this.player.settings.transition;
    if (mode === this.shownTransition) return;
    this.shownTransition = mode;
    this.transitionBadge.replaceChildren(icon(TRANSITION_ICONS[mode]));
    this.autoBtn.setAttribute('aria-description', `Transition: ${TRANSITION_LABELS[mode]}`);
    this.fader.transition.replaceChildren(icon(TRANSITION_ICONS[mode]));
    this.fader.transition.setAttribute('aria-label', `Transition: ${TRANSITION_LABELS[mode]}`);
    this.fader.transition.title = `Transition: ${TRANSITION_LABELS[mode]}`;
    for (const item of this.transitionMenu.querySelectorAll<HTMLButtonElement>('.transition-item')) {
      item.setAttribute('aria-checked', String(item.dataset.mode === mode));
    }
  }

  private build() {
    const top = el('div', 'top');
    const actions = el('div', 'top-actions');
    actions.append(this.normalizeBtn, this.autoBtn);
    top.append(el('h1', '', 'CHIPTUNE DJ'), actions);
    if (this.handlers.onTutorial) {
      const help = el('button', 'tutorial-open', '?');
      help.setAttribute('aria-label', 'Start tutorial');
      help.dataset.tutorial = 'help';
      help.onclick = this.handlers.onTutorial;
      top.insertBefore(help, actions);
    }
    this.buildNormalize();
    this.autoBtn.setAttribute('aria-pressed', 'false');
    this.buildTransitionMenu(top);

    const now = el('section', 'card now');
    const meta = el('div', 'now-meta');
    meta.append(this.tempo.element, this.trackMeta, this.keyChip, this.songSelect);
    this.songSelect.setAttribute('aria-label', 'Song in this file');
    this.songSelect.hidden = true;
    this.songSelect.onchange = () => this.player.setSubsong(Number(this.songSelect.value));
    this.mixBanner.append(this.mixIcon, this.mixText);
    const status = el('div', 'track-status');
    this.resetTempo.onclick = () => this.player.resetTempo();
    // A fast swipe can suppress the next synthesized click. Handle a touch release
    // inside Reset directly and prevent a second click after the button disappears.
    this.resetTempo.ontouchend = (event) => {
      const touch = event.changedTouches[0];
      if (event.touches.length || !this.resetTempo.contains(document.elementFromPoint(touch.clientX, touch.clientY))) return;
      event.preventDefault();
      this.resetTempo.click();
    };
    this.resetTempo.setAttribute('aria-label', 'Reset tempo to original speed');
    status.append(this.mixBanner, this.gestureHint, this.resetTempo);
    now.append(this.title, meta, this.visual, status);

    const transport = el('div', 'row transport');
    this.prevBtn.onclick = () => this.player.prev();
    this.nextBtn.onclick = () => this.player.next();
    this.playBtn.onclick = () => this.player.togglePlay();
    transport.append(this.prevBtn, this.playBtn, this.nextBtn);

    const pattern = el('div', 'row');
    this.backBtn.onclick = () => this.player.jumpBy(-1);
    this.forwardBtn.onclick = () => this.player.jumpBy(1);
    this.loopBtn.onclick = () => this.player.toggleLoop();
    this.loopBtn.setAttribute('aria-pressed', 'false');
    this.unmuteBtn.title = 'Unmute all and clear solos';
    this.unmuteBtn.onclick = () => this.player.unmuteAll();
    pattern.append(this.backBtn, this.loopBtn, this.forwardBtn, this.unmuteBtn);

    const listCard = el('section', 'card queue-card');
    this.queueProgress.hidden = true;
    this.queueProgress.setAttribute('aria-label', 'Magic Mix tracks saved offline');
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
    tools.append(add, library, this.clearBtn);
    library.dataset.tutorial = 'library';
    transport.dataset.tutorial = 'transport';
    this.nextBtn.dataset.tutorial = 'next';
    this.visual.dataset.tutorial = 'timeline';
    this.loopBtn.dataset.tutorial = 'loop';
    this.channels.dataset.tutorial = 'channels';
    this.normalizeBtn.dataset.tutorial = 'normalize';
    this.autoBtn.dataset.tutorial = 'auto';
    this.transitionMenu.dataset.tutorial = 'transitions';
    this.list.id = 'player-queue';
    this.queueToggle.setAttribute('aria-controls', this.list.id);
    this.queueToggle.onclick = () => {
      this.queueExpanded = !this.queueExpanded;
      const { index, nextReady, retainedTrackId } = this.player.view();
      this.renderList(index, nextReady, retainedTrackId);
    };
    listCard.append(this.queueProgress, this.list, this.queueToggle, tools, input);

    this.root.append(top, now, transport, this.fader.element, pattern, this.channels, this.error, listCard);
  }

  private bindChannelGesture(button: HTMLButtonElement, ch: number, mode: 'muted' | 'solo') {
    let dragged = false;
    button.onclick = (event) => {
      // Captured drags can still produce a click. Keep keyboard activation available.
      if (dragged && event.detail !== 0) return;
      if (mode === 'solo') this.player.toggleSolo(ch);
      else this.player.toggleMute(ch);
    };
    button.onpointerdown = (down) => {
      if (!down.isPrimary || down.button !== 0) return;
      dragged = false;
      button.setPointerCapture(down.pointerId);
      const state = this.player[mode];
      const enabled = !state[ch];
      const bounds = this.strips.map(strip => strip.root.getBoundingClientRect());
      const origin = bounds[ch];
      let last = ch;
      const apply = (index: number) => {
        if (mode === 'solo') this.player.setSolo(index, enabled);
        else this.player.setMute(index, enabled);
      };
      // Wait for a horizontal crossing so scrolling vertically never toggles a channel.
      button.onpointermove = button.onpointerup = (event) => {
        if (event.pointerId !== down.pointerId || this.player[mode] !== state) return;
        const step = event.clientX > bounds[last].right ? 1 : -1;
        for (let i = last + step; bounds[i]?.top === origin.top; i += step) {
          if (step > 0 ? event.clientX < bounds[i].left : event.clientX > bounds[i].right) break;
          if (!dragged) apply(ch);
          dragged = true;
          apply(i);
          last = i;
        }
      };
      button.onlostpointercapture = () => {
        button.onpointermove = button.onpointerup = null;
      };
    };
  }

  private buildStrips(count: number) {
    this.channels.replaceChildren();
    this.strips = [];
    for (let ch = 0; ch < count; ch++) {
      const root = el('div', 'strip');
      if (ch === 0) root.dataset.tutorial = 'channel';
      const vu = el('div', 'vu');
      const hit = el('button', 'hit');
      const num = el('span', 'num', String(ch + 1));
      const note = el('span', 'note', '···');
      const tags = el('span', 'tags');
      hit.append(num, note, tags);
      hit.setAttribute('aria-label', `Mute channel ${ch + 1}`);
      const solo = iconButton('solo', 'solo', `Solo channel ${ch + 1}`);
      this.bindChannelGesture(hit, ch, 'muted');
      this.bindChannelGesture(solo, ch, 'solo');
      root.append(vu, hit, solo);
      this.channels.append(root);
      this.strips.push({ root, vu, level: 0, note, solo, tags, hit: hit as HTMLButtonElement, shown: '' });
    }
  }

  update(): void {
    const p = this.player;
    const v = p.view();
    const s = this.mixer.state[v.active];
    const meta = this.mixer.meta[v.active];
    const info = s.info;

    this.autoBtn.setAttribute('aria-pressed', String(v.autoDj));
    const playIcon = v.playing || v.awaitingNext ? 'pause' : 'play';
    if (playIcon !== this.shownPlayIcon) {
      this.shownPlayIcon = playIcon;
      this.playBtn.replaceChildren(icon(playIcon));
    }
    const playLabel = v.needsResume ? 'Resume'
      : v.awaitingNext ? 'Cancel automatic playback' : v.playing ? 'Pause' : 'Play';
    this.playBtn.setAttribute('aria-label', playLabel);
    const count = p.playlist.length;
    this.prevBtn.disabled = v.index <= 0;
    this.nextBtn.disabled = v.index < 0 || v.index + 1 >= count;
    this.playBtn.disabled = !v.awaitingNext && (v.loading || count === 0);
    this.clearBtn.disabled = count === 0 || (count === 1 && v.retainedTrackId !== undefined);
    this.loopBtn.setAttribute('aria-pressed', String(s.loopPattern));
    this.loopBtn.setAttribute('aria-label', !onGrid(meta) ? 'Loop two bars' : 'Loop pattern');
    const ready = v.index >= 0 && !v.loading && s.loaded;
    const canJump = ready && capabilitiesOf(meta).seek;
    const adjustable = p.canAdjustTempo;
    const modified = adjustable && Math.abs(p.tempoRate - 1) > 0.0001;
    const hint = !ready || v.mix ? '' : [
      canJump ? 'Swipe sideways to seek' : '',
      adjustable && !modified ? (deckBpm(meta, info, 1) ? 'Up/down for BPM' : 'Up/down for speed') : '',
    ].filter(Boolean).join(' · ');
    if (this.gestureHint.textContent !== hint) this.gestureHint.textContent = hint;
    this.resetTempo.hidden = !modified;
    if (modified) {
      const label = `${(p.tempoRate * 100).toFixed(1)}% · Reset`;
      if (this.resetTempo.textContent !== label) this.resetTempo.textContent = label;
    }
    this.backBtn.disabled = !canJump || !info || info.pos <= 0;
    this.forwardBtn.disabled = !canJump || !info || info.pos >= info.length - 1;
    this.loopBtn.disabled = !ready || (!onGrid(meta) && !!v.mix);
    this.backBtn.setAttribute('aria-label', !onGrid(meta) ? 'Previous time segment' : 'Previous pattern');
    this.forwardBtn.setAttribute('aria-label', !onGrid(meta) ? 'Next time segment' : 'Next pattern');

    const track = p.track;
    this.title.textContent = meta?.title || track?.name || '';
    this.tempo.update();
    this.fader.update();
    const trackMeta = meta ? [meta.format, tagLine(meta.tags)].filter(Boolean).join(' · ') : '';
    if (this.trackMeta.textContent !== trackMeta) this.trackMeta.textContent = trackMeta;
    this.trackMeta.hidden = !trackMeta;

    if (v.mix) {
      const nextMeta = this.mixer.meta[v.mix.to];
      this.mixText.textContent = `→ ${nextMeta?.title || this.tracks[v.index + 1]?.name || ''}`;
      const kind = v.mix.kind ?? 'fade';
      if (kind !== this.shownMixKind) {
        this.mixIcon.replaceChildren(icon(TRANSITION_ICONS[kind]));
        this.mixIcon.setAttribute('aria-label', TRANSITION_LABELS[kind]);
        this.shownMixKind = kind;
      }
    } else {
      this.mixText.textContent = '\u00a0';
      this.mixIcon.replaceChildren();
      this.shownMixKind = null;
    }
    const key = meta?.analysis?.key?.key;
    this.keyChip.hidden = key === undefined;
    if (key !== undefined && this.keyChip.dataset.key !== String(key)) {
      this.keyChip.dataset.key = String(key);
      this.keyChip.textContent = camelotLabel(key);
      this.keyChip.style.setProperty('--key-color', keyColor(key));
      this.keyChip.title = `Key ${keyName(key)}`;
    }
    const { index: song, count: songs } = this.player.subsong;
    this.songSelect.hidden = songs <= 1;
    if (songs > 1 && this.songSelect.dataset.count !== String(songs)) {
      this.songSelect.dataset.count = String(songs);
      this.songSelect.replaceChildren(...Array.from({ length: songs }, (_, i) => {
        const option = el('option', '', `Song ${i + 1}/${songs}`);
        option.value = String(i);
        return option;
      }));
    }
    if (songs > 1 && this.songSelect.value !== String(song)) this.songSelect.value = String(song);
    this.syncTransition();
    this.normalizeBtn.setAttribute('aria-pressed', String(this.player.normalize));
    this.mixBanner.classList.toggle('on', !!v.mix);
    this.mixBanner.classList.toggle('waiting', !!v.mix && v.mix.phase !== 'fading');
    if (v.mix && !this.mixFrame) this.mixFrame = requestAnimationFrame(() => this.tickMix());

    const channels = info?.channels ?? 0;
    if (channels !== this.strips.length) this.buildStrips(channels);
    const analysis = meta?.analysis;
    const waves = meta?.waves;
    const hasSolo = v.solo.some(Boolean);
    this.unmuteBtn.disabled = !hasSolo && !v.muted.some(Boolean);
    for (let ch = 0; ch < this.strips.length; ch++) {
      const strip = this.strips[ch];
      const c = info?.channel[ch];
      const effectiveMuted = hasSolo ? !v.solo[ch] : !!v.muted[ch];
      strip.root.classList.toggle('muted', effectiveMuted);
      strip.root.classList.toggle('soloed', v.solo[ch]);
      strip.solo.setAttribute('aria-pressed', String(v.solo[ch]));
      strip.hit.setAttribute('aria-pressed', String(v.muted[ch]));
      const level = c && v.playing ? Math.max(0, Math.min(1, c.volume / 64)) : 0;
      if (level !== strip.level) {
        strip.level = level;
        strip.vu.style.transform = `scaleY(${level})`;
      }
      strip.note.textContent = !c || c.volume <= 0 ? '···' : c.note >= 0 ? noteName(c.note) : '♪';
      const fixed = meta?.roles?.[ch];
      this.showTags(strip, ch, fixed ?? analysis?.roles?.[ch] ?? null, waves?.[ch] ?? null,
        fixed ? undefined : analysis?.roleConfidence?.[ch]);
    }

    this.error.textContent = v.error ?? this.lastError;
    this.renderList(v.index, v.nextReady, v.retainedTrackId);
  }

  /** Role icon and chip voice type of a channel, drawn over the top right corner; nothing when unknown. */
  private showTags(strip: View['strips'][number], ch: number, role: ChannelRole | null, wave: VoiceWave | null, confidence?: number) {
    const key = `${role}|${wave}|${confidence}`;
    if (strip.shown === key) return;
    strip.shown = key;
    strip.tags.replaceChildren();
    const tentative = !!role && confidence !== undefined && confidence < 0.85;
    strip.root.classList.toggle('tentative', tentative);
    if (role) strip.root.dataset.role = role;
    else delete strip.root.dataset.role;
    const voice = wave && VOICE_TAGS[wave];
    if (voice) {
      strip.root.style.setProperty('--voice', voice.color);
      const w = 'icon' in voice ? icon(voice.icon) : el('span', 'badge', voice.badge);
      w.classList.add('wave');
      strip.tags.append(w);
    } else strip.root.style.removeProperty('--voice');
    if (role) {
      const r = icon(ROLE_ICONS[role]);
      r.classList.add('role');
      strip.tags.append(r);
    }
    const name = role ? ROLE_LABELS[role] : '';
    const label = tentative ? `Possible ${name} (${Math.floor(confidence * 100)}% confidence)` : name;
    const what = [label, voice?.label].filter(Boolean).join(', ');
    strip.hit.setAttribute('aria-label', `Mute channel ${ch + 1}${what ? ` (${what})` : ''}`);
    strip.hit.title = what;
  }

  /** Empties the queue after a second tap: the first tap turns the button into "Clear all?" for a few seconds. */
  /** The banner's background fills left to right as the crossfade runs, on the audio clock. */
  private tickMix(): void {
    this.mixFrame = 0;
    const { mix, mixProgress } = this.player;
    this.mixBanner.style.setProperty('--progress', `${(mixProgress * 100).toFixed(1)}%`);
    this.fader.update();
    if (mix) this.mixFrame = requestAnimationFrame(() => this.tickMix());
  }

  private clearButton(): HTMLButtonElement {
    const clear = iconButton('clear-queue', 'clearQueue', 'Clear queue');
    const confirmText = el('span', 'clear-confirm', 'Clear all?');
    let timer = 0;
    const reset = () => {
      window.clearTimeout(timer);
      clear.classList.remove('confirming');
      clear.setAttribute('aria-label', 'Clear queue');
      confirmText.remove();
    };
    clear.onclick = () => {
      if (!clear.classList.contains('confirming')) {
        clear.classList.add('confirming');
        clear.setAttribute('aria-label', 'Tap again to remove every track from the queue');
        clear.append(confirmText);
        timer = window.setTimeout(reset, 3000);
        return;
      }
      reset();
      this.handlers.onClearQueue();
    };
    clear.addEventListener('blur', reset);
    this.disconnect.push(reset);
    return clear;
  }

  private renderList(index: number, nextReady: boolean, retainedTrackId?: string) {
    const count = this.tracks.length;
    if (count <= QUEUE_PREVIEW_SIZE) this.queueExpanded = false;
    // setTracks invalidates the key whenever the queue changes.
    const key = `${this.queueExpanded}#${index}#${nextReady}#${retainedTrackId}`;
    if (key === this.renderedListKey) return;
    this.renderedListKey = key;
    this.queueToggle.hidden = count <= QUEUE_PREVIEW_SIZE;
    this.queueToggle.setAttribute('aria-expanded', String(this.queueExpanded));
    this.queueToggle.textContent = this.queueExpanded ? 'Show less' : `Show all ${count} tracks`;
    const visible = this.queueExpanded ? this.tracks : this.tracks.slice(0, QUEUE_PREVIEW_SIZE);
    this.list.replaceChildren(
      ...visible.map((t, i) => {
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
        rm.disabled = t.id === retainedTrackId;
        rm.onclick = () => this.handlers.onRemove(t);
        li.append(rm);
        return li;
      }),
    );
  }
}
