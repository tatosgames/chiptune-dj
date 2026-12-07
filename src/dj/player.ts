import { reportError } from '../error-center';
import type { DeckId, DeckState, MixerCommand, MixerEvent, Quantize } from '../audio/protocol';
import type { ModuleMeta } from '../audio/xmp-engine';
import type { TempoRange } from '../library/midi-tempo';
import { exitOrder, matchTempo, rowsPerSecond, secondsForRows, type TempoMatch } from './tempo';

/** What the player needs from the audio side (the real Mixer, or a fake in tests). */
export interface MixerPort {
  readonly ctx: { readonly currentTime: number };
  readonly state: [DeckState, DeckState];
  readonly meta: [ModuleMeta | null, ModuleMeta | null];
  on(fn: (ev: MixerEvent) => void): () => void;
  send(cmd: MixerCommand): void;
  load(deck: DeckId, data: ArrayBuffer, name?: string): Promise<ModuleMeta>;
  setDeckGain(deck: DeckId, value: number): void;
  crossfade(from: DeckId, to: DeckId, startTime: number, seconds: number): number;
}

export interface Track {
  id: string;
  name: string;
  source: 'set' | 'local';
  /** File extension shown as a tag (MOD, XM, IT...). */
  ext: string;
  bpm?: TempoRange;
  getData(): Promise<ArrayBuffer>;
}

export interface AutoDjSettings {
  /** Start mixing this many patterns before the end of the order list. */
  exitPatterns: number;
  /** Crossfade length in patterns of the outgoing track. */
  fadePatterns: number;
  /** Largest tempo stretch accepted for beat matching (0.12 = 12%). Above it, Auto DJ only crossfades. */
  maxDeviation: number;
  /** Seconds the incoming track takes to glide back to its own tempo after the mix. */
  settleSeconds: number;
}

export const DEFAULT_AUTODJ: AutoDjSettings = { exitPatterns: 4, fadePatterns: 2, maxDeviation: 0.12, settleSeconds: 8 };

export interface MixInfo {
  from: DeckId;
  to: DeckId;
  match: TempoMatch;
  phase: 'waiting' | 'fading';
}

export interface PlayerView {
  index: number;
  active: DeckId;
  playing: boolean;
  autoDj: boolean;
  muted: boolean[];
  solo: number;
  mix: MixInfo | null;
  nextReady: boolean;
  error: string | null;
}

const SETTLE_STEPS = 24;

/**
 * Single owner of playback: playlist position, which deck is live, mute/solo, quantized jumps and Auto DJ.
 * The audio worklet only executes; every decision is taken here.
 */
export class Player {
  private tracks: Track[] = [];
  private queuedPlaylist: Track[] | null = null;
  index = -1;
  active: DeckId = 0;
  autoDj = false;
  settings: AutoDjSettings = { ...DEFAULT_AUTODJ };
  muted: boolean[] = [];
  solo = -1;
  mix: MixInfo | null = null;
  nextReady = false;
  error: string | null = null;
  private nextLoadToken = 0;
  private currentLoadToken = 0;
  private loading = false;
  private fadeTimer: ReturnType<typeof setTimeout> | null = null;
  private settleTimer: ReturnType<typeof setInterval> | null = null;
  private listeners = new Set<() => void>();
  private trackChange = new Set<(index: number) => void>();

  constructor(private mixer: MixerPort) {
    mixer.on((ev) => this.onMixerEvent(ev));
  }

  get idle(): DeckId {
    return this.active === 0 ? 1 : 0;
  }

  get playing(): boolean {
    return this.mixer.state[this.active].playing;
  }

  get track(): Track | null {
    return this.tracks[this.index] ?? null;
  }

  get playlist(): readonly Track[] {
    return this.tracks;
  }

  view(): PlayerView {
    return {
      index: this.index,
      active: this.active,
      playing: this.playing,
      autoDj: this.autoDj,
      muted: this.muted,
      solo: this.solo,
      mix: this.mix,
      nextReady: this.nextReady,
      error: this.error,
    };
  }

