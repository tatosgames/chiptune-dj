import { capabilitiesOf, onGrid } from '../audio/deck-engine';
import { loopSeconds } from '../audio/time-loop';
import { readTrackAudio, trackAudioAvailableOffline, type TrackAudio, type TrackAudioSource } from '../audio/track-audio';
import { reportError } from '../error-center';
import { AppError, networkErrorKind } from '../errors';
import type { DeckId, DeckState, MixerCommand, MixerEvent, Quantize, TrackLoadOptions } from '../audio/protocol';
import type { ModuleMeta } from '../audio/xmp-engine';
import type { TempoRange } from '../library/midi-tempo';
import { lastMusicalOrder, type TrackAnalysis } from './analysis';
import { audioAnalysis, rememberAudioAnalysis } from './analysis-cache';
import { isCutCue, patternMixCue, timeMixCue } from './auto-dj-cue';
import { keyCompatibility } from './key';
import { trimGain } from '../audio/loudness';
import type { TransitionMove } from '../audio/mixer';
import { ManualFade } from './manual-fade';
import { PlayerClock } from './player-clock';
import { positionPlaylist } from './player-playlist';
import { loadLoudness, loadSubsongs, rememberMeasurement, saveLoudness, saveSubsongs, trackKey } from './player-storage';
import { planFadeTiming } from './transition-fade';
import { CUT_SECONDS, resolveTransition, swapMasks, type TransitionKind, type TransitionMode } from './transitions';
import { BEATS_PER_BAR, deckBpm, matchTempo, ROWS_PER_BAR, ROWS_PER_BEAT, rowsPerSecond, secondsForRows, type TempoMatch } from './tempo';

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
  moveTransition(from: DeckId, to: DeckId, move: TransitionMove): number;
  /** Measures a track that has no note analysis from its audio (src/audio/mixer.ts). Optional: tests leave it out. */
  analyzeAudio?(data: ArrayBuffer, ext?: string, companions?: Record<string, ArrayBuffer>, subsong?: number,
    slot?: DeckId): Promise<TrackAnalysis | undefined>;
  onPlaybackFault?(handler: (event: Extract<MixerEvent, { type: 'error' }>) => void): void;
  recoverProcessor?(): Promise<void>;
  restorePosition?(deck: DeckId, info: NonNullable<DeckState['info']>): Promise<boolean>;
  unlock?(): Promise<void>;
}

export interface Track extends TrackAudioSource {
  id: string;
  name: string;
  source: 'set' | 'local' | 'online';
  /** File extension shown as a tag (MOD, XM, IT...). */
  ext: string;
  bpm?: TempoRange;
  /** Give a queued remote track playback priority even with Auto DJ turned off. */
  waitAtEnd?: boolean;
  /** Receives the decoded duration when it applies to the whole file. */
  onDuration?(durationMs: number): void;
}

function online(): boolean {
  return typeof navigator === 'undefined' || navigator.onLine !== false;
}

function isTemporaryTrackError(error: unknown): boolean {
  if (error instanceof AppError && error.code === 'ENGINE_INIT_FAILED') return error.details.retryExhausted !== true;
  return networkErrorKind(error) === 'transient' && online();
}

export interface AutoDjSettings {
  /** Start mixing this many patterns before the end of the order list. */
  exitPatterns: number;
  /** Crossfade length in patterns of the outgoing track. */
  fadePatterns: number;
  /** Largest beat-duration adjustment for each incoming track family. */
  maxDeviation: Readonly<Record<'midi' | 'tracker' | 'console', number>>;
  /** Seconds the incoming track takes to glide back to its own tempo after the mix. */
  settleSeconds: number;
  /** Transition style (src/dj/transitions.ts); 'auto' picks one per mix. */
  transition: TransitionMode;
}

export const DEFAULT_AUTODJ: AutoDjSettings = {
  exitPatterns: 4,
  fadePatterns: 2,
  maxDeviation: { midi: 0.25, tracker: 0.20, console: 0.16 },
  settleSeconds: 8,
  transition: 'auto',
};

export interface MixInfo {
  from: DeckId;
  to: DeckId;
  match: TempoMatch;
  phase: 'loading' | 'waiting' | 'fading';
  seek?: { order: number; row: number };
  /** The prepared successor may be farther along in the queue than the next row. */
  trackId?: string;
  /** Outgoing order to loop once it is reached, when its outro is shorter than the crossfade (-1: none). */
  extendOrder?: number;
  /** Transition being played. */
  kind?: TransitionKind;
  /** Audio-clock start and end of the crossfade, once it is scheduled (phase 'fading'). */
  fadeStart?: number;
  fadeEnd?: number;
  /** Set while the fader drives the transition; there is no schedule then. */
  manual?: ManualFade;
}

export interface PlayerView {
  loading: boolean;
  retainedTrackId?: string;
  index: number;
  active: DeckId;
  playing: boolean;
  autoDj: boolean;
  muted: boolean[];
  solo: boolean[];
  mix: MixInfo | null;
  nextReady: boolean;
  error: string | null;
  needsResume: boolean;
  awaitingNext: boolean;
}

/** Glide between two positions of the manual fader: hides its steps without feeling late. */
const HAND_SECONDS = 0.05;
/** The manual fader completes the transition from here, so the last pixel is not needed. */
const FADER_END = 0.985;
/** Shortest time to complete a transition after the fader is released. */
const MIN_RELEASE_SECONDS = 0.3;

const SETTLE_STEPS = 24;
export const MIN_TEMPO_RATE = 0.8;
export const MAX_TEMPO_RATE = 1.2;
const TEMPO_RAMP_SECONDS = 0.18;
const TEMPO_STEP_SECONDS = 0.015;
/** Deck states arrive a few times a second: start the closing loop of a console track this early. */
const LOOP_MARGIN_MS = 500;
/** A silent opening shorter than this is not worth a jump through the worker. */
const MIN_CUED_INTRO_MS = 250;

/**
 * Single owner of playback: playlist position, which deck is live, mute/solo, quantized jumps and Auto DJ.
 * The audio worklet only executes; every decision is taken here.
 */
