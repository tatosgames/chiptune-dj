import { capabilitiesOf, onGrid } from '../audio/deck-engine';
import { loopSeconds } from '../audio/time-loop';
import { reportError } from '../error-center';
import type { DeckId, DeckState, MixerCommand, MixerEvent, Quantize, TrackLoadOptions } from '../audio/protocol';
import type { ModuleMeta } from '../audio/xmp-engine';
import type { TempoRange } from '../library/midi-tempo';
import { cutPoint, planTransition, shouldTriggerMix, type TrackAnalysis } from './analysis';
import { audioAnalysis, rememberAudioAnalysis } from './analysis-cache';
import { keyCompatibility } from './key';
import { trimGain } from '../audio/loudness';
import { CUT_SECONDS, resolveTransition, swapMasks, type TransitionKind, type TransitionMode } from './transitions';
import { exitOrder, matchTempo, ROWS_PER_BEAT, rowsPerSecond, secondsForRows, TIME_EXIT_MS, type TempoMatch } from './tempo';

/** What the player needs from the audio side (the real Mixer, or a fake in tests). */
export interface MixerPort {
  readonly ctx: Pick<AudioContext, 'currentTime' | 'state'>;
  readonly state: [DeckState, DeckState];
  readonly meta: [ModuleMeta | null, ModuleMeta | null];
  on(fn: (ev: MixerEvent) => void): () => void;
  send(cmd: MixerCommand): void;
  load(deck: DeckId, data: ArrayBuffer, name?: string, options?: TrackLoadOptions): Promise<ModuleMeta>;
  setDeckGain(deck: DeckId, value: number): void;
  setDeckTrim(deck: DeckId, gain: number, seconds?: number): void;
  fadeTransport(target: 0 | 1, seconds: number): number;
  crossfade(from: DeckId, to: DeckId, startTime: number, seconds: number, fx?: { kind: TransitionKind; beatSeconds: number }): number;
  /** Measures a track that has no note analysis from its audio (src/audio/mixer.ts). Optional: tests leave it out. */
  analyzeAudio?(data: ArrayBuffer, ext?: string, companions?: Record<string, ArrayBuffer>, subsong?: number): Promise<TrackAnalysis | undefined>;
}

export interface Track {
  id: string;
  name: string;
  source: 'set' | 'local';
  /** File extension shown as a tag (MOD, XM, IT...). */
  ext: string;
  bpm?: TempoRange;
  getData(priority?: RequestPriority): Promise<ArrayBuffer>;
  getCompanions?(priority?: RequestPriority): Promise<Record<string, ArrayBuffer>>;
  /** Prepared remote tracks share a single download for audio and companion files. */
  getAudio?(priority: RequestPriority): Promise<TrackBytes>;
  onLoadError?(phase: 'preload' | 'play'): void;
  onEnded?(): void;
  /** Allow a queued remote track to load at the end if it missed the crossfade window. */
  waitAtEnd?: boolean;
}

type TrackBytes = [ArrayBuffer, Record<string, ArrayBuffer> | undefined];

async function readTrack(track: Track, priority: RequestPriority): Promise<TrackBytes> {
  return track.getAudio?.(priority) ?? Promise.all([track.getData(priority), track.getCompanions?.(priority)]);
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
  /** Transition style (src/dj/transitions.ts); 'auto' picks one per mix. */
  transition: TransitionMode;
}

export const DEFAULT_AUTODJ: AutoDjSettings = { exitPatterns: 4, fadePatterns: 2, maxDeviation: 0.12, settleSeconds: 8, transition: 'auto' };

