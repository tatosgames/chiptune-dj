import { capabilitiesOf, onGrid } from '../audio/deck-engine';
import type { Mixer } from '../audio/mixer';
import type { DeckId, MixerEvent } from '../audio/protocol';
import type { Player } from '../dj/player';
import { deckBpm, exitOrder, rowsPerSecond, TIME_EXIT_MS } from '../dj/tempo';
import { VisualTimeline } from './visual-timeline';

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

interface Glyph {
  deck: DeckId;
  lane: number;
  lanes: number;
  pitch: number;
  text: string;
  trail: string[];
  /** text + trail, the part of a sprite key that does not depend on the frame. */
  key: string;
  hue: number;
  y: number;
  speed: number;
}

/** Drawing cost over the last second, for the diagnostics overlay (?debug). */
export interface VisualizerStats {
  fps: number;
  drawMs: number;
  maxDrawMs: number;
  /** 'full': device pixel ratio up to 2 at the display rate; 'light': ratio 1 at 30 fps, after slow frames. */
  quality: 'full' | 'light';
  sprites: number;
}

/** A note glyph drawn once (text and hex trail) and copied with drawImage afterwards. */
interface Sprite {
  canvas: HTMLCanvasElement;
  /** Offset from the glyph's centre to the sprite's top left corner. */
  dx: number;
  dy: number;
}

const NOTE_NAMES = ['C-', 'C#', 'D-', 'D#', 'E-', 'F-', 'F#', 'G-', 'G#', 'A-', 'A#', 'B-'];
const MAX_GLYPHS = 320;
const FALL_BEATS = 2;
const STRIP_H = 10;
const AMBER_HUE = 42;

const hex2 = (n: number) => n.toString(16).toUpperCase().padStart(2, '0');
const FONT = "ui-monospace, 'SFMono-Regular', Menlo, Consolas, monospace";
/** Sprites kept; a song reuses a few dozen note, instrument and volume combinations. */
const MAX_SPRITES = 600;
/** Mean draw time above which the visualizer switches to the light mode, and below which it goes back. */
const SLOW_DRAW_MS = 6;
const FAST_DRAW_MS = 2.5;
/** Redraw interval while nothing plays and nothing moves. */
const IDLE_FRAME_MS = 250;

export class Visualizer {
  private queue: RowEvent[] = [];
  private glyphs: Glyph[] = [];
  private pulse: [number, number] = [0, 0];
  private pulseHue: [number, number] = [160, AMBER_HUE];
  private laneFlash: number[] = [];
  private last: [RowEvent | null, RowEvent | null] = [null, null];
  private scope = new Float32Array(1024);
  private inViewport = false;
  private frameRequest: number | null = null;
  private lastFrame = 0;
  private ctx2d: CanvasRenderingContext2D | null;
  private readonly timeline: VisualTimeline;
  private readonly events = new AbortController();
  private readonly disconnect: (() => void)[] = [];
  private sprites = new Map<string, Sprite>();
  private quality: VisualizerStats['quality'] = 'full';
  private lastDraw = -Infinity;
  private window = { start: 0, frames: 0, drawMs: 0, maxDrawMs: 0 };
  /** Recent mean draw time, for switching quality. */
  private drawAvg = 0;
  /**
   * Canvas size in CSS pixels, from a ResizeObserver: reading clientWidth in every frame forced a layout of the whole
   * page, because the channel strips change the DOM many times a second (about 1 ms a frame on a desktop).
   */
  private cssSize = { w: 0, h: 0 };
  /** Updated once a second. */
  stats: VisualizerStats = { fps: 0, drawMs: 0, maxDrawMs: 0, quality: 'full', sprites: 0 };
  private draws = 0;
  private drawTime = 0;

  get drawCount(): number { return this.draws; }
  get drawTimeMs(): number { return this.drawTime; }

  constructor(
    private canvas: HTMLCanvasElement,
    private mixer: Mixer,
    private player: Player,
  ) {
    this.ctx2d = canvas.getContext('2d');
    this.cssSize = { w: canvas.clientWidth, h: canvas.clientHeight };
    const resize = new ResizeObserver((entries) => {
      const box = entries[entries.length - 1].contentRect;
      this.cssSize = { w: box.width, h: box.height };
    });
    resize.observe(canvas);
    // A 2D context can be dropped by the GPU process; re-acquire it and keep drawing.
    const { signal } = this.events;
    canvas.addEventListener('contextlost', (e) => e.preventDefault(), { signal });
    canvas.addEventListener('contextrestored', () => (this.ctx2d = canvas.getContext('2d')), { signal });
    this.timeline = new VisualTimeline(canvas, () => {
      const deck = this.player.active;
      const info = this.mixer.state[deck].info;
      const meta = this.mixer.meta[deck];
      const view = this.player.view();
      return {
        length: info?.length ?? 0,
        order: info?.pos ?? 0,
        canSeek: !view.loading && capabilitiesOf(meta).seek && (onGrid(meta) || !view.mix),
        baseBpm: deckBpm(meta, info, 1),
      };
    }, player);
    this.disconnect.push(mixer.on((ev) => {
      if (ev.type === 'row' && this.frameRequest !== null) this.queue.push(ev);
    }));
    this.disconnect.push(player.onTrackChange(() => {
      this.timeline.cancelScrub();
      this.glyphs = this.glyphs.filter((g) => g.deck !== this.player.active);
    }));
    this.disconnect.push(player.onChange(() => this.timeline.update()));
    const intersection = new IntersectionObserver(([entry]) => {
      this.inViewport = entry.isIntersecting;
      this.updateRendering();
    });
    intersection.observe(canvas);
    this.disconnect.push(() => resize.disconnect(), () => intersection.disconnect());
    document.addEventListener('visibilitychange', () => this.updateRendering(), { signal });
  }

