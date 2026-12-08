import { capabilitiesOf, onGrid } from '../audio/deck-engine';
import type { Mixer } from '../audio/mixer';
import type { DeckId, MixerEvent } from '../audio/protocol';
import type { Player } from '../dj/player';
import { exitOrder, rowsPerSecond, TIME_EXIT_MS } from '../dj/tempo';

/**
 * Tracker data as pictures, no text labels:
 * - one lane per channel (same order as the strips below); every note written in a row falls in its lane as a
 *   tracker glyph (C#5) with a matrix trail of its instrument and volume in hex; colour = instrument
 * - fall speed follows the song tempo (two beats from top to bottom)
 * - background pulses on every beat, stronger on the first row of a pattern
 * - muted lanes go grey; the incoming deck during an Auto DJ mix falls in amber
 * - bottom strip: one segment per order position, playhead, Auto DJ exit mark
 */

type RowEvent = Extract<MixerEvent, { type: 'row' }>;

interface Scrub {
  pointerId: number;
  length: number;
  position: number;
}

interface Glyph {
  deck: DeckId;
  lane: number;
  lanes: number;
  pitch: number;
  text: string;
  trail: string[];
  hue: number;
  y: number;
  speed: number;
  life: number;
}

const NOTE_NAMES = ['C-', 'C#', 'D-', 'D#', 'E-', 'F-', 'F#', 'G-', 'G#', 'A-', 'A#', 'B-'];
const MAX_GLYPHS = 320;
const FALL_BEATS = 2;
const STRIP_H = 10;
const AMBER_HUE = 42;

const hex2 = (n: number) => n.toString(16).toUpperCase().padStart(2, '0');

export class Visualizer {
  private queue: RowEvent[] = [];
  private glyphs: Glyph[] = [];
  private pulse: [number, number] = [0, 0];
  private pulseHue: [number, number] = [160, AMBER_HUE];
  private laneFlash: number[] = [];
  private last: [RowEvent | null, RowEvent | null] = [null, null];
  private scope = new Float32Array(1024);
  private running = false;
  private lastFrame = 0;
  private ctx2d: CanvasRenderingContext2D | null;
  private timeline = document.createElement('div');
  private scrub: Scrub | null = null;

  constructor(
    private canvas: HTMLCanvasElement,
    private mixer: Mixer,
    private player: Player,
  ) {
    this.ctx2d = canvas.getContext('2d');
    // A 2D context can be dropped by the GPU process; re-acquire it and keep drawing.
    canvas.addEventListener('contextlost', (e) => e.preventDefault());
    canvas.addEventListener('contextrestored', () => (this.ctx2d = canvas.getContext('2d')));
    this.mountTimeline();
    mixer.on((ev) => {
      if (ev.type === 'row' && this.running) this.queue.push(ev);
    });
    player.onTrackChange(() => {
      if (this.scrub) this.endScrub(this.scrub.pointerId);
      this.glyphs = this.glyphs.filter((g) => g.deck !== this.player.active);
    });
    player.onChange(() => this.updateTimeline());
    document.addEventListener('visibilitychange', () => this.toggle());
    this.toggle();
  }

  private mountTimeline() {
    const wrapper = document.createElement('div');
    wrapper.className = 'visual-wrap';
    this.canvas.replaceWith(wrapper);
    wrapper.append(this.canvas, this.timeline);
    const timeline = this.timeline;
    timeline.className = 'visual-timeline';
    timeline.setAttribute('role', 'slider');
    timeline.setAttribute('aria-label', 'Track position');
    timeline.setAttribute('aria-valuemin', '1');
    this.updateTimeline();

    timeline.onpointerdown = (ev) => {
      const state = this.mixer.state[this.player.active];
      const length = state.info?.length ?? 0;
      if (ev.button !== 0 || this.scrub || length <= 0 || !capabilitiesOf(this.mixer.meta[this.player.active]).seek) return;
      timeline.setPointerCapture(ev.pointerId);
      this.scrub = { pointerId: ev.pointerId, length, position: this.timelinePosition(ev.clientX, length) };
      this.updateTimeline();
    };
    timeline.onpointermove = (ev) => {
      if (this.scrub?.pointerId !== ev.pointerId) return;
      this.scrub.position = this.timelinePosition(ev.clientX, this.scrub.length);
      this.updateTimeline();
    };
    timeline.onpointerup = (ev) => {
      if (this.scrub?.pointerId !== ev.pointerId) return;
      const position = this.timelinePosition(ev.clientX, this.scrub.length);
      this.endScrub(ev.pointerId);
      const order = Math.floor(position);
      void this.player.seek(order, position - order);
    };
    timeline.onpointercancel = (ev) => this.endScrub(ev.pointerId);
    timeline.onlostpointercapture = (ev) => this.endScrub(ev.pointerId);
    timeline.onkeydown = (ev) => {
      const info = this.mixer.state[this.player.active].info;
      if (!info?.length || this.scrub || !capabilitiesOf(this.mixer.meta[this.player.active]).seek) return;
      let order = info.pos;
      switch (ev.key) {
        case 'ArrowLeft':
        case 'ArrowDown': order--; break;
        case 'ArrowRight':
        case 'ArrowUp': order++; break;
        case 'Home': order = 0; break;
        case 'End': order = info.length - 1; break;
        default: return;
      }
      ev.preventDefault();
      void this.player.seek(Math.max(0, Math.min(info.length - 1, order)), 0);
    };
  }