export class Player {
  private tracks: Track[] = [];
  private queuedPlaylist: Track[] | null = null;
  private retainedTrackId?: string;
  index = -1;
  active: DeckId = 0;
  autoDj = false;
  settings: AutoDjSettings = { ...DEFAULT_AUTODJ };
  muted: boolean[] = [];
  solo: boolean[] = [];
  mix: MixInfo | null = null;
  /** The manual fader starts the incoming track on the beat and at the live BPM. Auto DJ always does. */
  faderSync = true;
  /** Fader moved before the next track was ready: the transition starts as soon as it is. */
  private pendingFade: ManualFade | null = null;
  nextReady = false;
  error: string | null = null;
  /** Volume matching between tracks (src/audio/loudness.ts); the header toggle switches it. */
  normalize = true;
  /** Measured loudness in dB by track id, kept across sessions. */
  private loudness: Map<string, number>;
  /** Track id loaded on each deck, to file its loudness when the worklet reports it. */
  private deckTrack: [string | null, string | null] = [null, null];
  /** Song chosen in multi-song files (NSF, GBS, SID...), by track id, kept across sessions. */
  private subsongs: ReturnType<typeof loadSubsongs>;
  private nextPrefetch: { id: string; bytes: Promise<TrackAudio>; controller: AbortController } | null = null;
  private nextPreparation: AbortController | null = null;
  private preparedNextId: string | null = null;
  private nextExhausted = false;
  private successorFaults = new Set<string>();
  private failedSuccessors = new Set<string>();
  private waitingAtEnd = false;
  private waitingForNetwork = false;
  private retryTrackId: string | null = null;
  private currentLoadToken = 0;
  private currentPreparation?: AbortController;
  private loading = false;
  private recovering = false;
  private processorRecovery?: Promise<void>;
  private processorUnavailable = false;
  private recoveredTrackId: string | null = null;
  private needsResume = false;
  private fadeInDeck: DeckId | null = null;
  private manualTempo: { target: number; applied: number; from: number; started: number; lastStep: number } | null = null;
  private readonly clock: PlayerClock;
  private listeners = new Set<() => void>();
  private trackChange = new Set<(index: number) => void>();

  constructor(
    private mixer: MixerPort,
    private persistMeasurements = true,
    private readonly bundledTitles?: ReadonlyMap<string, string>,
  ) {
    this.loudness = new Map(persistMeasurements ? Object.entries(loadLoudness()) : []);
    this.subsongs = persistMeasurements ? loadSubsongs() : new Map();
    this.clock = new PlayerClock(mixer.ctx);
    mixer.on((ev) => this.onMixerEvent(ev));
    mixer.onPlaybackFault?.((event) => void this.recoverPlayback(event));
  }

  get idle(): DeckId {
    return this.active === 0 ? 1 : 0;
  }

  get playing(): boolean {
    return !this.processorUnavailable && this.mixer.state[this.active].playing;
  }

  get track(): Track | null {
    return this.tracks[this.index] ?? null;
  }

  get playlist(): readonly Track[] {
    return this.tracks;
  }

  get canAdjustTempo(): boolean {
    return this.tempoUnavailableReason() === '';
  }

  private tempoUnavailableReason(): string {
    const meta = this.mixer.meta[this.active];
    const state = this.mixer.state[this.active];
    if (this.mix) return 'Tempo is unavailable during a transition.';
    if (!meta || !state.loaded || this.loading || this.waitingAtEnd || this.processorUnavailable) {
      return 'Tempo is available when a track is ready.';
    }
    if (!capabilitiesOf(meta).tempo) return 'This format does not support tempo adjustment.';
    if (!onGrid(meta) && state.loopPattern) return 'Turn off the loop to adjust the tempo.';
    return '';
  }

  get tempoRate(): number {
    return this.manualTempo?.target ?? 1 / this.mixer.state[this.active].tempoFactor;
  }

  tempoControl(): { bpm: number; original: number; enabled: boolean; reason: string } {
    const { info } = this.mixer.state[this.active];
    const original = deckBpm(this.mixer.meta[this.active], info, 1);
    const reason = this.tempoUnavailableReason() || (original ? '' : 'The original BPM is not available yet.');
    return { bpm: original * this.tempoRate, original, enabled: !reason, reason };
  }

  setBpm(bpm: number): void {
    const control = this.tempoControl();
    if (control.enabled) this.setTempoRate(bpm / control.original);
  }

  resetTempo(): void {
    if (!this.canAdjustTempo) return;
    this.applyTempoImmediately(1);
    this.changed();
  }

  private applyTempoImmediately(rate: number): void {
    this.clock.cancel('settle');
    const now = this.mixer.ctx.currentTime;
    this.manualTempo = { target: rate, applied: rate, from: rate, started: now, lastStep: now };
    this.mixer.send({ type: 'tempo', deck: this.active, factor: 1 / rate });
  }

  setTempoRate(rate: number): void {
    if (!this.canAdjustTempo || !Number.isFinite(rate)) return;
    const target = Math.max(MIN_TEMPO_RATE, Math.min(MAX_TEMPO_RATE, rate));
    if (target === this.tempoRate) return;
    const deck = this.active;
    const now = this.mixer.ctx.currentTime;
    const previous = this.manualTempo;
    const applied = previous?.applied ?? 1 / this.mixer.state[deck].tempoFactor;
    const continuing = previous !== null && this.clock.pending('settle');
    this.manualTempo = {
      target,
      applied,
      from: applied,
      started: continuing ? previous.lastStep : now,
      lastStep: continuing ? previous.lastStep : now,
    };
    if (!continuing) this.clock.run('settle', (time) => {
      const ramp = this.manualTempo;
      if (!ramp || deck !== this.active) return null;
      const elapsed = time - ramp.started;
      const fraction = Math.min(1, (elapsed + 1e-8) / TEMPO_RAMP_SECONDS);
      if (time > ramp.lastStep) {
        // Engines accept an inverse rate. Interpolating the rate makes the audible BPM change linearly.
        ramp.applied = fraction === 1 ? ramp.target : ramp.from + (ramp.target - ramp.from) * fraction;
        ramp.lastStep = time;
        this.mixer.send({ type: 'tempo', deck, factor: 1 / ramp.applied });
      }
      return fraction === 1 ? null : Math.min(time + TEMPO_STEP_SECONDS, ramp.started + TEMPO_RAMP_SECONDS);
    });
    this.changed();
  }

  /** Freeze the current musical rate before handing control of the deck to a transition or load. */
  private holdManualTempo(): void {
    if (!this.manualTempo) return;
    this.clock.cancel('settle');
    this.manualTempo.target = this.manualTempo.applied;
  }