  dispose(): void {
    this.events.abort();
    for (const disconnect of this.disconnect.splice(0)) disconnect();
    this.inViewport = false;
    this.updateRendering();
    this.timeline.dispose();
    this.sprites.clear();
    this.ctx2d = null;
  }

  private updateRendering() {
    if (!this.events.signal.aborted && this.inViewport && document.visibilityState === 'visible') {
      if (this.frameRequest === null) {
        this.lastFrame = performance.now();
        this.lastDraw = -Infinity;
        this.frameRequest = requestAnimationFrame(this.frame);
      }
    } else if (this.frameRequest !== null) {
      cancelAnimationFrame(this.frameRequest);
      this.frameRequest = null;
      this.queue.length = 0;
      this.glyphs.length = 0;
      this.laneFlash.length = 0;
      this.pulse = [0, 0];
      this.last = [null, null];
      this.window = { start: 0, frames: 0, drawMs: 0, maxDrawMs: 0 };
      this.stats = { fps: 0, drawMs: 0, maxDrawMs: 0, quality: this.quality, sprites: this.sprites.size };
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
    const notes = ev.notes;
    for (let i = 0; i < notes.length; i += 4) {
      const ch = notes[i], note = notes[i + 1], ins = notes[i + 2], vol = notes[i + 3];
      if (isActive) this.laneFlash[ch] = Math.max(this.laneFlash[ch] ?? 0, Math.min(1, vol / 64 + 0.25));
      const text = `${NOTE_NAMES[note % 12]}${Math.floor(note / 12)}`;
      const trail = [hex2(ins), hex2(Math.min(255, vol))];
      this.glyphs.push({
        deck: ev.deck,
        lane: ch,
        lanes: ev.channels,
        pitch: Math.min(1, Math.max(0, (note - 24) / 72)),
        text,
        trail,
        key: `${text}|${trail[0]}|${trail[1]}`,
        hue: isActive ? (ins * 67 + 150) % 360 : AMBER_HUE,
        y: 0,
        speed: 1 / (FALL_BEATS * beatSeconds),
      });
    }
    if (this.glyphs.length > MAX_GLYPHS) this.glyphs.splice(0, this.glyphs.length - MAX_GLYPHS);
  }

  private frame = (now: number) => {
    if (this.frameRequest === null) return;
    this.frameRequest = requestAnimationFrame(this.frame);
    const heard = this.heardTime();
    while (this.queue.length && this.queue[0].contextTime <= heard) this.consume(this.queue.shift()!);
    if (this.queue.length > 400) this.queue.splice(0, this.queue.length - 400);
    // Light mode draws every other display frame (30 fps on a 60 Hz screen); an idle view a few times a second.
    const idle = !this.mixer.state[0].playing && !this.mixer.state[1].playing && !this.glyphs.length && this.pulse[0] + this.pulse[1] < 0.01;
    const interval = idle ? IDLE_FRAME_MS : this.quality === 'light' ? 1000 / 30 - 4 : 0;
    if (now - this.lastDraw < interval) return;
    this.lastDraw = now;
    const dt = Math.max(0, Math.min(0.1, (now - this.lastFrame) / 1000));
    this.lastFrame = now;
    const start = performance.now();
    const previousDraws = this.draws;
    this.draw(dt);
    if (this.draws !== previousDraws) {
      const duration = performance.now() - start;
      this.drawTime += duration;
      this.measure(now, duration, idle);
    }
  };

  /** Keeps the stats for the overlay and switches quality when drawing gets slow (with hysteresis). */
  private measure(now: number, ms: number, idle: boolean) {
    const w = this.window;
    if (!w.start) w.start = now;
    w.frames++;
    w.drawMs += ms;
    w.maxDrawMs = Math.max(w.maxDrawMs, ms);
    if (!idle) this.drawAvg = this.drawAvg * 0.95 + ms * 0.05;
    if (this.quality === 'full' && this.drawAvg > SLOW_DRAW_MS) this.setQuality('light');
    else if (this.quality === 'light' && this.drawAvg < FAST_DRAW_MS) this.setQuality('full');
    if (now - w.start < 1000) return;
    this.stats = {
      fps: Math.round(w.frames * 1000 / (now - w.start)),
      drawMs: w.drawMs / w.frames,
      maxDrawMs: w.maxDrawMs,
      quality: this.quality,
      sprites: this.sprites.size,
    };
    this.window = { start: now, frames: 0, drawMs: 0, maxDrawMs: 0 };
  }

  private setQuality(quality: VisualizerStats['quality']) {
    this.quality = quality;
    // Sprites are drawn at the pixel ratio; the cost estimate starts again at the new size.
    this.sprites.clear();
    this.drawAvg = quality === 'light' ? (SLOW_DRAW_MS + FAST_DRAW_MS) / 2 : 0;
  }

  /** A glyph's text and trail at full opacity, cached; the caller fades it with globalAlpha. */
  private sprite(gl: Glyph, size: number, sat: number, light: number, mainAlpha: number): Sprite {
    const key = `${gl.key}|${gl.hue}|${sat}|${light}|${mainAlpha}|${size}`;
    let sp = this.sprites.get(key);
    if (sp) {
      // Most recently used last, so the oldest is the first to go.
      this.sprites.delete(key);
      this.sprites.set(key, sp);
      return sp;
    }
    const trailSize = Math.round(size * 0.7);
    const top = (0.35 + gl.trail.length * 0.75) * size + trailSize / 2 + 2;
    const width = Math.ceil(size * 2.4);
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = Math.ceil(top + size / 2 + 4);
    const g = canvas.getContext('2d')!;
    const cx = width / 2;
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.font = `400 ${trailSize}px ${FONT}`;
    for (let k = gl.trail.length; k >= 1; k--) {
      g.fillStyle = `hsla(${gl.hue}, ${sat}%, 60%, ${0.3 - k * 0.1})`;
      g.fillText(gl.trail[k - 1], cx, top - (0.35 + k * 0.75) * size);
    }
    g.font = `700 ${Math.round(size)}px ${FONT}`;
    g.fillStyle = `hsla(${gl.hue}, ${sat}%, ${light}%, ${mainAlpha})`;
    g.fillText(gl.text, cx, top);
    sp = { canvas, dx: -cx, dy: -top };
    this.sprites.set(key, sp);
    if (this.sprites.size > MAX_SPRITES) this.sprites.delete(this.sprites.keys().next().value!);
    return sp;
  }

  private draw(dt: number) {
    const c = this.canvas;
    const g = this.ctx2d;
    const dpr = this.quality === 'light' ? 1 : Math.min(2, window.devicePixelRatio || 1);
    const w = Math.round(this.cssSize.w * dpr);
    const h = Math.round(this.cssSize.h * dpr);
    if (!g || w === 0 || h === 0) return;
    this.draws++;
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
    const hasSolo = view.solo.some(Boolean);
    const muted = (ch: number) => (hasSolo ? !view.solo[ch] : !!view.muted[ch]);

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
    // At most one point every two CSS pixels: more is invisible and costs path work.
    const scope = this.scope;
    const step = Math.max(1, Math.floor(scope.length / Math.max(16, w / (2 * dpr))));
    for (let i = 0; i < scope.length; i += step) {
      const x = (i / (scope.length - 1)) * w;
      const y = rainH / 2 - scope[i] * (rainH / 2) * 0.85;
      if (i === 0) g.moveTo(x, y);
      else g.lineTo(x, y);
    }
    g.stroke();

    // Falling notes with a hex trail.
    // Rounded so that a lane width change of a pixel does not make new sprites.
    const size = Math.round(Math.max(9 * dpr, Math.min(16 * dpr, laneW * 0.3)));
    let alive = 0;
    for (const gl of this.glyphs) {
      gl.y += gl.speed * dt;
      if (gl.y > 1.05) continue;
      this.glyphs[alive++] = gl;
      const gLaneW = w / Math.max(1, gl.lanes);
      const x = gl.lane * gLaneW + gLaneW * (0.2 + 0.6 * gl.pitch);
      const y = gl.y * rainH;
      const isMuted = gl.deck === active && muted(gl.lane);
      const incoming = gl.deck !== active;
      const sp = this.sprite(gl, incoming ? Math.round(size * 0.85) : size, isMuted ? 0 : 85, isMuted ? 60 : 72, incoming ? 0.85 : 1);
      g.globalAlpha = (isMuted ? 0.25 : 1) * (1 - gl.y * 0.75);
      g.drawImage(sp.canvas, Math.round(x + sp.dx), Math.round(y + sp.dy));
    }
    g.globalAlpha = 1;
    this.glyphs.length = alive;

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
    const scrubPosition = this.timeline.scrubPosition;
    if (scrubPosition !== undefined) {
      const target = Math.min(w - dpr, Math.max(dpr, scrubPosition * seg));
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