  private timelinePosition(clientX: number, length: number): number {
    const { left, width } = this.timeline.getBoundingClientRect();
    const position = width > 0 ? (clientX - left) / width * length : 0;
    return Math.max(0, Math.min(length - 0.000001, position));
  }

  private endScrub(pointerId: number) {
    if (this.scrub?.pointerId !== pointerId) return;
    this.scrub = null;
    if (this.timeline.hasPointerCapture(pointerId)) this.timeline.releasePointerCapture(pointerId);
    this.updateTimeline();
  }

  private updateTimeline() {
    const info = this.mixer.state[this.player.active].info;
    const length = info?.length ?? 0;
    const order = this.scrub ? Math.floor(this.scrub.position) : info?.pos ?? 0;
    const canSeek = length > 0 && capabilitiesOf(this.mixer.meta[this.player.active]).seek;
    this.timeline.tabIndex = canSeek ? 0 : -1;
    this.timeline.setAttribute('aria-disabled', String(!canSeek));
    this.timeline.setAttribute('aria-valuemax', String(Math.max(1, length)));
    this.timeline.setAttribute('aria-valuenow', String(Math.min(Math.max(1, length), Math.max(1, order + 1))));
  }

  private toggle() {
    const run = document.visibilityState === 'visible';
    if (run === this.running) return;
    this.running = run;
    if (run) {
      this.queue.length = 0;
      this.lastFrame = performance.now();
      requestAnimationFrame((t) => this.frame(t));
    }
  }

  /** Context time of the sample currently coming out of the speakers. */
  private heardTime(): number {
    const ctx = this.mixer.ctx;
    const ts = ctx.getOutputTimestamp?.();
    if (ts?.contextTime !== undefined && ts.contextTime > 0) return ts.contextTime;
    return ctx.currentTime - (ctx.outputLatency || ctx.baseLatency || 0);
  }

  private consume(ev: RowEvent) {
    this.last[ev.deck] = ev;
    const active = this.player.active;
    const isActive = ev.deck === active;
    if (!ev.newRow) {
      // notes only (MIDI between rows)
    } else if (ev.row === 0) {
      this.pulse[ev.deck] = 1;
      if (isActive) this.pulseHue[ev.deck] = (ev.pos * 53 + 160) % 360;
    } else if (ev.row % 4 === 0) {
      this.pulse[ev.deck] = Math.max(this.pulse[ev.deck], 0.45);
    }
    const rate = rowsPerSecond(ev.bpm, ev.speed) / (ev.tempoFactor || 1);
    const beatSeconds = rate > 0 ? 4 / rate : 0.5;
    for (let i = 0; i < ev.notes.length; i += 4) {
      const [ch, note, ins, vol] = ev.notes.slice(i, i + 4);
      if (isActive) this.laneFlash[ch] = Math.max(this.laneFlash[ch] ?? 0, Math.min(1, vol / 64 + 0.25));
      this.glyphs.push({
        deck: ev.deck,
        lane: ch,
        lanes: ev.channels,
        pitch: Math.min(1, Math.max(0, (note - 24) / 72)),
        text: `${NOTE_NAMES[note % 12]}${Math.floor(note / 12)}`,
        trail: [hex2(ins), hex2(Math.min(255, vol))],
        hue: isActive ? (ins * 67 + 150) % 360 : AMBER_HUE,
        y: 0,
        speed: 1 / (FALL_BEATS * beatSeconds),
        life: 1,
      });
    }
    if (this.glyphs.length > MAX_GLYPHS) this.glyphs.splice(0, this.glyphs.length - MAX_GLYPHS);
  }