  onChange(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  onTrackChange(fn: (index: number) => void): () => void {
    this.trackChange.add(fn);
    return () => this.trackChange.delete(fn);
  }

  private changed() {
    for (const fn of this.listeners) fn();
  }

  setPlaylist(tracks: readonly Track[]): void {
    if (this.mix) {
      // The audio already points at the current pair. A queue edit must not change its incoming track.
      this.queuedPlaylist = [...tracks];
      return;
    }
    const oldNext = this.tracks[this.nextIndex()]?.id;
    this.assignPlaylist([...tracks], this.track);
    if (oldNext !== this.tracks[this.nextIndex()]?.id) {
      this.invalidateNext();
      void this.preloadNext();
    }
    this.changed();
  }

  private assignPlaylist(tracks: Track[], current: Track | null, afterId?: string) {
    const index = current ? tracks.findIndex((track) => track.id === current.id) : -1;
    if (current && index < 0) {
      const position = afterId ? tracks.findIndex((track) => track.id === afterId) + 1 : 0;
      this.tracks = [...tracks.slice(0, position), current, ...tracks.slice(position)];
      this.index = position;
    } else {
      this.tracks = tracks;
      this.index = index;
    }
  }

  private applyQueuedPlaylist(current: Track | null, afterId?: string) {
    if (!this.queuedPlaylist) return;
    const tracks = this.queuedPlaylist;
    this.queuedPlaylist = null;
    this.assignPlaylist(tracks, current, afterId);
  }

  /** Plays a track right away on the live deck, cancelling any mix in progress. */
  async playIndex(i: number): Promise<void> {
    const track = this.tracks[i];
    if (!track) return;
    const token = ++this.currentLoadToken;
    this.loading = true;
    this.invalidateNext();
    this.cancelMix(track);
    this.clearSettle();
    this.mixer.send({ type: 'pause', deck: this.idle });
    this.mixer.setDeckGain(this.active, 1);
    this.mixer.setDeckGain(this.idle, 0);
    this.index = this.tracks.findIndex((item) => item.id === track.id);
    this.error = null;
    this.changed();
    try {
      const data = await track.getData();
      if (token !== this.currentLoadToken) return;
      const meta = await this.mixer.load(this.active, data, track.name);
      if (token !== this.currentLoadToken) return;
      this.resetChannels(meta.channels);
      this.mixer.send({ type: 'play', deck: this.active });
      this.emitTrackChange();
    } catch (err) {
      if (token !== this.currentLoadToken) return;
      const info = reportError(err, 'player.playIndex', { track: track.name, source: track.source, ext: track.ext });
      this.error = `${track.name}: ${info.message}`;
      this.changed();
      return;
    } finally {
      if (token === this.currentLoadToken) this.loading = false;
    }
    void this.preloadNext();
  }

  togglePlay(): void {
    if (this.index < 0) {
      void this.playIndex(0);
      return;
    }
    const playing = this.playing;
    this.mixer.send({ type: playing ? 'pause' : 'play', deck: this.active });
    if (this.mix) this.mixer.send({ type: playing ? 'pause' : 'play', deck: this.mix.to });
  }

  /** With Auto DJ on, "next" mixes in at the next beat; otherwise it cuts to the next track. */
  next(): void {
    if (this.autoDj && this.nextReady && !this.mix) this.startMix('beat');
    else if (this.nextIndex() >= 0) void this.playIndex(this.nextIndex());
  }

  prev(): void {
    const info = this.mixer.state[this.active].info;
    if (info && info.timeMs > 3000) {
      this.mixer.send({ type: 'jump', deck: this.active, order: 0, quantize: 'now' });
      return;
    }
    if (this.index > 0) void this.playIndex(this.index - 1);
  }

  setAutoDj(on: boolean): void {
    this.autoDj = on;
    if (on) void this.preloadNext();
    else {
      this.cancelMix();
      this.invalidateNext();
    }
    this.changed();
  }

  toggleMute(ch: number): void {
    if (this.solo >= 0) {
      // Leaving solo: keep the other channels as they were before.
      this.solo = -1;
    }
    this.muted[ch] = !this.muted[ch];
    this.pushMutes();
  }

  /** Solo a channel; soloing the soloed channel again restores the previous mutes. */
  toggleSolo(ch: number): void {
    this.solo = this.solo === ch ? -1 : ch;
    this.pushMutes();
  }

  /** Jump relative to the current order position, landing on the chosen boundary. */
  jumpBy(delta: number, quantize: Quantize = 'pattern'): void {
    const info = this.mixer.state[this.active].info;
    if (!info) return;
    const target = Math.min(info.length - 1, Math.max(0, info.pos + delta));
    this.mixer.send({ type: 'jump', deck: this.active, order: target, quantize });
  }

  jumpTo(order: number, quantize: Quantize = 'pattern'): void {
    this.mixer.send({ type: 'jump', deck: this.active, order, quantize });
  }

  toggleLoop(): void {
    const s = this.mixer.state[this.active];
    this.mixer.send({ type: 'loopPattern', deck: this.active, enabled: !s.loopPattern });
  }

  private effectiveMutes(): boolean[] {
    if (this.solo >= 0) return this.muted.map((_, ch) => ch !== this.solo);
    return this.muted.slice();
  }

  private pushMutes() {
    this.mixer.send({ type: 'muteMask', deck: this.active, muted: this.effectiveMutes() });
    this.changed();
  }

  private resetChannels(channels: number) {
    this.muted = new Array(channels).fill(false);
    this.solo = -1;
  }

  private nextIndex(): number {
    return this.index + 1 < this.tracks.length ? this.index + 1 : -1;
  }

  private invalidateNext() {
    this.nextReady = false;
    this.nextLoadToken++;
  }

  private async preloadNext(): Promise<void> {
    if (!this.autoDj || this.mix || this.loading || this.index < 0) return;
    const track = this.tracks[this.nextIndex()];
    if (!track) return;
    const deck = this.idle;
    const token = ++this.nextLoadToken;
    this.nextReady = false;
    try {
      const data = await track.getData();
      if (token !== this.nextLoadToken) return;
      await this.mixer.load(deck, data, track.name);
      if (token !== this.nextLoadToken) return;
      this.mixer.setDeckGain(deck, 0);
      this.nextReady = true;
    } catch (err) {
      if (token !== this.nextLoadToken) return;
      const info = reportError(err, 'player.preloadNext', { track: track.name, source: track.source, ext: track.ext });
      this.error = `${track.name}: ${info.message}`;
    }
    this.changed();
  }

  /** Starts the incoming deck in sync with the live one, tempo-matched when the BPMs are close enough. */
  startMix(quantize: Quantize = 'pattern'): void {
    if (this.mix || !this.nextReady) return;
    const from = this.active;
    const to = this.idle;
    const a = this.mixer.state[from];
    const b = this.mixer.state[to];
    const ai = a.info;
    const bi = b.info;
    const rateA = ai ? rowsPerSecond(ai.bpm, ai.speed) / a.tempoFactor : 0;
    const rateB = bi ? rowsPerSecond(bi.bpm, bi.speed) : 0;
    const match = matchTempo(rateA, rateB, this.settings.maxDeviation);
    this.mix = { from, to, match, phase: 'waiting' };
    this.mixer.send({ type: 'tempo', deck: to, factor: match.factor });
    this.mixer.send({ type: 'play', deck: to, syncTo: from, quantize });
    this.changed();
  }

  private beginFade(startTime: number) {
    if (!this.mix) return;
    const s = this.mixer.state[this.mix.from];
    const info = s.info;
    const rows = (info?.numRows || 64) * this.settings.fadePatterns;
    const seconds = info ? secondsForRows(rows, info.bpm, info.speed, s.tempoFactor) : 8;
    this.mix.phase = 'fading';
    const end = this.mixer.crossfade(this.mix.from, this.mix.to, startTime, seconds) + 0.12;
    const finishOnAudioTime = () => {
      const remaining = (end - this.mixer.ctx.currentTime) * 1000;
      if (remaining > 0) {
        // AudioContext.currentTime stops during preview. Recheck instead of ending on wall time.
        this.fadeTimer = setTimeout(finishOnAudioTime, Math.max(4, Math.min(remaining, 80)));
      } else {
        this.finishMix();
      }
    };
    finishOnAudioTime();
    this.changed();
  }

  private finishMix() {
    const mix = this.mix;
    if (!mix) return;
    const outgoing = this.track;
    this.fadeTimer = null;
    this.mixer.send({ type: 'pause', deck: mix.from });
    this.mixer.send({ type: 'loopPattern', deck: mix.from, enabled: false });
    this.active = mix.to;
    this.index = this.nextIndex() >= 0 ? this.index + 1 : this.index;
    this.mix = null;
    this.invalidateNext();
    this.applyQueuedPlaylist(this.track, outgoing?.id);
    const meta = this.mixer.meta[this.active];
    this.resetChannels(meta?.channels ?? 0);
    this.settleTempo(mix.match.factor);
    this.emitTrackChange();
    this.changed();
    void this.preloadNext();
  }

  /** Glides the live deck's tempo factor back to 1 so the track ends up at its own tempo. */
  private settleTempo(from: number) {
    this.clearSettle();
    if (Math.abs(from - 1) < 1e-3) return;
    const deck = this.active;
    const started = this.mixer.ctx.currentTime;
    const duration = this.settings.settleSeconds;
    if (duration <= 0) {
      this.mixer.send({ type: 'tempo', deck, factor: 1 });
      return;
    }
    let lastStep = 0;
    const interval = (duration * 1000) / SETTLE_STEPS;
    this.settleTimer = setInterval(() => {
      const elapsed = this.mixer.ctx.currentTime - started;
      const step = Math.min(SETTLE_STEPS, Math.floor(elapsed / duration * SETTLE_STEPS));
      if (step <= lastStep) return;
      lastStep = step;
      const t = step / SETTLE_STEPS;
      const factor = from + (1 - from) * t;
      this.mixer.send({ type: 'tempo', deck, factor: step >= SETTLE_STEPS ? 1 : factor });
      if (step >= SETTLE_STEPS) this.clearSettle();
    }, interval);
  }

  private clearSettle() {
    if (this.settleTimer) clearInterval(this.settleTimer);
    this.settleTimer = null;
  }

  private cancelMix(current = this.track) {
    if (this.fadeTimer) clearTimeout(this.fadeTimer);
    this.fadeTimer = null;
    if (this.mix) {
      this.mixer.send({ type: 'pause', deck: this.mix.to });
      this.mixer.setDeckGain(this.mix.from, 1);
      this.mixer.setDeckGain(this.mix.to, 0);
      this.mix = null;
      this.invalidateNext();
      this.applyQueuedPlaylist(current);
    }
  }

  private emitTrackChange() {
    for (const fn of this.trackChange) fn(this.index);
  }

  private onMixerEvent(ev: MixerEvent) {
    switch (ev.type) {
      case 'pattern': {
        if (ev.deck !== this.active || !this.autoDj || this.mix || !this.nextReady) break;
        const len = this.mixer.state[this.active].info?.length ?? this.mixer.meta[this.active]?.length ?? 0;
        if (len > 0 && ev.pos >= exitOrder(len, this.settings.exitPatterns)) this.startMix('pattern');
        break;
      }
      case 'started':
        if (this.mix && ev.deck === this.mix.to && this.mix.phase === 'waiting') this.beginFade(ev.contextTime);
        break;
      case 'ended':
        if (ev.deck !== this.active || this.mix) break;
        if (this.autoDj && this.nextReady) this.startMix('beat');
        else if (!this.autoDj) {
          const ni = this.nextIndex();
          if (ni >= 0) void this.playIndex(ni);
          else this.mixer.send({ type: 'pause', deck: this.active });
        }
        break;
      case 'state':
        if (ev.deck === this.active) this.changed();
        break;
    }
  }
}