  view(): PlayerView {
    return {
      loading: this.loading,
      retainedTrackId: this.retainedTrackId,
      index: this.index,
      active: this.active,
      playing: this.playing,
      autoDj: this.autoDj,
      muted: this.muted,
      solo: this.solo,
      mix: this.mix,
      nextReady: this.nextReady,
      error: this.error,
      needsResume: this.needsResume,
      awaitingNext: this.waitingAtEnd || this.recovering,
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
    // Direct playlists can supply the bundled asset path in place of its display title.
    const playlist = tracks.map(track => {
      const name = track.source === 'set' && this.bundledTitles?.get(track.name);
      return name ? { ...track, name } : track;
    });
    if (this.mix) {
      // The audio already points at the current pair. A queue edit must not change its incoming track.
      this.queuedPlaylist = playlist;
      return;
    }
    const previous = this.tracks.slice(this.index + 1);
    this.assignPlaylist(playlist, this.track);
    const next = this.tracks.slice(this.index + 1);
    if (previous.length !== next.length || previous.some(({ id }, index) => id !== next[index].id)) {
      this.invalidateNext(true);
      void this.preloadNext();
    }
    this.changed();
  }

  private assignPlaylist(tracks: Track[], current: Track | null, afterId?: string) {
    const positioned = positionPlaylist(tracks, current, afterId);
    this.tracks = positioned.tracks;
    this.index = positioned.index;
    this.retainedTrackId = positioned.tracks === tracks ? undefined : current?.id;
  }

  private releaseRetainedTrack() {
    const current = this.track;
    if (!this.retainedTrackId || current?.id === this.retainedTrackId) return;
    this.assignPlaylist(this.tracks.filter(({ id }) => id !== this.retainedTrackId), current);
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
    const previous = this.track;
    const prefetched = this.nextPrefetch?.id === track.id ? this.nextPrefetch : undefined;
    if (prefetched) this.nextPrefetch = null;
    const fadeIn = !this.playing || this.fadeInDeck !== null || this.clock.pending('pause');
    this.clock.cancel('pause');
    this.fadeInDeck = null;
    const token = ++this.currentLoadToken;
    this.currentPreparation?.abort();
    const controller = this.currentPreparation = prefetched?.controller ?? new AbortController();
    this.loading = true;
    this.holdManualTempo();
    this.recovering = false;
    this.recoveredTrackId = null;
    this.retryTrackId = null;
    this.needsResume = false;
    this.successorFaults.clear();
    this.failedSuccessors.clear();
    this.invalidateNext();
    this.cancelMix(track);
    this.clock.cancel('settle');
    if (!this.processorUnavailable) this.mixer.send({ type: 'pause', deck: this.idle });
    this.mixer.setDeckGain(this.active, 1);
    this.mixer.setDeckGain(this.idle, 0);
    this.index = this.tracks.findIndex((item) => item.id === track.id);
    this.releaseRetainedTrack();
    this.error = null;
    this.changed();
    try {
      const current = () => token === this.currentLoadToken;
      if (this.processorUnavailable) await this.rebuildProcessor();
      const result = await this.prepareTrack(this.active, track, current, prefetched?.bytes, controller.signal);
      if (!current() || !result) return;
      const { meta, retry } = result;
      this.manualTempo = null;
      if (retry) reportError(retry.error, 'player.playIndex', { track: track.name, alternative: 'retry' }, 'recovered');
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
      const info = reportError(err, 'player.playIndex', { track: track.name, source: track.source, ext: track.ext }, 'failed');
      this.retryTrackId = track.id;
      if (previous && this.playing && this.mixer.state[this.active].loaded &&
        this.deckTrack[this.active] === trackKey(previous.id, this.subsongs.get(previous.id))) {
        this.assignPlaylist(this.tracks, previous);
      }
      this.error = `${track.name}: ${info.message}`;
      this.changed();
      return;
    } finally {
      if (token === this.currentLoadToken) {
        this.currentPreparation = undefined;
        this.loading = false;
        this.changed();
      }
    }
    void this.preloadNext();
  }

  togglePlay(): void {
    if (this.waitingAtEnd || this.recovering) {
      this.stop();
      return;
    }
    if (this.loading) return;
    if (this.needsResume) {
      void this.resume();
      return;
    }
    if (!this.playing && this.retryTrackId) {
      const retry = this.tracks.findIndex(({ id }) => id === this.retryTrackId);
      if (retry >= 0) {
        void this.playIndex(retry);
        return;
      }
    }
    if (this.index < 0) {
      void this.playIndex(0);
      return;
    }
    if (this.clock.pending('pause')) {
      this.clock.cancel('pause');
      this.mixer.fadeTransport(1, this.transportFadeSeconds());
      this.settleFade(true);
      void this.preloadNext();
    } else if (this.playing) {
      this.invalidateNext();
      this.parkFade();
      const end = this.mixer.fadeTransport(0, this.transportFadeSeconds());
      this.clock.run('pause', (now) => {
        if (now < end) return end;
        this.pauseDecks();
        return null;
      });
    } else {
      this.mixer.send({ type: 'play', deck: this.active });
      if (this.mix?.phase === 'fading') this.mixer.send({ type: 'play', deck: this.mix.to });
      this.mixer.fadeTransport(1, this.transportFadeSeconds());
      this.settleFade(true);
      void this.preloadNext();
    }
  }

  /** Interrupts pending loads and transitions before starting a new playback session. */
  stop(): void {
    this.holdManualTempo();
    if (this.waitingAtEnd) this.error = null;
    this.currentLoadToken++;
    this.currentPreparation?.abort();
    this.currentPreparation = undefined;
    this.loading = false;
    this.recovering = false;
    this.needsResume = false;
    this.fadeInDeck = null;
    this.clock.cancel('pause');
    this.clock.cancel('settle');
    this.cancelMix();
    this.invalidateNext();
    if (!this.processorUnavailable) {
      this.mixer.send({ type: 'pause', deck: 0 });
      this.mixer.send({ type: 'pause', deck: 1 });
    }
    this.mixer.fadeTransport(0, 0);
    this.changed();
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
    if (this.mix?.manual && this.mix.phase === 'fading') {
      this.completeFade(this.mix, MIN_RELEASE_SECONDS);
      return;
    }
    if (this.autoDj && this.nextReady && !this.mix && this.playing && !this.clock.pending('pause')) this.startMix('beat');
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
    if (on) {
      this.settleFade();
      void this.preloadNext();
    } else {
      // A transition already moved by hand stays where it is.
      if (this.mix?.manual?.target) this.parkFade();
      else if (!this.mix?.seek) this.cancelMix();
      this.invalidateNext();
    }
    this.changed();
  }

  toggleMute(ch: number): void {
    this.setMute(ch, !this.muted[ch]);
  }

  setMute(ch: number, enabled: boolean): void {
    if (this.muted[ch] === undefined) return;
    const hasSolo = this.solo.some(Boolean);
    if (!hasSolo && this.muted[ch] === enabled) return;
    // A Mute action leaves Solo and preserves the other channels' saved mutes.
    if (hasSolo) this.solo.fill(false);
    this.muted[ch] = enabled;
    this.pushMutes();
  }

  toggleSolo(ch: number): void {
    this.setSolo(ch, !this.solo[ch]);
  }

  setSolo(ch: number, enabled: boolean): void {
    if (this.solo[ch] === undefined || this.solo[ch] === enabled) return;
    this.solo[ch] = enabled;
    this.pushMutes();
  }

  unmuteAll(): void {
    if (!this.muted.some(Boolean) && !this.solo.some(Boolean)) return;
    this.muted.fill(false);
    this.solo.fill(false);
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
    if (this.manualTempo && this.clock.pending('settle')) {
      // Bring the live deck to the selected rate before cueing the same song at that rate.
      this.applyTempoImmediately(this.manualTempo.target);
    }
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
      const audio = await readTrackAudio(track, 'high');
      if (this.mix !== mix) return;
      await this.loadDeck(to, track, audio);
      if (this.mix !== mix) return;
      this.clock.cancel('settle');
      mix.phase = 'waiting';
      mix.match.factor = this.manualTempo ? 1 / this.manualTempo.applied : this.mixer.state[from].tempoFactor;
      this.mixer.send({ type: 'tempo', deck: to, factor: mix.match.factor });
      this.mixer.send({ type: 'jump', deck: to, order, row, quantize: 'now' });
      this.mixer.send({ type: 'muteMask', deck: to, muted: this.effectiveMutes() });
      if (this.mixer.state[from].loopPattern) this.mixer.send({ type: 'loopPattern', deck: to, enabled: true, order });
      this.mixer.send({ type: 'play', deck: to, syncTo: from, quantize: 'beat', matchTempo: !this.manualTempo });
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
      if (!s.loopPattern) this.holdManualTempo();
      const beat = this.measuredBeatSeconds();
      this.mixer.send({ type: 'loopPattern', deck: this.active, enabled: !s.loopPattern, ...(beat ? { seconds: loopSeconds(beat) } : {}) });
      return;
    }
    this.mixer.send({ type: 'loopPattern', deck: this.active, enabled: !s.loopPattern });
    if (this.mix?.seek && this.mix.phase !== 'loading') {
      this.mixer.send({ type: 'loopPattern', deck: this.mix.to, enabled: !s.loopPattern, order: this.mix.seek.order });
    }
  }