  private frame(now: number) {
    if (!this.running) return;
    const dt = Math.min(0.1, (now - this.lastFrame) / 1000);
    this.lastFrame = now;
    const heard = this.heardTime();
    while (this.queue.length && this.queue[0].contextTime <= heard) this.consume(this.queue.shift()!);
    if (this.queue.length > 400) this.queue.splice(0, this.queue.length - 400);
    this.draw(dt);
    requestAnimationFrame((t) => this.frame(t));
  }

  private draw(dt: number) {
    const c = this.canvas;
    const g = this.ctx2d;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = Math.round(c.clientWidth * dpr);
    const h = Math.round(c.clientHeight * dpr);
    if (!g || w === 0 || h === 0) return;
    if (c.width !== w || c.height !== h) {
      c.width = w;
      c.height = h;
    }
    const view = this.player.view();
    const active = view.active;
    const lastActive = !onGrid(this.mixer.meta[active]) ? null : this.last[active];
    const lanes = Math.max(1, lastActive?.channels ?? this.mixer.meta[active]?.channels ?? 4);
    const stripH = STRIP_H * dpr;
    const rainH = h - stripH - 4 * dpr;
    const laneW = w / lanes;
    const muted = (ch: number) => (view.solo >= 0 ? ch !== view.solo : !!view.muted[ch]);

    const decay = Math.exp(-dt * 5);
    this.pulse[0] *= decay;
    this.pulse[1] *= decay;
    for (let i = 0; i < this.laneFlash.length; i++) this.laneFlash[i] = (this.laneFlash[i] ?? 0) * Math.exp(-dt * 9);

    // Background: beat pulse of the live deck, plus amber pulse of the incoming deck while mixing.
    g.clearRect(0, 0, w, h);
    g.fillStyle = `hsla(${this.pulseHue[active]}, 70%, 50%, ${0.05 + this.pulse[active] * 0.2})`;
    g.fillRect(0, 0, w, rainH);
    if (view.mix) {
      g.fillStyle = `hsla(${AMBER_HUE}, 90%, 55%, ${this.pulse[view.mix.to] * 0.16})`;
      g.fillRect(0, 0, w, rainH);
    }

    // Lanes: flash on notes, grey when muted.
    for (let ch = 0; ch < lanes; ch++) {
      const x = ch * laneW;
      if (muted(ch)) {
        g.fillStyle = 'rgba(0,0,0,0.45)';
        g.fillRect(x, 0, laneW, rainH);
      } else if (this.laneFlash[ch] > 0.01) {
        g.fillStyle = `hsla(${this.pulseHue[active]}, 80%, 60%, ${this.laneFlash[ch] * 0.22})`;
        g.fillRect(x, 0, laneW, rainH);
      }
      if (ch > 0) {
        g.fillStyle = 'rgba(255,255,255,0.05)';
        g.fillRect(Math.round(x), 0, Math.max(1, dpr), rainH);
      }
    }

    // Scope of the master output, behind the notes.
    this.mixer.analyser.getFloatTimeDomainData(this.scope);
    g.strokeStyle = `hsla(${this.pulseHue[active]}, 80%, 70%, 0.35)`;
    g.lineWidth = 1.5 * dpr;
    g.beginPath();
    for (let i = 0; i < this.scope.length; i++) {
      const x = (i / (this.scope.length - 1)) * w;
      const y = rainH / 2 - this.scope[i] * (rainH / 2) * 0.85;
      if (i === 0) g.moveTo(x, y);
      else g.lineTo(x, y);
    }
    g.stroke();

    // Falling notes with a hex trail.
    const size = Math.max(9 * dpr, Math.min(16 * dpr, laneW * 0.3));
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    const alive: Glyph[] = [];
    for (const gl of this.glyphs) {
      gl.y += gl.speed * dt;
      if (gl.y > 1.05) continue;
      alive.push(gl);
      const gLaneW = w / Math.max(1, gl.lanes);
      const x = gl.lane * gLaneW + gLaneW * (0.2 + 0.6 * gl.pitch);
      const y = gl.y * rainH;
      const isMuted = gl.deck === active && muted(gl.lane);
      const fade = 1 - gl.y * 0.75;
      const sat = isMuted ? 0 : 85;
      const alpha = isMuted ? 0.25 : 1;
      const incoming = gl.deck !== active;
      const s = incoming ? size * 0.85 : size;
      g.font = `400 ${Math.round(s * 0.7)}px ui-monospace, 'SFMono-Regular', Menlo, Consolas, monospace`;
      for (let k = gl.trail.length; k >= 1; k--) {
        g.fillStyle = `hsla(${gl.hue}, ${sat}%, 60%, ${alpha * fade * (0.3 - k * 0.1)})`;
        g.fillText(gl.trail[k - 1], x, y - (0.35 + k * 0.75) * s);
      }
      g.font = `700 ${Math.round(s)}px ui-monospace, 'SFMono-Regular', Menlo, Consolas, monospace`;
      g.fillStyle = `hsla(${gl.hue}, ${sat}%, ${isMuted ? 60 : 72}%, ${alpha * fade * (incoming ? 0.85 : 1)})`;
      g.fillText(gl.text, x, y);
    }
    this.glyphs = alive;

    this.drawOrders(g, w, h, stripH, dpr, view.autoDj);
  }