export interface MixInfo {
  from: DeckId;
  to: DeckId;
  match: TempoMatch;
  phase: 'loading' | 'waiting' | 'fading';
  seek?: { order: number; row: number };
  /** Outgoing order to loop once it is reached, when its outro is shorter than the crossfade (-1: none). */
  extendOrder?: number;
  /** Transition being played. */
  kind?: TransitionKind;
  /** Audio-clock start and end of the crossfade, once it is scheduled (phase 'fading'). */
  fadeStart?: number;
  fadeEnd?: number;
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
/** Shortest overlapping transition: one bar left the blend sounding like a splice when an intro was very short. */
const MIN_MIX_BARS = 2;
/** A silent opening shorter than this is not worth a jump through the worker. */
const MIN_CUED_INTRO_MS = 250;
/** Longest crossfade from measured console intros and outros. */
const MAX_TIME_MIX_SECONDS = 30;
const BEATS_PER_BAR = 4;
const ROWS_PER_BAR = BEATS_PER_BAR * ROWS_PER_BEAT;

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
  /** Volume matching between tracks (src/audio/loudness.ts); the header toggle switches it. */
  normalize = true;
  /** Measured loudness in dB by track id, kept across sessions. */
  private loudness = loadLoudness();
  /** Track id loaded on each deck, to file its loudness when the worklet reports it. */
  private deckTrack: [string | null, string | null] = [null, null];
  /** Song chosen in multi-song files (NSF, GBS, SID...), by track id, kept across sessions. */
  private subsongs = loadSubsongs();
  private nextLoadToken = 0;
  private nextPrefetch: { id: string; bytes: Promise<TrackBytes>; preparing: boolean } | null = null;
  private currentLoadToken = 0;
  private loading = false;
  private fadeInDeck: DeckId | null = null;
  /** Loops on the audio clock (see onAudioClock): transport fade-out, crossfade end, tempo settle, channel swap. */
  private timers: Record<'pause' | 'fade' | 'settle' | 'swap', ReturnType<typeof setTimeout> | null> = {
    pause: null, fade: null, settle: null, swap: null,
  };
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
    const prefetched = this.nextPrefetch?.id === track.id ? this.nextPrefetch.bytes : undefined;
    const fadeIn = !this.playing || this.fadeInDeck !== null || this.timers.pause !== null;
    this.stopClock('pause');
    this.fadeInDeck = null;
    const token = ++this.currentLoadToken;
    this.loading = true;
    this.invalidateNext();
    this.cancelMix(track);
    this.stopClock('settle');
    this.mixer.send({ type: 'pause', deck: this.idle });
    this.mixer.setDeckGain(this.active, 1);
    this.mixer.setDeckGain(this.idle, 0);
    this.index = this.tracks.findIndex((item) => item.id === track.id);
    this.error = null;
    this.changed();
    try {
      const [data, companions] = await (prefetched?.catch((error: unknown) => {
        if (token !== this.currentLoadToken) throw error;
        return readTrack(track, 'high');
      }) ?? readTrack(track, 'high'));
      if (token !== this.currentLoadToken) return;
      const meta = await this.loadDeck(this.active, track, data, companions);
      if (token !== this.currentLoadToken) return;
      this.resetChannels(meta.channels);
      if (fadeIn) {
        this.mixer.fadeTransport(0, 0);
        this.fadeInDeck = this.active;
      }
      this.mixer.send({ type: 'play', deck: this.active });
      this.emitTrackChange();
    } catch (err) {
      if (token !== this.currentLoadToken) return;
      if (fadeIn && this.playing) this.mixer.fadeTransport(1, this.transportFadeSeconds());
      const info = reportError(err, 'player.playIndex', { track: track.name, source: track.source, ext: track.ext });
      this.error = `${track.name}: ${info.message}`;
      this.changed();
      queueMicrotask(() => {
        if (token === this.currentLoadToken) track.onLoadError?.('play');
      });
      return;
    } finally {
      if (token === this.currentLoadToken) this.loading = false;
    }
    void this.preloadNext();
  }

  togglePlay(): void {
    if (this.loading) return;
    if (this.index < 0) {
      void this.playIndex(0);
      return;
    }
    if (this.timers.pause !== null) {
      this.stopClock('pause');
      this.mixer.fadeTransport(1, this.transportFadeSeconds());
      void this.preloadNext();
    } else if (this.playing) {
      const end = this.mixer.fadeTransport(0, this.transportFadeSeconds());
      this.onAudioClock('pause', (now) => {
        if (now < end) return end;
        this.pauseDecks();
        return null;
      });
    } else {
      this.mixer.send({ type: 'play', deck: this.active });
      if (this.mix?.phase === 'fading') this.mixer.send({ type: 'play', deck: this.mix.to });
      this.mixer.fadeTransport(1, this.transportFadeSeconds());
      void this.preloadNext();
    }
  }

  private transportFadeSeconds(): number {
    const { info, tempoFactor } = this.mixer.state[this.active];
    const seconds = info && secondsForRows(ROWS_PER_BAR / 2, info.bpm, info.speed, tempoFactor);
    if (seconds && Number.isFinite(seconds)) return seconds;
    const measured = this.mixer.meta[this.active]?.analysis?.beat;
    if (measured) return ((measured.periodMs * BEATS_PER_BAR) / 2 / 1000) * tempoFactor;
    const bpm = this.track?.bpm?.min;
    return bpm && Number.isFinite(bpm) && bpm > 0 ? 120 / bpm : 1;
  }

  private pauseDecks(): void {
    this.mixer.send({ type: 'pause', deck: this.active });
    if (this.mix?.seek) {
      const { order, row } = this.mix.seek;
      this.cancelMix();
      this.mixer.send({ type: 'jump', deck: this.active, order, row, quantize: 'now' });
      void this.preloadNext();
    } else if (this.mix?.phase === 'fading') {
      this.mixer.send({ type: 'pause', deck: this.mix.to });
    }
  }

  /** With Auto DJ on, "next" mixes in at the next beat; otherwise it cuts to the next track. */
  next(): void {
    if (this.autoDj && this.nextReady && !this.mix && this.playing && this.timers.pause === null) this.startMix('beat');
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
      if (!this.mix?.seek) this.cancelMix();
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
  jumpBy(delta: number, quantize: Quantize = 'beat'): void {
    const info = this.mixer.state[this.active].info;
    if (!info || this.loading || !capabilitiesOf(this.mixer.meta[this.active]).seek) return;
    const target = Math.min(info.length - 1, Math.max(0, info.pos + delta));
    if (target === info.pos) return;
    if (this.mix?.seek) {
      this.cancelMix();
      void this.preloadNext();
    }
    this.mixer.send({ type: 'jump', deck: this.active, order: target, quantize });
  }

  /** Cue a second copy, then replace the live position over one bar without changing tracks. */
  async seek(order: number, rowFraction: number): Promise<void> {
    const track = this.track;
    const from = this.active;
    const meta = this.mixer.meta[from];
    if (!track || !meta?.length || !capabilitiesOf(meta).seek || this.loading ||
      !Number.isInteger(order) || !Number.isFinite(rowFraction)) return;
    order = Math.max(0, Math.min(order, meta.length - 1));
    const live = this.mixer.state[from];
    const rows = meta.orderRows[order] || live.info?.numRows || 64;
    const position = Math.max(0, Math.min(rows - 1, rowFraction * rows));
    if (!onGrid(meta)) {
      if (this.mix) return;
      this.mixer.send({ type: 'jump', deck: from, order, row: Math.floor(position), quantize: 'now' });
      return;
    }
    const row = Math.floor(position / ROWS_PER_BEAT) * ROWS_PER_BEAT;
    this.cancelMix();
    if (!live.playing) {
      this.mixer.send({ type: 'jump', deck: from, order, row, quantize: 'now' });
      void this.preloadNext();
      return;
    }

    this.invalidateNext();
    const to = this.idle;
    const mix: MixInfo = {
      from, to, phase: 'loading', seek: { order, row }, match: { factor: live.tempoFactor, ratio: 1, matched: false },
    };
    this.mix = mix;
    this.mixer.setDeckGain(to, 0);
    this.changed();
    try {
      const [data, companions] = await readTrack(track, 'high');
      if (this.mix !== mix) return;
      await this.loadDeck(to, track, data, companions);
      if (this.mix !== mix) return;
      this.stopClock('settle');
      mix.phase = 'waiting';
      mix.match.factor = this.mixer.state[from].tempoFactor;
      this.mixer.send({ type: 'tempo', deck: to, factor: mix.match.factor });
      this.mixer.send({ type: 'jump', deck: to, order, row, quantize: 'now' });
      this.mixer.send({ type: 'muteMask', deck: to, muted: this.effectiveMutes() });
      if (this.mixer.state[from].loopPattern) this.mixer.send({ type: 'loopPattern', deck: to, enabled: true, order });
      this.mixer.send({ type: 'play', deck: to, syncTo: from, quantize: 'beat', matchTempo: true });
      this.changed();
    } catch (err) {
      if (this.mix !== mix) return;
      const info = reportError(err, 'player.seek', { track: track.name, order, row });
      this.error = info.message;
      this.cancelMix();
      this.changed();
      void this.preloadNext();
    }
  }

  toggleLoop(): void {
    const s = this.mixer.state[this.active];
    if (!onGrid(this.mixer.meta[this.active])) {
      // Console tracks have no patterns: loop two bars of audio, from the track's BPM when known.
      if (this.mix) return;
      const bpm = this.track?.bpm;
      const measured = this.mixer.meta[this.active]?.analysis?.beat;
      const beat = measured ? (measured.periodMs / 1000) * s.tempoFactor
        : bpm && bpm.min > 0 && Math.abs(bpm.max - bpm.min) < 0.5 ? (60 / bpm.min) * s.tempoFactor : 0;
      this.mixer.send({ type: 'loopPattern', deck: this.active, enabled: !s.loopPattern, ...(beat ? { seconds: loopSeconds(beat) } : {}) });
      return;
    }
    this.mixer.send({ type: 'loopPattern', deck: this.active, enabled: !s.loopPattern });
    if (this.mix?.seek && this.mix.phase !== 'loading') {
      this.mixer.send({ type: 'loopPattern', deck: this.mix.to, enabled: !s.loopPattern, order: this.mix.seek.order });
    }
  }

  private effectiveMutes(): boolean[] {
    if (this.solo >= 0) return this.muted.map((_, ch) => ch !== this.solo);
    return this.muted.slice();
  }

  private pushMutes() {
    const muted = this.effectiveMutes();
    this.mixer.send({ type: 'muteMask', deck: this.active, muted });
    if (this.mix?.seek && this.mix.phase !== 'loading') {
      this.mixer.send({ type: 'muteMask', deck: this.mix.to, muted });
    }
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
    this.nextPrefetch = null;
    this.nextLoadToken++;
  }

  /** Loads a track on a deck with its volume matching: known loudness applies at once, unknown is measured. */
  private async loadDeck(deck: DeckId, track: Track, data: ArrayBuffer, companions?: Record<string, ArrayBuffer>) {
    const subsong = this.subsongs.get(track.id);
    const key = trackKey(track.id, subsong);
    this.deckTrack[deck] = key;
    const meta = await this.mixer.load(deck, data, track.name, { ext: track.ext, companions, measure: this.loudness[key] === undefined, subsong });
    this.applyTrim(deck);
    this.attachAudioAnalysis(deck, key, track, data, companions, meta, subsong);
    return meta;
  }

  /** Songs in the live track's file and the one playing (from 0); one song for most formats. */
  get subsong(): { index: number; count: number } {
    const meta = this.mixer.meta[this.active];
    return { index: meta?.subsong ?? 0, count: meta?.subsongs ?? 1 };
  }

  /** Plays another song of the live track's file (NSF, GBS, SID... hold a whole soundtrack); remembered per file. */
  setSubsong(index: number): void {
    const track = this.track;
    const { count } = this.subsong;
    if (!track || this.loading || !Number.isInteger(index) || index < 0 || index >= count) return;
    this.subsongs.set(track.id, index);
    saveSubsongs(this.subsongs);
    void this.playIndex(this.index);
  }

  /**
   * Tracks without rows (console decoders) get their Auto DJ analysis from their audio: from the cache, or measured in
   * the background and attached when ready, if the track is still on that deck.
   */
  private attachAudioAnalysis(deck: DeckId, key: string, track: Track, data: ArrayBuffer,
    companions: Record<string, ArrayBuffer> | undefined, meta: ModuleMeta, subsong?: number) {
    if (onGrid(meta) || meta.analysis) return;
    const known = audioAnalysis(key);
    if (known) {
      meta.analysis = known;
      return;
    }
    if (!this.mixer.analyzeAudio) return;
    void this.mixer.analyzeAudio(data, track.ext, companions, subsong).then((analysis) => {
      if (!analysis) return;
      rememberAudioAnalysis(key, analysis);
      if (this.deckTrack[deck] !== key || this.mixer.meta[deck] !== meta) return;
      meta.analysis = analysis;
      this.cueIntro(deck);
      this.changed();
    });
  }

  /**
   * Moves the waiting deck past a silent opening ahead of the mix, for decoders that cannot jump at once: the jump
   * runs in a Web Worker and may take a while. Decoders that jump for free do it when the mix starts (startMix).
   */
  private cueIntro(deck: DeckId) {
    const meta = this.mixer.meta[deck];
    const capabilities = capabilitiesOf(meta);
    const intro = meta?.analysis?.intro.start;
    const step = intro ? meta?.analysis?.steps[intro.step] : undefined;
    if (deck !== this.idle || this.mix || this.mixer.state[deck].playing || capabilities.instantSeek || !capabilities.seek ||
      !intro || !step || intro.ms < MIN_CUED_INTRO_MS) return;
    this.mixer.send({ type: 'jump', deck, order: step.order, row: intro.row, quantize: 'now', whileIdle: true });
  }

  /** Sets a deck's volume matching gain: 1 when off or not measured yet. */
  private applyTrim(deck: DeckId, seconds = 0) {
    const id = this.deckTrack[deck];
    const db = id ? this.loudness[id] : undefined;
    this.mixer.setDeckTrim(deck, this.normalize && db !== undefined ? trimGain(db) : 1, seconds);
  }

  setNormalize(on: boolean): void {
    if (on === this.normalize) return;
    this.normalize = on;
    this.applyTrim(0, 0.4);
    this.applyTrim(1, 0.4);
    this.changed();
  }

  private async preloadNext(): Promise<void> {
    if (!this.playing || this.timers.pause !== null || this.mixer.ctx.state !== 'running' ||
      this.mix || this.loading || this.index < 0) return;
    const track = this.tracks[this.nextIndex()];
    if (!track) return;
    if (this.nextPrefetch?.id !== track.id) {
      const bytes = readTrack(track, 'low');
      // Manual playback can reuse the bytes. A background failure must not stop the live track.
      void bytes.catch(() => {});
      this.nextPrefetch = { id: track.id, bytes, preparing: false };
    }
    const prefetch = this.nextPrefetch;
    // Manual playback warms the bytes. Auto DJ also needs the idle deck ready to mix.
    if (!this.autoDj || prefetch.preparing) return;
    prefetch.preparing = true;
    const deck = this.idle;
    const token = ++this.nextLoadToken;
    try {
      const [data, companions] = await prefetch.bytes;
      if (token !== this.nextLoadToken) return;
      if (!this.playing || this.timers.pause !== null || this.mixer.ctx.state !== 'running') {
        prefetch.preparing = false;
        return;
      }
      await this.loadDeck(deck, track, data, companions);
      if (token !== this.nextLoadToken) return;
      this.mixer.setDeckGain(deck, 0);
      this.nextReady = true;
      this.cueIntro(deck);
    } catch (err) {
      if (token !== this.nextLoadToken) return;
      const info = reportError(err, 'player.preloadNext', { track: track.name, source: track.source, ext: track.ext });
      this.error = `${track.name}: ${info.message}`;
      track.onLoadError?.('preload');
    }
    this.changed();
  }

  /** Starts the incoming deck in sync with the live one, tempo-matched when the BPMs are close enough. */
  startMix(quantize: Quantize = 'pattern'): void {
    if (this.mix || !this.nextReady || this.timers.pause !== null) return;
    const from = this.active;
    const to = this.idle;
    const match = this.tempoMatch(from, to);
    const kind = this.transitionFor(from, to, match.matched);
    this.mix = { from, to, match, phase: 'waiting', kind };
    // Channel swap: the incoming deck starts with every channel muted and they come in one by one.
    if (kind === 'swap') this.setAllMuted(to, true);
    const intro = this.mixer.meta[to]?.analysis?.intro.start;
    const introStep = intro ? this.mixer.meta[to]?.analysis?.steps[intro.step] : undefined;
    // Skip a silent opening: the incoming deck starts on the beat of its first note. Decoders that cannot jump at
    // once were moved there when the deck was prepared (cueIntro).
    if (capabilitiesOf(this.mixer.meta[to]).instantSeek && intro && introStep && intro.ms > 0) {
      this.mixer.send({ type: 'jump', deck: to, order: introStep.order, row: intro.row, quantize: 'now' });
    }
    this.mixer.send({ type: 'tempo', deck: to, factor: match.factor });
    if (onGrid(this.mixer.meta[from])) {
      // The live deck's rows give the boundary (an incoming console deck starts on it too).
      this.mixer.send({ type: 'play', deck: to, syncTo: from, quantize });
    } else {
      // A console deck: start on its next measured bar when the tempos match, else at once.
      const beat = this.mixer.meta[from]?.analysis?.beat;
      const grid = match.matched && beat && quantize !== 'now'
        ? { periodMs: beat.periodMs * (quantize === 'beat' ? 1 : BEATS_PER_BAR), phaseMs: beat.downbeatMs } : undefined;
      this.mixer.send({ type: 'play', deck: to, syncTo: from, quantize: grid ? 'beat' : 'now', grid });
    }
    this.changed();
  }

  /** The transition for a mix between the two decks, from the setting and both tracks' analysis. */
  transitionFor(from: DeckId, to: DeckId, matched = this.tempoMatch(from, to).matched): TransitionKind {
    const a = this.mixer.meta[from];
    const b = this.mixer.meta[to];
    return resolveTransition(this.settings.transition, {
      outroEnergy: a?.analysis?.outroEnergy,
      introEnergy: b?.analysis?.introEnergy,
      matched,
      keyCompatibility: keyCompatibility(a?.analysis?.key?.key, b?.analysis?.key?.key),
      channels: !!a?.channels && !!b?.channels,
      // Effects and channel swaps need the decks on the same beat; unmatched console decks only crossfade.
      fadeOnly: this.timeBased(from, to) && !matched,
    });
  }

  /**
   * Beat matching between the live deck (at its current tempo factor) and the incoming one. Decks without rows take
   * their tempo from the audio analysis; an incoming deck that cannot change speed is never stretched.
   */
  private tempoMatch(from: DeckId, to: DeckId): TempoMatch {
    if (!capabilitiesOf(this.mixer.meta[to]).tempo) return { factor: 1, matched: false, ratio: 1 };
    return matchTempo(this.beatRate(from), this.beatRate(to, 1), this.settings.maxDeviation);
  }

  /** Beats per second a deck plays at its tempo factor (or at `factor`), 0 when unknown. */
  private beatRate(deck: DeckId, factor = this.mixer.state[deck].tempoFactor): number {
    const info = this.mixer.state[deck].info;
    const meta = this.mixer.meta[deck];
    if (onGrid(meta)) return info ? rowsPerSecond(info.bpm, info.speed) / ROWS_PER_BEAT / factor : 0;
    const bpm = meta?.analysis?.beat?.bpm;
    return bpm ? bpm / 60 / factor : 0;
  }

  private timeBased(from: DeckId, to: DeckId): boolean {
    return !onGrid(this.mixer.meta[from]) || !onGrid(this.mixer.meta[to]);
  }

  setTransition(mode: TransitionMode): void {
    this.settings = { ...this.settings, transition: mode };
    this.changed();
  }

  private beginFade(startTime: number) {
    if (!this.mix) return;
    const s = this.mixer.state[this.mix.from];
    const info = s.info;
    const seek = this.mix.seek;
    const rows = seek ? ROWS_PER_BAR : (info?.numRows || 64) * this.settings.fadePatterns;
    let seconds = !onGrid(this.mixer.meta[this.mix.from]) && info
      ? Math.max(0.15, Math.min(TIME_EXIT_MS / 1000, (info.totalMs - info.timeMs) / 1000))
      : (info && secondsForRows(rows, info.bpm, info.speed, s.tempoFactor)) || (seek ? 2 : 8);
    const outgoing = this.mixer.meta[this.mix.from]?.analysis;
    const beat = outgoing?.beat;
    if (!seek && outgoing && info && !onGrid(this.mixer.meta[this.mix.from])) {
      // Measured intro/outro: the shorter of the two, from two bars up to 30 s, within what is left of A.
      const bar = beat ? (beat.periodMs * BEATS_PER_BAR / 1000) * s.tempoFactor : 2;
      const left = Math.max(0.15, ((info.totalMs - info.timeMs) / 1000) * s.tempoFactor - 0.1);
      const plan = planTransition(outgoing, this.mixer.meta[this.mix.to]?.analysis, s.tempoFactor, this.mix.match.factor, bar * MIN_MIX_BARS,
        MAX_TIME_MIX_SECONDS);
      seconds = Math.min(left, plan.seconds);
      this.mix.extendOrder = -1;
    } else if (!seek && outgoing && info && onGrid(this.mixer.meta[this.mix.from])) {
      // Intro/outro mix: the shorter of A's outro and B's intro, between two bars and 4 patterns of A.
      const bar = secondsForRows(ROWS_PER_BAR, info.bpm, info.speed, s.tempoFactor) || 1;
      const plan = planTransition(outgoing, this.mixer.meta[this.mix.to]?.analysis, s.tempoFactor, this.mix.match.factor, bar * MIN_MIX_BARS,
        secondsForRows((info.numRows || 64) * 4, info.bpm, info.speed, s.tempoFactor) || 30);
      seconds = plan.seconds;
      // A cut has no overlap, so the outgoing deck never needs to be extended.
      this.mix.extendOrder = this.mix.kind === 'cut' ? -1 : plan.extendOrder;
      if (this.mix.extendOrder >= 0 && s.info?.pos === plan.extendOrder) {
        this.mixer.send({ type: 'loopPattern', deck: this.mix.from, enabled: true, order: plan.extendOrder });
      }
    }
    const kind: TransitionKind = seek ? 'fade' : this.mix.kind ?? 'fade';
    if (kind === 'cut') seconds = CUT_SECONDS;
    const beatSeconds = (beat && !onGrid(this.mixer.meta[this.mix.from]) ? (beat.periodMs / 1000) * s.tempoFactor : 0) ||
      (info && secondsForRows(ROWS_PER_BEAT, info.bpm, info.speed, s.tempoFactor)) || 0.5;
    this.mix.phase = 'fading';
    this.mix.fadeStart = startTime;
    this.mix.fadeEnd = startTime + seconds;
    const end = this.mixer.crossfade(this.mix.from, this.mix.to, startTime, seconds, { kind, beatSeconds }) + 0.12;
    if (kind === 'swap') this.scheduleSwap(startTime, seconds);
    this.onAudioClock('fade', (now) => {
      if (now < end) return end;
      this.finishMix();
      return null;
    });
    this.changed();
  }

  /** Mutes outgoing and unmutes incoming channels in steps across the transition (on audio time). */
  private scheduleSwap(startTime: number, seconds: number) {
    const mix = this.mix;
    if (!mix) return;
    const outCh = this.channelsOf(mix.from);
    const inCh = this.channelsOf(mix.to);
    const steps = Math.max(2, Math.min(16, Math.max(outCh, inCh)));
    const masks = swapMasks(outCh, inCh, steps);
    const userMutes = this.effectiveMutes();
    const due = (k: number) => startTime + ((k + 1) / steps) * seconds;
    let next = 0;
    this.onAudioClock('swap', (now) => {
      if (this.mix !== mix) return null;
      for (; next < steps - 1 && now >= due(next); next++) {
        this.mixer.send({ type: 'muteMask', deck: mix.from, muted: masks[next].outMuted.map((x, ch) => x || !!userMutes[ch]) });
        this.mixer.send({ type: 'muteMask', deck: mix.to, muted: masks[next].inMuted });
      }
      return next < steps - 1 ? due(next) : null;
    });
  }

  private channelsOf(deck: DeckId): number {
    return this.mixer.meta[deck]?.channels ?? 0;
  }

  private setAllMuted(deck: DeckId, muted: boolean) {
    this.mixer.send({ type: 'muteMask', deck, muted: new Array(this.channelsOf(deck)).fill(muted) });
  }

  /**
   * Runs `step` with the audio clock's time until it returns null; a number is the audio time to run it again.
   * The clock stands still while the context is suspended (library previews), so nothing advances on wall time.
   */
  private onAudioClock(slot: keyof Player['timers'], step: (now: number) => number | null) {
    this.stopClock(slot);
    const run = () => {
      this.timers[slot] = null;
      if (this.mixer.ctx.state !== 'running') {
        this.timers[slot] = setTimeout(run, 80);
        return;
      }
      const at = step(this.mixer.ctx.currentTime);
      if (at !== null) this.timers[slot] = setTimeout(run, Math.max(4, Math.min((at - this.mixer.ctx.currentTime) * 1000, 80)));
    };
    run();
  }

  private stopClock(slot: keyof Player['timers']) {
    const t = this.timers[slot];
    if (t) clearTimeout(t);
    this.timers[slot] = null;
  }

  private finishMix() {
    const mix = this.mix;
    if (!mix) return;
    this.stopClock('swap');
    if (mix.kind === 'swap') {
      this.setAllMuted(mix.from, false);
      this.setAllMuted(mix.to, false);
    }
    const outgoing = this.track;
    this.mixer.send({ type: 'pause', deck: mix.from });
    this.mixer.send({ type: 'loopPattern', deck: mix.from, enabled: false });
    this.active = mix.to;
    if (!mix.seek) this.index = this.nextIndex() >= 0 ? this.index + 1 : this.index;
    this.mix = null;
    this.invalidateNext();
    this.applyQueuedPlaylist(this.track, outgoing?.id);
    this.settleTempo(mix.match.factor);
    if (!mix.seek) {
      this.resetChannels(this.mixer.meta[this.active]?.channels ?? 0);
      this.emitTrackChange();
    }
    this.changed();
    void this.preloadNext();
  }

  /** Glides the live deck's tempo factor back to 1 so the track ends up at its own tempo. */
  private settleTempo(from: number) {
    this.stopClock('settle');
    if (Math.abs(from - 1) < 1e-3) return;
    const deck = this.active;
    const duration = this.settings.settleSeconds;
    if (duration <= 0) {
      this.mixer.send({ type: 'tempo', deck, factor: 1 });
      return;
    }
    const started = this.mixer.ctx.currentTime;
    let lastStep = 0;
    this.onAudioClock('settle', (now) => {
      const step = Math.min(SETTLE_STEPS, Math.floor((now - started) / duration * SETTLE_STEPS + 1e-8));
      if (step > lastStep) {
        lastStep = step;
        this.mixer.send({ type: 'tempo', deck, factor: step >= SETTLE_STEPS ? 1 : from + (1 - from) * (step / SETTLE_STEPS) });
      }
      return step >= SETTLE_STEPS ? null : started + (step + 1) * duration / SETTLE_STEPS;
    });
  }

  private cancelMix(current = this.track) {
    this.stopClock('fade');
    this.stopClock('swap');
    if (this.mix) {
      if (this.mix.kind === 'swap') {
        this.mixer.send({ type: 'muteMask', deck: this.mix.from, muted: this.effectiveMutes() });
        this.setAllMuted(this.mix.to, false);
      }
      this.mixer.send({ type: 'pause', deck: this.mix.to });
      this.mixer.setDeckGain(this.mix.from, 1);
      this.mixer.setDeckGain(this.mix.to, 0);
      this.mix = null;
      this.invalidateNext();
      this.applyQueuedPlaylist(current);
    }
  }

  /** The live deck may hand over to the preloaded one on its own (Auto DJ on, playing, no mix yet). */
  private canAutoMix(deck: DeckId): boolean {
    return deck === this.active && this.timers.pause === null && this.autoDj && !this.mix && this.nextReady;
  }

  private emitTrackChange() {
    for (const fn of this.trackChange) fn(this.index);
  }

  private onMixerEvent(ev: MixerEvent) {
    switch (ev.type) {
      case 'pattern': {
        const mix = this.mix;
        if (mix && ev.deck === mix.from && mix.phase === 'fading' && mix.extendOrder !== undefined && mix.extendOrder >= 0 &&
          ev.pos === mix.extendOrder) {
          // A's outro ran out before the crossfade: repeat its last musical pattern until the fade ends.
          this.mixer.send({ type: 'loopPattern', deck: mix.from, enabled: true, order: mix.extendOrder });
          mix.extendOrder = -1;
          break;
        }
        if (!this.canAutoMix(ev.deck)) break;
        const analysis = this.mixer.meta[this.active]?.analysis;
        if (analysis && analysis.steps.length > 1) {
          // A cut has no overlap: it waits for the end of the music instead of the start of the outro; when that end is
          // inside the pattern, the row events below take it on the beat.
          const cut = this.transitionFor(this.active, this.idle) === 'cut';
          if (!(cut && cutPoint(analysis)) && shouldTriggerMix(analysis, ev.pos, cut)) this.startMix('pattern');
          break;
        }
        const len = this.mixer.state[this.active].info?.length ?? this.mixer.meta[this.active]?.length ?? 0;
        if (len > 0 && ev.pos >= exitOrder(len, this.settings.exitPatterns)) this.startMix('pattern');
        break;
      }
      case 'row': {
        if (!ev.newRow || !this.canAutoMix(ev.deck)) break;
        const analysis = this.mixer.meta[this.active]?.analysis;
        const point = analysis && cutPoint(analysis);
        // Cut on the beat one bar after the last note: start the incoming deck on the next beat from the beat before.
        if (point && ev.pos === point.order && ev.row >= point.row - ROWS_PER_BEAT &&
          this.transitionFor(this.active, this.idle) === 'cut') this.startMix('beat');
        break;
      }
      case 'loudness': {
        const id = this.deckTrack[ev.deck];
        if (!id) break;
        this.loudness[id] = Math.round(ev.db * 10) / 10;
        saveLoudness(this.loudness);
        // A track already playing glides to its new level; a waiting one is silent, so it changes at once.
        this.applyTrim(ev.deck, this.mixer.state[ev.deck].playing ? 3 : 0);
        break;
      }
      case 'started':
        if (ev.deck === this.fadeInDeck) {
          this.fadeInDeck = null;
          this.mixer.fadeTransport(1, this.transportFadeSeconds());
        }
        if (this.mix && ev.deck === this.mix.to && this.mix.phase === 'waiting') {
          if (this.mix.seek && ev.tempoFactor !== undefined) this.mix.match.factor = ev.tempoFactor;
          this.beginFade(ev.contextTime);
        }
        break;
      case 'ended':
        if (ev.deck !== this.active || this.timers.pause !== null || this.mix) break;
        if (this.nextIndex() < 0 && this.track?.onEnded) {
          this.mixer.send({ type: 'pause', deck: this.active });
          this.track.onEnded();
          break;
        }
        if (this.autoDj && this.nextReady) this.startMix('beat');
        else if (!this.autoDj || this.track?.waitAtEnd || this.tracks[this.nextIndex()]?.waitAtEnd) {
          const ni = this.nextIndex();
          if (ni >= 0) void this.playIndex(ni);
          else this.mixer.send({ type: 'pause', deck: this.active });
        }
        break;
      case 'state': {
        if (ev.deck !== this.active) break;
        if (ev.state.playing) void this.preloadNext();
        const info = ev.state.info;
        if (this.autoDj && this.timers.pause === null && ev.state.playing && info && !onGrid(this.mixer.meta[this.active])) {
          // Console decks: mix out at the measured outro (starting on the bar before it), else in the last 4 seconds.
          const analysis = this.mixer.meta[this.active]?.analysis;
          const barMs = analysis?.beat ? analysis.beat.periodMs * BEATS_PER_BAR : 0;
          // A cut has no overlap: it waits for the end of the music instead of the start of the outro.
          const cut = !!analysis && this.nextReady && this.transitionFor(this.active, this.idle) === 'cut';
          const exitAt = analysis ? (cut ? analysis.outro.endMs : analysis.outro.start.ms) - barMs : Infinity;
          const exitMs = Math.min(exitAt, info.totalMs - TIME_EXIT_MS);
          if (info.timeMs >= exitMs) this.startMix(analysis?.beat ? 'pattern' : 'now');
        }
        this.changed();
        break;
      }
    }
  }
}