  /** Beat length of the live deck from its audio or its track's BPM, at its current tempo; 0 when unknown. */
  private measuredBeatSeconds(): number {
    const bpm = this.track?.bpm;
    const measured = this.mixer.meta[this.active]?.analysis?.beat;
    const factor = this.manualTempo ? 1 / this.manualTempo.applied : this.mixer.state[this.active].tempoFactor;
    if (measured) return (measured.periodMs / 1000) * factor;
    return bpm && bpm.min > 0 && Math.abs(bpm.max - bpm.min) < 0.5 ? (60 / bpm.min) * factor : 0;
  }

  private effectiveMutes(): boolean[] {
    if (this.solo.some(Boolean)) return this.solo.map((enabled) => !enabled);
    return this.muted.slice();
  }

  private pushMutes() {
    const muted = this.effectiveMutes();
    if (this.mix?.manual && this.mix.kind === 'swap') this.applySwap(this.mix, this.mix.manual, true);
    else this.mixer.send({ type: 'muteMask', deck: this.active, muted });
    if (this.mix?.seek && this.mix.phase !== 'loading') {
      this.mixer.send({ type: 'muteMask', deck: this.mix.to, muted });
    }
    this.changed();
  }

  private resetChannels(channels: number) {
    this.muted = new Array(channels).fill(false);
    this.solo = new Array(channels).fill(false);
  }

  private nextIndex(): number {
    return this.index + 1 < this.tracks.length ? this.index + 1 : -1;
  }

  private invalidateNext(preserveEnd = false) {
    this.nextPreparation?.abort();
    this.nextPreparation = null;
    this.nextPrefetch?.controller.abort();
    this.nextReady = false;
    this.pendingFade = null;
    this.preparedNextId = null;
    this.nextPrefetch = null;
    this.nextExhausted = false;
    this.waitingForNetwork = false;
    if (!preserveEnd) this.waitingAtEnd = false;
  }

  /** Loads a track on a deck with its volume matching: known loudness applies at once, unknown is measured. */
  private async loadDeck(deck: DeckId, track: Track, { data, companions }: TrackAudio) {
    const subsong = this.subsongs.get(track.id);
    const key = trackKey(track.id, subsong);
    this.deckTrack[deck] = key;
    const meta = await this.mixer.load(deck, data, track.name, { ext: track.ext, companions, measure: !this.loudness.has(key), subsong });
    this.applyTrim(deck);
    this.attachAudioAnalysis(deck, key, track, data, companions, meta, subsong);
    if ((meta.subsongs ?? 1) <= 1 && Number.isFinite(meta.durationMs) && meta.durationMs > 0) {
      track.onDuration?.(meta.durationMs);
    }
    return meta;
  }

  private async prepareTrack(deck: DeckId, track: Track, current: () => boolean,
    bytes?: Promise<TrackAudio>, signal?: AbortSignal): Promise<{ meta: ModuleMeta; retry?: { error: unknown } } | undefined> {
    let audio: TrackAudio | undefined;
    let retry: { error: unknown } | undefined;
    while (current()) {
      try {
        audio ??= await (bytes ?? readTrackAudio(track, 'high', signal));
        if (!current()) return;
        if (this.processorRecovery) await this.processorRecovery;
        if (!current()) return;
        const meta = await this.loadDeck(deck, track, audio);
        if (current()) return { meta, retry };
        return;
      } catch (error) {
        if (!current()) return;
        const rebuilding = error instanceof AppError && error.code === 'AUDIO_PROCESSOR_CRASHED' && this.processorRecovery;
        if (retry || (!rebuilding && !isTemporaryTrackError(error))) throw error;
        retry = { error };
        bytes = undefined;
      }
    }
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
    rememberMeasurement(this.subsongs, 'subsongs', track.id, index);
    if (this.persistMeasurements) saveSubsongs(this.subsongs);
    void this.playIndex(this.index);
  }