  /** One segment per order position; played ones lit, current one with a playhead, Auto DJ exit in amber. */
  private drawOrders(g: CanvasRenderingContext2D, w: number, h: number, stripH: number, dpr: number, autoDj: boolean) {
    const active = this.player.active;
    const info = this.mixer.state[active].info;
    const timeBased = !onGrid(this.mixer.meta[active]);
    const ev = timeBased ? info : this.last[active] ?? info;
    const len = ev?.length ?? this.mixer.meta[this.player.active]?.length ?? 0;
    const y = h - stripH;
    g.fillStyle = 'rgba(255,255,255,0.06)';
    g.fillRect(0, y, w, stripH);
    if (!ev || len <= 0) return;
    const seg = w / len;
    const gap = len > 1 && seg > 4 * dpr ? Math.max(1, dpr) : 0;
    for (let i = 0; i < len; i++) {
      if (i < ev.pos) g.fillStyle = 'rgba(124, 242, 196, 0.35)';
      else if (i === ev.pos) g.fillStyle = 'rgba(124, 242, 196, 0.6)';
      else g.fillStyle = 'rgba(255, 255, 255, 0.10)';
      g.fillRect(i * seg, y, seg - gap, stripH);
    }
    const head = timeBased && info?.totalMs ? w * info.timeMs / info.totalMs
      : (ev.pos + ev.row / Math.max(1, ev.numRows)) * seg;
    g.fillStyle = '#e9eaee';
    g.fillRect(head - dpr, y - 2 * dpr, 2 * dpr, stripH + 2 * dpr);
    if (autoDj) {
      g.fillStyle = '#ffd166';
      const meta = this.mixer.meta[active];
      const outro = meta?.analysis?.outro.start;
      const outroStep = outro ? meta?.analysis?.steps[outro.step] : undefined;
      // The marker sits where the Auto DJ starts mixing out: the analysed outro, or the fixed fallback.
      const exit = timeBased && info?.totalMs ? w * Math.max(0, Math.min(info.totalMs - TIME_EXIT_MS, outro?.ms ?? Infinity) / info.totalMs)
        : outro && outroStep ? (outroStep.order + outro.row / Math.max(1, meta?.orderRows[outroStep.order] || 64)) * seg
          : exitOrder(len, this.player.settings.exitPatterns) * seg;
      g.fillRect(exit, y - 3 * dpr, 2 * dpr, stripH + 3 * dpr);
    }
    if (this.scrub) {
      const target = Math.min(w - dpr, Math.max(dpr, this.scrub.position * seg));
      g.fillStyle = '#7cf2c4';
      g.fillRect(target - dpr, y - 6 * dpr, 2 * dpr, stripH + 6 * dpr);
      g.beginPath();
      g.moveTo(target - 4 * dpr, y - 6 * dpr);
      g.lineTo(target + 4 * dpr, y - 6 * dpr);
      g.lineTo(target, y);
      g.fill();
    }
  }
}