/** Cache key of a track: its id, plus the song for a chosen song of a multi-song file. */
function trackKey(id: string, subsong?: number): string {
  return subsong === undefined ? id : `${id}#${subsong}`;
}

const SUBSONG_KEY = 'chiptune-dj.subsongs';

function loadSubsongs(): Map<string, number> {
  try {
    const raw = JSON.parse(globalThis.localStorage?.getItem(SUBSONG_KEY) ?? '{}') as unknown;
    if (!raw || typeof raw !== 'object') return new Map();
    return new Map(Object.entries(raw).filter((entry): entry is [string, number] => Number.isInteger(entry[1]) && entry[1] >= 0 && entry[1] < 256));
  } catch {
    return new Map();
  }
}

function saveSubsongs(values: Map<string, number>) {
  try {
    globalThis.localStorage?.setItem(SUBSONG_KEY, JSON.stringify(Object.fromEntries([...values].slice(-500))));
  } catch {
    // No storage: the choice is kept for this session only.
  }
}

const LOUDNESS_KEY = 'chiptune-dj.loudness';
/** Oldest entries are dropped past this many tracks. */
const LOUDNESS_MAX = 2000;

function loadLoudness(): Record<string, number> {
  try {
    const raw = JSON.parse(globalThis.localStorage?.getItem(LOUDNESS_KEY) ?? '{}') as unknown;
    if (!raw || typeof raw !== 'object') return {};
    return Object.fromEntries(Object.entries(raw).filter(([, v]) => typeof v === 'number' && v > -80 && v < 10)) as Record<string, number>;
  } catch {
    return {};
  }
}

function saveLoudness(values: Record<string, number>) {
  try {
    const entries = Object.entries(values);
    globalThis.localStorage?.setItem(LOUDNESS_KEY, JSON.stringify(Object.fromEntries(entries.slice(-LOUDNESS_MAX))));
  } catch {
    // No storage: measurements are kept for this session only.
  }
}