  /**
   * Tracks without rows (console decoders) get their Auto DJ analysis from their audio: from the cache, or measured in
   * the background and attached when ready, if the track is still on that deck.
   */
  private attachAudioAnalysis(deck: DeckId, key: string, track: Track, data: ArrayBuffer,
    companions: Record<string, ArrayBuffer> | undefined, meta: ModuleMeta, subsong?: number) {
    if (onGrid(meta) || meta.analysis) return;
    const known = this.persistMeasurements ? audioAnalysis(key) : undefined;
    if (known) {
      meta.analysis = known;
      return;
    }
    if (!this.mixer.analyzeAudio) return;
    void this.mixer.analyzeAudio(data, track.ext, companions, subsong, deck).then((analysis) => {
      if (!analysis) return;
      if (this.persistMeasurements) rememberAudioAnalysis(key, analysis);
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
    const db = id ? this.loudness.get(id) : undefined;
    this.mixer.setDeckTrim(deck, this.normalize && db !== undefined ? trimGain(db) : 1, seconds);
  }

  setNormalize(on: boolean): void {
    if (on === this.normalize) return;
    this.normalize = on;
    this.applyTrim(0, 0.4);
    this.applyTrim(1, 0.4);
    this.changed();
  }

  networkChanged(): void {
    if (!this.autoDj || this.mix || this.nextReady || this.loading) return;
    this.invalidateNext(true);
    void this.preloadNext();
  }

  private warmTrack(track: Track, priority: RequestPriority) {
    if (this.nextPrefetch?.id === track.id) return this.nextPrefetch;
    this.nextPrefetch?.controller.abort();
    const controller = new AbortController();
    const bytes = readTrackAudio(track, priority, controller.signal);
    // The following transition or a manual Next may reuse this promise.
    void bytes.catch(() => {});
    return this.nextPrefetch = { id: track.id, bytes, controller };
  }

  private async preloadNext(fault?: { track: string; error: unknown }): Promise<void> {
    if ((!this.playing && !this.waitingAtEnd) || this.clock.pending('pause') || this.mixer.ctx.state !== 'running' ||
      this.mix || this.loading || this.index < 0 || this.nextReady || this.nextPreparation || this.nextExhausted) return;
    const track = this.tracks[this.nextIndex()];
    if (!track) return;
    if (!this.autoDj && !this.pendingFade) {
      if (online()) this.warmTrack(track, track.waitAtEnd ? 'high' : 'low');
      return;
    }

    const preparation = this.nextPreparation = new AbortController();
    const current = () => !preparation.signal.aborted;
    const deck = this.idle;
    const failures: { track: string; error: unknown }[] = fault ? [fault] : [];
    try {
      for (const candidate of this.tracks.slice(this.index + 1)) {
        if (this.failedSuccessors.has(candidate.id)) continue;
        try {
          if (!online() && !(await trackAudioAvailableOffline(candidate))) {
            if (!current()) return;
            this.waitingForNetwork = true;
            failures.push({ track: candidate.name, error: new AppError('NETWORK_FAILED', 'Track is unavailable offline') });
            continue;
          }
          if (!current()) return;
          const warmed = this.warmTrack(candidate, 'high');
          const result = await this.prepareTrack(deck, candidate, current, warmed.bytes, warmed.controller.signal);
          if (!current() || !result) return;
          if (result.retry) failures.push({ track: candidate.name, error: result.retry.error });
          this.mixer.setDeckGain(deck, 0);
          this.preparedNextId = candidate.id;
          this.nextReady = true;
          this.waitingForNetwork = false;
          this.cueIntro(deck);
          this.reportPreload(failures, 'recovered', {
            alternative: result.retry && failures.length === 1 ? 'retry track' : 'prepare later track', next: candidate.name,
          });
          if (this.waitingAtEnd) this.startPreparedAfterEnd();
          else if (this.pendingFade?.target) this.startManualMix();
          return;
        } catch (error) {
          if (!current()) return;
          failures.push({ track: candidate.name, error });
        }
      }
      this.nextExhausted = true;
      this.pendingFade = null;
      this.reportPreload(failures, this.waitingForNetwork ? 'deferred' : 'failed',
        { alternative: this.waitingForNetwork ? 'wait for connection' : 'finish current track' });
      if (this.waitingAtEnd) this.updateEndStatus();
    } finally {
      if (this.nextPreparation === preparation) {
        this.nextPreparation = null;
        this.changed();
      }
    }
  }

  private reportPreload(failures: { track: string; error: unknown }[], outcome: 'recovered' | 'deferred' | 'failed',
    details: Record<string, unknown>) {
    if (!failures.length) return;
    reportError(failures[0].error, 'player.preloadNext', {
      ...details, track: failures[0].track,
      attempts: failures.map(({ track, error }) => ({ track, message: error instanceof Error ? error.message : String(error) })),
    }, outcome);
  }

  private startPreparedAfterEnd() {
    const trackId = this.preparedNextId;
    if (trackId === null || this.clock.pending('pause')) return;
    const index = this.tracks.findIndex(({ id }) => id === trackId);
    if (index < 0) return;
    this.holdManualTempo();
    this.manualTempo = null;
    this.mixer.send({ type: 'unload', deck: this.active });
    this.active = this.idle;
    this.index = index;
    this.successorFaults.clear();
    this.failedSuccessors.clear();
    this.releaseRetainedTrack();
    this.invalidateNext();
    this.error = null;
    this.mixer.setDeckGain(this.active, 1);
    this.resetChannels(this.mixer.meta[this.active]?.channels ?? 0);
    this.mixer.fadeTransport(0, 0);
    this.fadeInDeck = this.active;
    this.mixer.send({ type: 'play', deck: this.active });
    this.emitTrackChange();
    this.changed();
    void this.preloadNext();
  }

  private updateEndStatus() {
    if (this.waitingForNetwork) this.error = 'Waiting for a connection to play the next track.';
    else {
      this.waitingAtEnd = false;
      this.error = this.nextIndex() >= 0 ? 'No subsequent track could be played.' : null;
    }
  }

  private waitForSuccessor() {
    const next = this.tracks[this.nextIndex()];
    this.mixer.send({ type: 'pause', deck: this.active });
    if (!next) return;
    this.waitingAtEnd = true;
    if (this.nextReady) this.startPreparedAfterEnd();
    else if (this.nextExhausted) this.updateEndStatus();
    else void this.preloadNext();
    this.changed();
  }

  private recoverPendingSelection(fault: AppError, processor: boolean): void {
    if (!processor || !this.mixer.recoverProcessor) {
      reportError(fault, 'player.recoverPlayback', { alternative: 'keep requested track load' }, 'deferred');
      return;
    }
    if (this.processorRecovery) return;
    void this.rebuildProcessor().then(
      () => reportError(fault, 'player.recoverPlayback', { alternative: 'rebuild processor for requested track' }, 'recovered'),
      (error: unknown) => reportError(fault, 'player.recoverPlayback', { alternative: 'rebuild processor for requested track',
        failedWith: error instanceof Error ? error.message : String(error) }, 'failed'),
    );
  }

  private rebuildProcessor(): Promise<void> {
    if (this.processorRecovery) return this.processorRecovery;
    const recovery = this.processorRecovery = this.mixer.recoverProcessor?.()
      ?? Promise.reject(new AppError('AUDIO_PROCESSOR_CRASHED', 'The audio processor cannot be restarted'));
    void recovery.then(
      () => { this.processorUnavailable = false; this.processorRecovery = undefined; },
      () => { this.processorRecovery = undefined; },
    );
    return recovery;
  }

  private async resume() {
    const token = this.currentLoadToken;
    try {
      await this.mixer.unlock?.();
      if (token !== this.currentLoadToken || !this.needsResume || this.mixer.ctx.state !== 'running') return;
      this.needsResume = false;
      this.error = null;
      this.mixer.send({ type: 'play', deck: this.active });
      this.mixer.fadeTransport(1, this.transportFadeSeconds());
      this.changed();
      void this.preloadNext();
    } catch (error) {
      if (token !== this.currentLoadToken) return;
      this.error = reportError(error, 'player.resume', { track: this.track?.name }, 'failed').message;
      this.changed();
    }
  }

  private async recoverPlayback(event: Extract<MixerEvent, { type: 'error' }>) {
    const track = this.track;
    const fault = AppError.fromInfo(event.error);
    const processor = event.error.where === 'mixer.processor';
    if (processor) this.processorUnavailable = true;
    if (this.recovering) return;
    if (this.loading) {
      this.recoverPendingSelection(fault, processor);
      return;
    }
    if (!processor && event.deck !== this.active) {
      const incomingId = this.mix?.trackId ?? this.preparedNextId;
      this.cancelMix();
      this.invalidateNext(true);
      if (incomingId && this.autoDj && this.playing) {
        if (this.successorFaults.has(incomingId)) this.failedSuccessors.add(incomingId);
        this.successorFaults.add(incomingId);
        void this.preloadNext({ track: this.tracks.find(({ id }) => id === incomingId)?.name ?? incomingId, error: fault });
      } else {
        reportError(fault, 'player.recoverPlayback', { alternative: 'keep current deck' }, 'recovered');
        void this.preloadNext();
      }
      return;
    }
    if (!track || this.recoveredTrackId === track.id) {
      if (processor) {
        this.holdManualTempo();
        this.cancelMix();
        this.invalidateNext();
        this.clock.cancel('pause');
        this.clock.cancel('settle');
        this.fadeInDeck = null;
      }
      this.error = reportError(fault, 'player.recoverPlayback', { track: track?.name }, 'failed').message;
      this.retryTrackId = track?.id ?? null;
      if (!processor && this.autoDj) this.waitForSuccessor();
      this.changed();
      return;
    }

    const deck = this.active;
    const { info, loopOrder, loopPattern } = this.mixer.state[deck];
    const wasPlaying = this.mixer.state[deck].playing && !this.clock.pending('pause');
    const token = ++this.currentLoadToken;
    const controller = this.currentPreparation = new AbortController();
    const current = () => token === this.currentLoadToken;
    this.recovering = true;
    this.loading = true;
    this.holdManualTempo();
    this.recoveredTrackId = track.id;
    this.clock.cancel('pause');
    this.clock.cancel('settle');
    this.cancelMix();
    this.invalidateNext();
    this.changed();
    try {
      if (processor) await this.rebuildProcessor();
      if (!current()) return;
      const audio = await readTrackAudio(track, 'high', controller.signal);
      if (!current()) return;
      await this.loadDeck(deck, track, audio);
      if (!current()) return;
      if (this.manualTempo) this.mixer.send({ type: 'tempo', deck, factor: 1 / this.manualTempo.applied });
      this.mixer.setDeckGain(deck, 1);
      this.mixer.send({ type: 'muteMask', deck, muted: this.effectiveMutes() });
      const restored = info && this.mixer.restorePosition ? await this.mixer.restorePosition(deck, info).catch(() => false) : false;
      if (!current()) return;
      if (restored && loopPattern && loopOrder >= 0) {
        this.mixer.send({ type: 'loopPattern', deck, enabled: true, order: loopOrder });
      }
      this.needsResume = wasPlaying && this.mixer.ctx.state !== 'running';
      if (wasPlaying) this.mixer.fadeTransport(0, 0);
      if (wasPlaying && !this.needsResume) {
        this.fadeInDeck = deck;
        this.mixer.send({ type: 'play', deck });
      }
      this.error = null;
      reportError(fault, 'player.recoverPlayback', { track: track.name,
        alternative: restored ? 'restore playback position' : 'restart track' }, this.needsResume ? 'deferred' : 'recovered');
    } catch (error) {
      if (!current()) return;
      this.error = reportError(fault, 'player.recoverPlayback', { track: track.name,
        alternative: 'reload track', failedWith: error instanceof Error ? error.message : String(error) }, 'failed').message;
      this.retryTrackId = track.id;
      this.waitingAtEnd = this.autoDj && wasPlaying && !processor && this.nextIndex() >= 0;
    } finally {
      if (current()) {
        this.currentPreparation = undefined;
        this.loading = false;
        this.recovering = false;
        this.changed();
        void this.preloadNext();
      }
    }
  }

  /** Starts the incoming deck in sync with the live one, tempo-matched when the BPMs are close enough. */
  startMix(quantize: Quantize = 'pattern', sync = true): void {
    if (this.mix || !this.nextReady || this.preparedNextId === null || this.clock.pending('pause')) return;
    this.holdManualTempo();
    const from = this.active;
    const to = this.idle;
    const match = sync ? this.tempoMatch(from, to) : { factor: 1, matched: false, ratio: 1 };
    const kind = this.transitionFor(from, to, match.matched);
    this.mix = { from, to, match, phase: 'waiting', kind, trackId: this.preparedNextId, manual: this.pendingFade ?? undefined };
    this.pendingFade = null;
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
    const incoming = this.mixer.meta[to];
    const capabilities = capabilitiesOf(incoming);
    if (!capabilities.tempo) return { factor: 1, matched: false, ratio: 1 };
    const limits = this.settings.maxDeviation;
    let limit = limits.tracker;
    if (!capabilities.grid) limit = limits.console;
    else if (incoming?.format === 'MIDI') limit = limits.midi;
    return matchTempo(this.beatRate(from), this.beatRate(to, 1), limit);
  }

  /** Beats per second a deck plays at its tempo factor (or at `factor`), 0 when unknown. */
  private beatRate(deck: DeckId, factor = deck === this.active && this.manualTempo
    ? 1 / this.manualTempo.applied : this.mixer.state[deck].tempoFactor): number {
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

  private kindOf(mix: MixInfo): TransitionKind {
    return mix.seek ? 'fade' : mix.kind ?? 'fade';
  }

  private planFade(mix: MixInfo) {
    const { info, tempoFactor, loopPattern } = this.mixer.state[mix.from];
    const outgoing = this.mixer.meta[mix.from];
    // A console track that repeats its ending does not run out of time.
    const endless = !!mix.manual && loopPattern && !onGrid(outgoing);
    return planFadeTiming({
      info: info && endless ? { ...info, timeMs: 0 } : info, grid: onGrid(outgoing), outgoing: outgoing?.analysis, incoming: this.mixer.meta[mix.to]?.analysis,
      outgoingFactor: tempoFactor, incomingFactor: mix.match.factor, seek: !!mix.seek,
      kind: this.kindOf(mix), fadePatterns: this.settings.fadePatterns,
    });
  }

  /** Progress of the running transition, from 0 (outgoing track only) to 1 (incoming track only). */
  get mixProgress(): number {
    const { mix } = this;
    const now = this.mixer.ctx.currentTime;
    if (mix?.manual) return mix.manual.at(now);
    if (mix?.phase !== 'fading' || mix.fadeStart === undefined || mix.fadeEnd === undefined) return 0;
    return Math.max(0, Math.min(1, (now - mix.fadeStart) / Math.max(0.001, mix.fadeEnd - mix.fadeStart)));
  }

  /**
   * State of the manual fader. `active`: it has a transition to move, or one that waits for the next track to load.
   * `waiting`: it has been moved, but the incoming track has not started yet.
   */
  fader(): { enabled: boolean; active: boolean; waiting: boolean; position: number } {
    const mix = this.mix?.seek ? null : this.mix;
    const enabled = this.playing && !this.loading && !this.waitingAtEnd && !this.clock.pending('pause') &&
      this.mixer.ctx.state === 'running' && !this.mix?.seek && (!!mix || this.nextIndex() >= 0);
    return {
      enabled,
      active: !!mix || !!this.pendingFade,
      waiting: mix ? mix.phase !== 'fading' : !!this.pendingFade?.target,
      position: mix ? this.mixProgress : this.pendingFade?.target ?? 0,
    };
  }

  /** The user takes the fader: prepares the next track, or takes over the transition that is already running. */
  grabFader(): void {
    if (!this.fader().enabled) return;
    const { mix } = this;
    if (!mix) {
      if (this.pendingFade) {
        this.pendingFade.held = true;
        return;
      }
      if (this.nextExhausted) this.invalidateNext();
      this.pendingFade = new ManualFade();
      void this.preloadNext();
      return;
    }
    const position = this.mixProgress;
    if (position >= 1 || (!mix.manual && mix.phase === 'fading' && mix.kind === 'cut')) return;
    if (mix.manual) {
      mix.manual.held = true;
      this.parkFade();
    } else {
      this.clock.cancel('fade');
      this.clock.cancel('swap');
      mix.manual = new ManualFade(position);
      mix.fadeStart = mix.fadeEnd = undefined;
      if (mix.phase === 'fading') {
        this.holdOutgoing(mix);
        this.driveFade(mix, position, HAND_SECONDS);
      }
    }
    this.changed();
  }

  /** Moves the fader forward and starts the transition if needed. Positions behind the current one are ignored. */
  moveFader(position: number): void {
    const { mix } = this;
    const manual = mix?.manual ?? this.pendingFade;
    const target = position >= FADER_END ? 1 : position;
    if (!manual?.held || !(target > manual.target) || !this.fader().enabled) return;
    if (mix?.phase === 'fading') {
      this.driveFade(mix, target, HAND_SECONDS);
      return;
    }
    manual.glide(target, this.mixer.ctx.currentTime, 0);
    if (!mix && this.nextReady) this.startManualMix();
    this.changed();
  }

  /** The user lets the fader go: with Auto DJ on the transition completes by itself, otherwise it stays there. */
  releaseFader(): void {
    const manual = this.mix?.manual ?? this.pendingFade;
    if (!manual?.held) return;
    manual.held = false;
    if (!manual.target) this.pendingFade = null;
    this.settleFade();
    this.changed();
  }

  setFaderSync(on: boolean): void {
    this.faderSync = on;
    this.changed();
  }

  private startManualMix() {
    this.startMix(this.faderSync ? 'beat' : 'now', this.faderSync);
  }

  /** Sends one fader movement to the audio graph and finishes the mix when it reaches the end. */
  private driveFade(mix: MixInfo, target: number, seconds: number, from?: number) {
    const { manual } = mix;
    if (!manual) return;
    const now = this.mixer.ctx.currentTime;
    const position = from ?? manual.at(now);
    manual.cutOnBeat = false;
    manual.glide(target, now, seconds);
    const { beatSeconds } = this.planFade(mix);
    const end = this.mixer.moveTransition(mix.from, mix.to,
      { kind: this.kindOf(mix), beatSeconds, position, target: manual.target, seconds });
    const finish = end + 0.12;
    this.clock.run('fade', (time) => {
      this.applySwap(mix, manual);
      if (time < end) return end;
      if (manual.target < 1) return null;
      if (time < finish) return finish;
      this.finishMix();
      return null;
    });
  }

  /** Stops an automatic completion where it is. */
  private parkFade() {
    const { mix } = this;
    const position = this.mixProgress;
    if (!mix?.manual || mix.phase !== 'fading' || position >= 1) return;
    this.driveFade(mix, position, HAND_SECONDS);
  }

  /** Auto DJ carries a released transition to its end; a cut waits for the beat. */
  private settleFade(playing = this.playing && !this.clock.pending('pause')) {
    const { mix } = this;
    const manual = mix?.manual;
    if (!mix || !manual || manual.held || mix.phase !== 'fading' || manual.target >= 1 || !this.autoDj || !playing) return;
    if (mix.kind === 'cut' && manual.target < 0.5 && onGrid(this.mixer.meta[mix.from])) manual.cutOnBeat = true;
    else this.completeFade(mix);
  }

  private completeFade(mix: MixInfo, seconds?: number) {
    if (!mix.manual || mix.manual.at(this.mixer.ctx.currentTime) >= 1) return;
    const left = (1 - this.mixProgress) * this.planFade(mix).seconds;
    this.driveFade(mix, 1, mix.kind === 'cut' ? CUT_SECONDS : seconds ?? Math.max(MIN_RELEASE_SECONDS, left));
  }

  /** The fader can rest halfway for any time: the outgoing track repeats its last musical pattern until the end. */
  private holdOutgoing(mix: MixInfo) {
    const meta = this.mixer.meta[mix.from];
    const { info, loopPattern } = this.mixer.state[mix.from];
    if (!onGrid(meta) || !info) return;
    mix.extendOrder = meta?.analysis ? lastMusicalOrder(meta.analysis) : info.length - 1;
    if (info.pos === mix.extendOrder && !loopPattern) {
      this.mixer.send({ type: 'loopPattern', deck: mix.from, enabled: true, order: mix.extendOrder });
      mix.extendOrder = -1;
    }
  }

  /** Same for tracks without patterns: loops two bars of audio when they are the last ones left. */
  private holdOutgoingAudio(mix: MixInfo, manual: ManualFade, state: DeckState) {
    const { info, loopPattern, tempoFactor } = state;
    if (!info || info.totalMs <= 0 || loopPattern || manual.looping || !state.playing) return;
    const seconds = loopSeconds(this.measuredBeatSeconds());
    const end = Math.min(info.totalMs, this.mixer.meta[mix.from]?.analysis?.outro.endMs ?? Infinity);
    if (info.timeMs < end - seconds * 1000 / tempoFactor - LOOP_MARGIN_MS) return;
    manual.looping = true;
    this.mixer.send({ type: 'loopPattern', deck: mix.from, enabled: true, seconds });
  }

  /** Channel swap by hand: the channels that play follow the fader position. */
  private applySwap(mix: MixInfo, manual: ManualFade, force = false) {
    if (mix.kind !== 'swap' || mix.phase !== 'fading') return;
    const outCh = this.channelsOf(mix.from);
    const inCh = this.channelsOf(mix.to);
    const steps = this.swapSteps(outCh, inCh);
    const step = Math.floor(manual.at(this.mixer.ctx.currentTime) * steps + 1e-6);
    if (step === manual.swapStep && !force) return;
    manual.swapStep = step;
    const mask = step > 0 ? swapMasks(outCh, inCh, steps)[step - 1] : undefined;
    const userMutes = this.effectiveMutes();
    this.mixer.send({ type: 'muteMask', deck: mix.from,
      muted: Array.from({ length: outCh }, (_, ch) => !!mask?.outMuted[ch] || !!userMutes[ch]) });
    this.mixer.send({ type: 'muteMask', deck: mix.to, muted: mask?.inMuted ?? new Array(inCh).fill(true) });
  }

  private swapSteps(outChannels: number, inChannels: number): number {
    return Math.max(2, Math.min(16, Math.max(outChannels, inChannels)));
  }

  private beginFade(startTime: number) {
    const mix = this.mix;
    if (!mix) return;
    if (mix.manual) {
      mix.phase = 'fading';
      this.holdOutgoing(mix);
      this.driveFade(mix, mix.manual.target, HAND_SECONDS, 0);
      this.settleFade();
      this.changed();
      return;
    }
    const { info } = this.mixer.state[mix.from];
    const kind = this.kindOf(mix);
    const { seconds, beatSeconds, extendOrder } = this.planFade(mix);
    if (extendOrder !== undefined) {
      mix.extendOrder = extendOrder;
      if (extendOrder >= 0 && info?.pos === extendOrder) {
        this.mixer.send({ type: 'loopPattern', deck: mix.from, enabled: true, order: extendOrder });
      }
    }
    mix.phase = 'fading';
    mix.fadeStart = startTime;
    mix.fadeEnd = startTime + seconds;
    const end = this.mixer.crossfade(mix.from, mix.to, startTime, seconds, { kind, beatSeconds }) + 0.12;
    if (kind === 'swap') this.scheduleSwap(startTime, seconds);
    this.clock.run('fade', (now) => {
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
    const steps = this.swapSteps(outCh, inCh);
    const masks = swapMasks(outCh, inCh, steps);
    const userMutes = this.effectiveMutes();
    const due = (k: number) => startTime + ((k + 1) / steps) * seconds;
    let next = 0;
    this.clock.run('swap', (now) => {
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

  private finishMix() {
    const mix = this.mix;
    if (!mix) return;
    this.clock.cancel('swap');
    if (mix.kind === 'swap') this.setAllMuted(mix.to, false);
    const outgoing = this.track;
    // The fade has finished on the audio clock. Release the decoder without touching the echo tail.
    this.mixer.send({ type: 'unload', deck: mix.from });
    this.active = mix.to;
    if (mix.trackId !== undefined) {
      this.index = this.tracks.findIndex(({ id }) => id === mix.trackId);
      this.successorFaults.clear();
      this.failedSuccessors.clear();
    }
    this.mix = null;
    this.invalidateNext();
    this.applyQueuedPlaylist(this.track, outgoing?.id);
    this.releaseRetainedTrack();
    if (!mix.seek) this.manualTempo = null;
    if (!this.manualTempo) this.settleTempo(mix.match.factor);
    if (!mix.seek) {
      this.resetChannels(this.mixer.meta[this.active]?.channels ?? 0);
      this.emitTrackChange();
    }
    this.changed();
    void this.preloadNext();
  }

  /** Glides the live deck's tempo factor back to 1 so the track ends up at its own tempo. */
  private settleTempo(from: number) {
    this.clock.cancel('settle');
    if (Math.abs(from - 1) < 1e-3) return;
    const deck = this.active;
    const duration = this.settings.settleSeconds;
    if (duration <= 0) {
      this.mixer.send({ type: 'tempo', deck, factor: 1 });
      return;
    }
    const started = this.mixer.ctx.currentTime;
    let lastStep = 0;
    this.clock.run('settle', (now) => {
      const step = Math.min(SETTLE_STEPS, Math.floor((now - started) / duration * SETTLE_STEPS + 1e-8));
      if (step > lastStep) {
        lastStep = step;
        this.mixer.send({ type: 'tempo', deck, factor: step >= SETTLE_STEPS ? 1 : from + (1 - from) * (step / SETTLE_STEPS) });
      }
      return step >= SETTLE_STEPS ? null : started + (step + 1) * duration / SETTLE_STEPS;
    });
  }

  private cancelMix(current = this.track) {
    this.clock.cancel('fade');
    this.clock.cancel('swap');
    if (this.mix) {
      if (!this.processorUnavailable && this.mix.kind === 'swap') {
        this.mixer.send({ type: 'muteMask', deck: this.mix.from, muted: this.effectiveMutes() });
        this.setAllMuted(this.mix.to, false);
      }
      if (!this.processorUnavailable) this.mixer.send({ type: 'pause', deck: this.mix.to });
      this.mixer.setDeckGain(this.mix.from, 1);
      this.mixer.setDeckGain(this.mix.to, 0);
      this.mix = null;
      this.invalidateNext();
      this.applyQueuedPlaylist(current);
    }
  }

  /** The live deck may hand over to the preloaded one on its own (Auto DJ on, playing, no mix yet). */
  private canAutoMix(deck: DeckId): boolean {
    return deck === this.active && !this.clock.pending('pause') && this.autoDj && !this.mix && this.nextReady;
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
        const cut = !!analysis && analysis.steps.length > 1 && this.transitionFor(this.active, this.idle) === 'cut';
        const len = this.mixer.state[this.active].info?.length ?? this.mixer.meta[this.active]?.length ?? 0;
        const cue = patternMixCue(ev.pos, len, this.settings.exitPatterns, analysis, cut);
        if (cue) this.startMix(cue);
        break;
      }
      case 'row': {
        const manual = this.mix?.manual;
        if (this.mix && manual?.cutOnBeat && ev.deck === this.mix.from && ev.newRow && ev.row % ROWS_PER_BEAT === 0) {
          this.completeFade(this.mix);
          break;
        }
        if (!ev.newRow || !this.canAutoMix(ev.deck)) break;
        const analysis = this.mixer.meta[this.active]?.analysis;
        if (isCutCue(ev.pos, ev.row, analysis) && this.transitionFor(this.active, this.idle) === 'cut') {
          this.startMix('beat');
        }
        break;
      }
      case 'loudness': {
        const id = this.deckTrack[ev.deck];
        if (!id) break;
        rememberMeasurement(this.loudness, 'loudness', id, Math.round(ev.db * 10) / 10);
        if (this.persistMeasurements) saveLoudness(this.loudness);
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
        if (this.mix?.manual && this.mix.phase === 'fading' && ev.deck === this.mix.from &&
          !this.mixer.state[ev.deck].loopPattern) {
          // The outgoing track could not be repeated: nothing is left to hold.
          this.completeFade(this.mix, MIN_RELEASE_SECONDS);
          break;
        }
        if (ev.deck !== this.active || this.clock.pending('pause') || this.mix || this.loading) break;
        if (this.autoDj) {
          if (this.waitingAtEnd) break;
          if (this.nextReady) this.startMix('beat');
          else this.waitForSuccessor();
        } else {
          const ni = this.nextIndex();
          if (ni >= 0) void this.playIndex(ni);
          else this.mixer.send({ type: 'pause', deck: this.active });
        }
        break;
      case 'state': {
        if (ev.deck !== this.active) break;
        if (ev.state.playing) void this.preloadNext();
        const info = ev.state.info;
        if (this.mix?.manual && this.mix.phase === 'fading' && !onGrid(this.mixer.meta[this.active])) {
          this.holdOutgoingAudio(this.mix, this.mix.manual, ev.state);
        }
        if (this.autoDj && !this.clock.pending('pause') && ev.state.playing && info && !onGrid(this.mixer.meta[this.active])) {
          const analysis = this.mixer.meta[this.active]?.analysis;
          const cut = !!analysis && this.nextReady && this.transitionFor(this.active, this.idle) === 'cut';
          const cue = timeMixCue(info.timeMs, info.totalMs, analysis, cut);
          if (cue) this.startMix(cue);
        }
        this.changed();
        break;
      }
    }
  }
}
