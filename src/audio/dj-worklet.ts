/// <reference lib="webworker" />
/**
 * AudioWorklet that hosts both decks. Keeping them in one processor makes sync sample-accurate:
 * a deck can start, jump or loop exactly on the other deck's row, beat or pattern boundary.
 * Output 0 = deck A, output 1 = deck B (stereo each); gain and crossfade live in the Web Audio graph.
 */
import { XmpEngine, type ModuleMeta } from './xmp-engine';
import { MidiEngine, SynthSlot } from './midi-engine';
import { ConsoleEngine } from './console-engine';
import { StreamEngine } from './stream-engine';
import { BeatTracker, LOOP_MAX_SECONDS, TimeLoop, loopSeconds } from './time-loop';
import type { DeckEngine } from './deck-engine';
import { isMidi, type ConsoleEngineId } from '../formats/registry';
import { AppError, describeBytes, toErrorInfo } from '../errors';
import { rowsPerSecond } from '../dj/tempo';
import { LoudnessMeter } from './loudness';
import type { BasicSoundBank } from 'spessasynth_core';
import type { DeckId, DeckState, MixerCommand, MixerEvent, Quantize } from './protocol';

declare const sampleRate: number;
declare const currentTime: number;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
  constructor(options?: unknown);
}
declare function registerProcessor(name: string, ctor: unknown): void;

/** Frames rendered between boundary checks; a tick is ~900 frames, so 32 keeps quantized actions inside one tick. */
const SUB_CHUNK = 32;
/** Memory copied per quantum when a deck takes over an image: about 0.1 ms of work on a desktop, under 1 ms on a phone. */
const ADOPT_BYTES_PER_QUANTUM = 2 * 1024 * 1024;
const STATE_INTERVAL_S = 0.06;
/**
 * Loudness, checked against whole-song measurements of the bundled collection: two 10 s windows rendered ahead on an
 * idle deck (35% and 65% into the song), or live playback reported at 30 s and refined at 60 s (intros are quieter:
 * the first 10 s were off by 2 dB on average).
 */
const MEASURE_AHEAD_S = 20;
const MEASURE_LIVE_S = [30, 60];
/** Frames rendered ahead per audio quantum on an idle deck: twice real time, a fraction of one deck's cost. */
const MEASURE_SLICE = 256;
/** Where the two ahead windows start, as fractions of the song: past the intro, into its usual level. */
const MEASURE_FROM = [0.35, 0.65];

// Indexes into XmpEngine.head()
const H_POS = 0, H_ROW = 2, H_NUMROWS = 3, H_SPEED = 4, H_BPM = 5, H_TIME = 6, H_LOOP = 8, H_FRAME = 12;

interface PendingJump { order: number; row?: number; quantize: Quantize }
interface PendingStart { syncTo?: DeckId; quantize: Quantize; matchTempo?: boolean; grid?: { periodMs: number; phaseMs: number } }

let soundBank: BasicSoundBank | null = null;

/** High resolution clock where the worklet scope has one; Chrome's only offers Date.now(). */
const perfClock = (globalThis as { performance?: { now(): number } }).performance;
const now: () => number = perfClock ? () => perfClock.now() : Date.now;

/**
 * Times process() calls for the diagnostics overlay (?debug). With only a millisecond clock each call reads 0 or 1 ms,
 * but the sum over a second still averages out to the real cost, so the mean stays usable.
 */
class PerfMeter {
  private quanta = 0;
  private total = 0;
  private max = 0;
  private over = 0;
  private windowStart = -1;

  add(ms: number, budgetMs: number, at: number) {
    if (this.windowStart < 0) this.windowStart = at;
    this.quanta++;
    this.total += ms;
    if (ms > this.max) this.max = ms;
    if (ms > budgetMs) this.over++;
    if (at - this.windowStart < 1) return null;
    const report = {
      quanta: this.quanta, meanMs: this.total / this.quanta, maxMs: this.max, over: this.over,
      windowStart: this.windowStart,
    };
    this.quanta = this.total = this.max = this.over = 0;
    this.windowStart = at + budgetMs / 1000;
    return report;
  }
}

class Deck {
  /** Engine playing the loaded file. */
  engine: DeckEngine | null = null;
  xmp: XmpEngine | null = null;
  /** The deck's MIDI synthesizer, reused from song to song. */
  readonly synth = new SynthSlot();
  playing = false;
  loaded = false;
  tempoFactor = 1;
  loopPattern = false;
  loopOrder = -1;
  /** Console decks: the audio loop, and recent output for a beat estimate. */
  timeLoop: TimeLoop | null = null;
  beats: BeatTracker | null = null;
  pendingJump: PendingJump | null = null;
  pendingStart: PendingStart | null = null;
  lastPos = -1;
  lastRow = -1;
  lastLoopCount = 0;
  lastStateAt = -1;
  /** Time-timeline decks: song position at the previous sub-chunk, for starts on a measured beat grid. */
  lastGridMs = -1;
  /** A load whose memory image is still being copied in; reported loaded when the copy is done. */
  pendingLoad: { id: number; meta: ModuleMeta; measure: boolean; name?: string } | null = null;
  /** A seek image is being copied in. */
  seeking = false;
  /** Loudness of the loaded track: rendered ahead while the deck is idle, or metered while it plays. */
  meter: LoudnessMeter | null = null;
  /** Frames still to render ahead; 0 when measuring live or not at all. */
  aheadFrames = 0;
  /** Order where the second ahead window starts. */
  aheadSecond = 0;
  /** Live reports already sent (see MEASURE_LIVE_S). */
  liveReports = 0;
  loadId = 0;
  /** True during the last tick of the current row, beat or pattern (computed once per sub-chunk). */
  edge: Record<Exclude<Quantize, 'now'>, boolean> = { row: false, beat: false, pattern: false };

  /**
   * The console decoder this deck used last, kept for the next track of the same decoder: an instance holds tens of
   * megabytes for the console emulators, and a new one per track left the old ones waiting for garbage collection.
   */
  private console: { key: ConsoleEngineId | WebAssembly.Module; engine: ConsoleEngine } | null = null;
  /** Plays heavy decoders from the ring its Web Worker renders ahead (set by the `stream` command). */
  stream: StreamEngine | null = null;

  resetEngine(): void {
    const previous = this.engine;
    this.engine = this.xmp;
    if (previous !== this.xmp) previous?.dispose?.();
  }

  unload(): void {
    this.playing = this.loaded = this.seeking = this.loopPattern = false;
    this.pendingLoad = this.pendingStart = this.pendingJump = null;
    this.aheadFrames = 0;
    this.meter = null;
    this.timeLoop = null;
    this.beats = null;
    this.resetEngine();
    this.dropConsole();
  }

  consoleEngine({ module, format, decoder }: NonNullable<Extract<MixerCommand, { type: 'load' }>['console']>,
    name?: string, companions?: Record<string, ArrayBuffer>, subsong?: number): ConsoleEngine {
    const key = decoder ?? module;
    if (this.console?.key === key) {
      this.console.engine.retarget(format, name, companions, subsong);
      return this.console.engine;
    }
    const engine = new ConsoleEngine(module, format, name, companions, subsong);
    this.console = { key, engine };
    return engine;
  }

  /** After a failed load or a decoder error its memory may be inconsistent: the next track gets a fresh instance. */
  dropConsole(): void {
    this.console = null;
  }
}

function updateTickEdges(h: Int32Array, edge: Deck['edge']): void {
  const lastTick = h[H_FRAME] >= h[H_SPEED] - 1;
  const row = h[H_ROW];
  const pattern = lastTick && row >= h[H_NUMROWS] - 1;
  edge.row = lastTick;
  edge.beat = pattern || (lastTick && (row + 1) % 4 === 0);
  edge.pattern = pattern;
}

class DjMixerProcessor extends AudioWorkletProcessor {
  private decks: [Deck, Deck] = [new Deck(), new Deck()];
  private ready = false;
  private queue: MixerCommand[] = [];
  /** Set while diagnostics are on (?debug). */
  private perf: PerfMeter | null = null;

  constructor(options: { processorOptions: { module: WebAssembly.Module } }) {
    super();
    const module = options.processorOptions.module;
    this.port.onmessage = (e: MessageEvent<MixerCommand>) => {
      if (this.ready) this.handle(e.data);
      else this.queue.push(e.data);
    };
    Promise.all([XmpEngine.create(module), XmpEngine.create(module)])
      .then(([a, b]) => {
        this.decks[0].xmp = this.decks[0].engine = a;
        this.decks[1].xmp = this.decks[1].engine = b;
        this.ready = true;
        this.emit({ type: 'ready' });
        for (const c of this.queue.splice(0)) this.handle(c);
      })
      .catch((err) =>
        this.emit({
          type: 'error',
          deck: 0,
          error: toErrorInfo(new AppError('ENGINE_INIT_FAILED', 'The audio engines could not start', { cause: err }), 'worklet.init'),
        }),
      );
  }

  private emit(ev: MixerEvent) {
    this.port.postMessage(ev);
  }

  private handle(cmd: MixerCommand) {
    const d = this.decks[cmd.deck];
    if (cmd.type === 'soundfont') {
      try {
        soundBank = MidiEngine.parseBank(cmd.data);
        // Build each deck's synthesizer now, while nothing plays.
        for (const deck of this.decks) deck.synth.prepare(soundBank, sampleRate);
      } catch (err) {
        this.emit({ type: 'error', deck: cmd.deck, error: toErrorInfo(err, 'worklet.soundfont', { sizeBytes: cmd.data.byteLength }) });
      }
      return;
    }
    if (cmd.type === 'perf') {
      this.perf = cmd.on ? new PerfMeter() : null;
      return;
    }
    if (cmd.type === 'stream' || cmd.type === 'releaseStream') {
      // The old ring belongs to a worker that was replaced or retired.
      if (d.engine === d.stream) d.resetEngine();
      d.stream?.close();
      d.stream = cmd.type === 'stream' ? new StreamEngine(cmd.ring, cmd.port, sampleRate) : null;
      return;
    }
    // Any command for a deck that is still measuring ahead gets it back at the start first.
    if (cmd.type !== 'load' && d.aheadFrames > 0) this.finishAhead(cmd.deck);
    let engine = d.engine!;
    switch (cmd.type) {
      case 'load': {
        const bytes = new Uint8Array(cmd.data);
        let adoptingImage = false;
        try {
          d.playing = false;
          d.loaded = false;
          d.pendingLoad = null;
          d.seeking = false;
          d.resetEngine();
          if (cmd.stream && cmd.console && d.stream) {
            engine = d.stream;
            d.stream.prepare(cmd.stream.meta);
          } else if (cmd.console) {
            engine = d.consoleEngine(cmd.console, cmd.name, cmd.companions, cmd.subsong);
          } else if (cmd.opened ? 'midi' in cmd.opened.image.state : isMidi(bytes)) {
            if (!soundBank) throw new AppError('SOUNDFONT_MISSING', 'MIDI needs a SoundFont, but none is loaded');
            const bank = soundBank;
            engine = new MidiEngine(() => bank, d.synth);
          } else {
            engine = d.xmp!;
          }
          // Another kind of track: let the console decoder's memory go.
          if (!cmd.console || engine === d.stream) d.dropConsole();
          d.engine = engine;
          if (cmd.stream && engine === d.stream) {
            // Opened by the deck's worker: reported loaded once the ring has audio (process).
            d.stream.begin(cmd.id);
            d.pendingLoad = { id: cmd.id, meta: cmd.stream.meta, measure: !!cmd.measure, name: cmd.name };
            break;
          }
          if (cmd.opened && engine.adopt) {
            // Opened in a Web Worker: copy its memory in over the next quanta (process), then report it loaded.
            adoptingImage = true;
            engine.adopt(cmd.opened.image, false, sampleRate);
            d.pendingLoad = { id: cmd.id, meta: cmd.opened.meta, measure: !!cmd.measure, name: cmd.name };
            break;
          }
          const meta = engine.load(bytes, sampleRate);
          if (engine.analyze) {
            try {
              meta.analysis = engine.analyze();
            } catch (err) {
              // Not fatal: the Auto DJ falls back to fixed exit points.
              this.emit({ type: 'error', deck: cmd.deck, error: toErrorInfo(err, 'worklet.analyze', { fileName: cmd.name ?? '(unknown)' }) });
            }
          }
          this.finishLoad(cmd.deck, cmd.id, meta, !!cmd.measure);
        } catch (err) {
          this.failLoad(cmd.deck, cmd.id, err, {
            fileName: cmd.name ?? '(unknown)',
            detected: cmd.console?.format ?? (engine instanceof MidiEngine ? 'MIDI' : 'tracker module (libxmp)'),
            ...(adoptingImage ? { stage: 'image-adoption' } : {}),
            ...describeBytes(bytes),
          });
        }
        break;
      }
      case 'adopt': {
        // A seek made in a Web Worker; stale when the deck has another track by now.
        if (!d.loaded || d.loadId !== cmd.id || !engine.adopt) break;
        // A cue that comes too late would move a deck already in the mix.
        if (cmd.whileIdle && (d.playing || d.pendingStart)) break;
        try {
          engine.adopt(cmd.image, true);
          d.seeking = true;
        } catch (error) {
          this.failSeek(cmd.deck, error);
        }
        break;
      }
      case 'play':
        if (!d.loaded) break;
        if (engine.kind === 'console' && engine.ended) {
          engine.setPosition(0);
        }
        if (cmd.syncTo !== undefined && cmd.quantize && cmd.quantize !== 'now' && this.decks[cmd.syncTo].playing &&
          (this.decks[cmd.syncTo].engine?.capabilities.grid || (cmd.grid && cmd.grid.periodMs > 0))) {
          d.pendingStart = { syncTo: cmd.syncTo, quantize: cmd.quantize, matchTempo: cmd.matchTempo, grid: cmd.grid };
        } else if (engine.adopting) {
          d.pendingStart = { quantize: 'now' };
        } else {
          d.playing = true;
          d.pendingStart = null;
          this.emit({ type: 'started', deck: cmd.deck, contextTime: currentTime });
        }
        break;
      case 'pause':
        d.playing = false;
        d.pendingStart = null;
        break;
      case 'muteMask':
        if (d.loaded) cmd.muted.forEach((m, ch) => engine.setMute(ch, m));
        break;
      case 'jump':
        if (!d.loaded) break;
        if (cmd.quantize === 'now' || !d.playing || !engine.capabilities.grid) {
          engine.setPosition(cmd.order, cmd.row);
          if (d.loopPattern) d.loopOrder = cmd.order;
          d.pendingJump = null;
          d.beats?.reset();
          d.lastGridMs = -1;
          // A console loop starts over from the new position, with the same length.
          if (d.timeLoop && !d.timeLoop.done) d.timeLoop = new TimeLoop(d.timeLoop.length);
        } else {
          d.pendingJump = { order: cmd.order, row: cmd.row, quantize: cmd.quantize };
        }
        break;
      case 'loopPattern':
        if (!engine.capabilities.grid) {
          if (!d.loaded) break;
          d.loopPattern = cmd.enabled;
          d.loopOrder = -1;
          if (cmd.enabled && !d.timeLoop) {
            const seconds = cmd.seconds && cmd.seconds > 0 ? Math.min(LOOP_MAX_SECONDS, cmd.seconds)
              : loopSeconds(d.beats?.beatSeconds() ?? 0);
            d.timeLoop = new TimeLoop(seconds * sampleRate);
          } else if (!cmd.enabled && d.timeLoop) {
            d.timeLoop.release();
            if (d.timeLoop.done) d.timeLoop = null;
          }
          break;
        }
        d.loopPattern = cmd.enabled;
        d.loopOrder = cmd.enabled && d.loaded ? (cmd.order ?? engine.head()[H_POS]) : -1;
        break;
      case 'tempo':
        d.tempoFactor = cmd.factor;
        if (d.loaded) engine.setTempoRelative(cmd.factor);
        break;
      case 'unload':
        d.unload();
        break;
    }
    this.sendState(cmd.deck, true);
  }

  /** The deck has its track: reset its playback state, report it and start measuring its loudness ahead. */
  private finishLoad(id: DeckId, loadId: number, meta: ModuleMeta, measure: boolean) {
    const d = this.decks[id];
    const engine = d.engine!;
    d.loaded = true;
    d.tempoFactor = 1;
    d.loopPattern = false;
    d.loopOrder = -1;
    d.timeLoop = null;
    d.beats = !engine.capabilities.grid ? new BeatTracker(sampleRate) : null;
    d.pendingJump = null;
    d.pendingStart = null;
    d.lastPos = -1;
    d.lastRow = -1;
    d.lastLoopCount = 0;
    d.lastGridMs = -1;
    d.loadId = loadId;
    d.meter = measure ? new LoudnessMeter(sampleRate) : null;
    d.aheadFrames = 0;
    d.liveReports = 0;
    this.emit({ type: 'loaded', deck: id, id: loadId, meta });
    if (d.meter && engine.restart) {
      // Render ahead from inside the song while the deck waits; restart() rewinds it before it is used.
      const steps = meta.analysis?.steps;
      const [first, second] = MEASURE_FROM.map((f) => (steps?.length ? steps[Math.floor(steps.length * f)].order : Math.floor(meta.length * f)));
      engine.setPosition(first);
      d.aheadSecond = second;
      d.aheadFrames = Math.round(MEASURE_AHEAD_S * sampleRate);
    }
  }

  private failLoad(id: DeckId, loadId: number, err: unknown, details: Record<string, unknown>) {
    this.decks[id].unload();
    this.emit({ type: 'error', deck: id, id: loadId, error: toErrorInfo(err, 'worklet.load', { deck: id === 0 ? 'A' : 'B', ...details }) });
  }

  /**
   * Copies a piece of a memory image into each deck that is taking one over (a track opened or seeked in a Web
   * Worker). A load is reported once its image is in place; a seeking deck is silent for the few quanta it takes.
   */
  private stepAdoptions() {
    for (const id of [0, 1] as DeckId[]) {
      const d = this.decks[id];
      const engine = d.engine;
      if (!engine?.adopting || !engine.stepAdoption) continue;
      try {
        if (!engine.stepAdoption(ADOPT_BYTES_PER_QUANTUM)) continue;
        if (d.pendingLoad) {
          const { id: loadId, meta, measure } = d.pendingLoad;
          d.pendingLoad = null;
          this.finishLoad(id, loadId, meta, measure);
        } else if (d.seeking) {
          d.seeking = false;
          d.beats?.reset();
          d.lastGridMs = -1;
          if (d.timeLoop && !d.timeLoop.done) d.timeLoop = new TimeLoop(d.timeLoop.length);
        }
        if (d.pendingStart?.quantize === 'now') {
          d.pendingStart = null;
          d.playing = true;
          this.emit({ type: 'started', deck: id, contextTime: currentTime });
        }
        this.sendState(id, true);
      } catch (err) {
        if (d.pendingLoad) this.failLoad(id, d.pendingLoad.id, err, {
          fileName: d.pendingLoad.name ?? '(unknown)', stage: 'image-adoption',
        });
        else this.failSeek(id, err);
      }
    }
  }

  private failSeek(deck: DeckId, cause: unknown): void {
    this.failPlayback(deck, cause, 'worklet.adopt', 'The deck could not adopt the seek position');
  }

  private failPlayback(deck: DeckId, cause: unknown, where = 'worklet.process',
    message = 'Playback stopped because of an engine error'): void {
    const d = this.decks[deck];
    const engine = d.engine?.kind ?? 'none';
    d.unload();
    const error = new AppError('AUDIO_PROCESSOR_CRASHED', message, { cause });
    this.emit({ type: 'error', deck, error: toErrorInfo(error, where, {
      deck: deck === 0 ? 'A' : 'B', loadId: d.loadId, engine, order: d.lastPos, row: d.lastRow,
    }) });
    this.sendState(deck, true);
  }

  /** Ends a measurement ahead: reports the loudness (when enough was heard) and rewinds the deck to a fresh start. */
  private finishAhead(id: DeckId, measurementFailure?: { cause: unknown }) {
    const d = this.decks[id];
    d.aheadFrames = 0;
    // Reported: done. Too little heard (the deck was started early): measure the rest live instead.
    d.meter = this.reportLoudness(id, 3) ? null : new LoudnessMeter(sampleRate);
    const engine = d.engine;
    try {
      engine?.restart?.();
      if (engine?.restart && d.tempoFactor !== 1) engine.setTempoRelative(d.tempoFactor);
    } catch (error) {
      this.failPlayback(id, error);
      return;
    }
    if (measurementFailure) {
      const error = new AppError('UNEXPECTED', 'Track volume will be measured during playback', measurementFailure);
      this.emit({ type: 'error', deck: id, error: toErrorInfo(error, 'worklet.measureLoudness') });
    }
    d.lastPos = -1;
    d.lastRow = -1;
    d.lastLoopCount = 0;
  }

  private reportLoudness(id: DeckId, minLoudSeconds: number): boolean {
    const d = this.decks[id];
    const db = d.meter?.db;
    if (!d.meter || db === null || db === undefined || d.meter.loudSeconds < minLoudSeconds) return false;
    this.emit({ type: 'loudness', deck: id, id: d.loadId, db });
    return true;
  }

  /** Renders one slice of an idle deck that is measuring ahead (output stays silent). */
  private measureAhead(id: DeckId) {
    const d = this.decks[id];
    if (!d.loaded || d.playing || d.aheadFrames <= 0 || !d.meter) return;
    try {
      // Same slice size as live playback: the MIDI synth renders at most 128 frames per call.
      const half = Math.round((MEASURE_AHEAD_S * sampleRate) / 2);
      for (let done = 0; done < MEASURE_SLICE && d.aheadFrames > 0; done += SUB_CHUNK) {
        if (d.aheadFrames === half) d.engine!.setPosition(d.aheadSecond);
        // Slices stop exactly at the half, where the second window starts.
        const n = Math.min(SUB_CHUNK, d.aheadFrames > half ? d.aheadFrames - half : d.aheadFrames);
        const { left, right } = d.engine!.render(n);
        d.meter.add(left, right, n);
        d.aheadFrames -= n;
      }
    } catch (cause) {
      // The measurement is optional: report why it stopped, then measure live if the deck is played.
      this.finishAhead(id, { cause });
      return;
    }
    if (d.aheadFrames <= 0) this.finishAhead(id);
  }

  private sendState(id: DeckId, force = false) {
    const d = this.decks[id];
    if (!force && currentTime - d.lastStateAt < STATE_INTERVAL_S) return;
    d.lastStateAt = currentTime;
    const state: DeckState = {
      playing: d.playing,
      loaded: d.loaded,
      info: d.loaded ? d.engine!.info() : null,
      tempoFactor: d.tempoFactor,
      loopPattern: d.loopPattern,
      loopOrder: d.loopOrder,
    };
    this.emit({ type: 'state', deck: id, state });
  }

  /** Applies quantized actions that are due on the edges computed for this sub-chunk. */
  private applyEdges(id: DeckId) {
    const d = this.decks[id];
    const engine = d.engine!;
    if (!engine.jumpBeforeBoundary) return;
    if (d.pendingJump && d.pendingJump.quantize !== 'now' && d.edge[d.pendingJump.quantize]) {
      engine.setPosition(d.pendingJump.order, d.pendingJump.row);
      if (d.loopPattern) d.loopOrder = d.pendingJump.order;
      d.pendingJump = null;
    } else if (d.loopPattern && d.loopOrder >= 0 && d.edge.pattern) {
      engine.setPosition(d.loopOrder);
    }
  }

  /** Emits boundary events and starts a deck that waits for this one, right after the boundary was crossed. */
  private trackBoundaries(id: DeckId, time: number) {
    const d = this.decks[id];
    const h = d.engine!.head();
    const pos = h[H_POS], row = h[H_ROW];
    const newRow = h[H_FRAME] === 0 && (row !== d.lastRow || pos !== d.lastPos);
    const pattern = newRow && (row === 0 || (d.lastPos >= 0 && pos !== d.lastPos));
    const crossed = { row: newRow, beat: pattern || (newRow && row % 4 === 0), pattern };
    if (crossed.pattern) this.emit({ type: 'pattern', deck: id, pos, contextTime: time });
    if (h[H_LOOP] > d.lastLoopCount) {
      d.lastLoopCount = h[H_LOOP];
      this.emit({ type: 'ended', deck: id, contextTime: time });
    }
    const engine = d.engine!;
    if (newRow) {
      // MIDI jumps here. For trackers this also catches early pattern breaks, which the last-tick check can't see.
      if (d.pendingJump && d.pendingJump.quantize !== 'now' && crossed[d.pendingJump.quantize]) {
        engine.setPosition(d.pendingJump.order, d.pendingJump.row);
        if (d.loopPattern) d.loopOrder = d.pendingJump.order;
        d.pendingJump = null;
      } else if (d.loopPattern && d.loopOrder >= 0 && crossed.pattern && pos !== d.loopOrder) {
        engine.setPosition(d.loopOrder);
      }
    }
    if (newRow) {
      d.lastPos = pos;
      d.lastRow = row;
    }
    // Tracker notes are read only on row starts; MIDI notes can fall between rows, so they are flushed every slice.
    const notes = newRow || engine.capabilities.notesBetweenRows ? engine.rowNotes() : [];
    if (newRow || notes.length) this.emitRow(id, time, newRow, notes);
    // The waiting deck begins its row 0 within one sub-chunk (< 1 ms) of our new row.
    const otherId: DeckId = id === 0 ? 1 : 0;
    const other = this.decks[otherId];
    const ps = other.pendingStart;
    // A deck still loading (a streamed deck refilling after a tempo change) waits for the next boundary.
    if (ps && ps.syncTo === id && ps.quantize !== 'now' && crossed[ps.quantize] && !other.engine?.adopting) {
      other.pendingStart = null;
      if (ps.matchTempo) {
        const target = other.engine!.head();
        const outgoingRate = rowsPerSecond(h[H_BPM], h[H_SPEED]) / d.tempoFactor;
        const incomingRate = rowsPerSecond(target[H_BPM], target[H_SPEED]);
        const factor = incomingRate / outgoingRate;
        if (factor >= 0.1 && factor <= 2) {
          other.tempoFactor = factor;
          other.engine!.setTempoRelative(factor);
        }
      }
      other.playing = true;
      this.emit({ type: 'started', deck: otherId, contextTime: time, tempoFactor: other.tempoFactor });
    }
  }

  /**
   * Starts the deck waiting for this time-timeline deck when its song position crosses the next beat of the grid it
   * was given (src/dj/audio-analysis.ts measured it), within one sub-chunk.
   */
  private startOnGrid(id: DeckId, time: number) {
    const d = this.decks[id];
    const now = d.engine!.head()[H_TIME];
    const before = d.lastGridMs;
    d.lastGridMs = now;
    const otherId: DeckId = id === 0 ? 1 : 0;
    const other = this.decks[otherId];
    const ps = other.pendingStart;
    // A jump moves the position by more than a sub-chunk: no beat is crossed then.
    if (!ps?.grid || ps.syncTo !== id || before < 0 || now <= before || now - before > 1000 || other.engine?.adopting) return;
    const { periodMs, phaseMs } = ps.grid;
    const next = phaseMs + Math.ceil((before - phaseMs) / periodMs) * periodMs;
    if (next <= before || next > now) return;
    other.pendingStart = null;
    other.playing = true;
    this.emit({ type: 'started', deck: otherId, contextTime: time, tempoFactor: other.tempoFactor });
  }

  private emitRow(id: DeckId, time: number, newRow: boolean, notes: number[]) {
    const d = this.decks[id];
    const h = d.engine!.head();
    this.emit({
      type: 'row', deck: id, pos: h[H_POS], row: h[H_ROW], numRows: h[H_NUMROWS], length: h[10],
      bpm: h[5], speed: h[H_SPEED], tempoFactor: d.tempoFactor, channels: h[9], newRow, notes, contextTime: time,
    });
  }

  process(_inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    if (!this.ready) return true;
    const perf = this.perf;
    if (!perf) return this.renderQuantum(outputs);
    const start = now();
    this.renderQuantum(outputs);
    const frames = outputs[0][0].length;
    const budgetMs = (frames / sampleRate) * 1000;
    const report = perf.add(now() - start, budgetMs, currentTime);
    if (report) {
      let starved = -1;
      for (const d of this.decks) {
        if (d.stream) starved = Math.max(0, starved) + d.stream.takeStarved();
      }
      this.emit({ type: 'perf', ...report, budgetMs, precise: !!perfClock, ...(starved >= 0 ? { starvedMs: starved / sampleRate * 1000 } : {}) });
    }
    return true;
  }

  private renderQuantum(outputs: Float32Array[][]): boolean {
    this.stepAdoptions();
    const frames = outputs[0][0].length;
    for (let offset = 0; offset < frames; offset += SUB_CHUNK) {
      const n = Math.min(SUB_CHUNK, frames - offset);
      const time = currentTime + offset / sampleRate;
      // Edges first for both decks, so sync decisions use the same instant.
      for (const id of [0, 1] as DeckId[]) {
        const d = this.decks[id];
        if (d.loaded && d.playing && d.engine?.capabilities.grid) {
          updateTickEdges(d.engine.head(), d.edge);
        } else {
          d.edge.row = d.edge.beat = d.edge.pattern = false;
        }
      }
      for (const id of [0, 1] as DeckId[]) {
        const d = this.decks[id];
        const out = outputs[id];
        if (!out || out.length < 2) continue;
        if (!d.loaded || !d.playing || d.engine?.adopting) {
          out[0].fill(0, offset, offset + n);
          out[1].fill(0, offset, offset + n);
          continue;
        }
        try {
          this.applyEdges(id);
          const loop = d.timeLoop;
          let left: Float32Array, right: Float32Array;
          if (loop) {
            const engineOut = loop.needsEngine ? d.engine!.render(n) : null;
            left = out[0].subarray(offset, offset + n);
            right = out[1].subarray(offset, offset + n);
            loop.process(engineOut?.left ?? left, engineOut?.right ?? right, left, right, n);
            if (loop.done) d.timeLoop = null;
          } else {
            ({ left, right } = d.engine!.render(n));
            out[0].set(left, offset);
            out[1].set(right, offset);
          }
          if (!d.engine!.capabilities.grid) this.startOnGrid(id, time + n / sampleRate);
          d.beats?.add(left, right, n);
          if (d.meter) {
            // Live measurement (a track that started without one): report once, after enough playback.
            d.meter.add(left, right, n);
            if (d.meter.frames >= MEASURE_LIVE_S[d.liveReports] * sampleRate) {
              this.reportLoudness(id, 3);
              if (++d.liveReports >= MEASURE_LIVE_S.length) d.meter = null;
            }
          }
          const endTime = time + n / sampleRate;
          if (d.engine!.kind === 'console') {
            if (d.engine!.ended) {
              d.playing = false;
              this.emit({ type: 'ended', deck: id, contextTime: endTime });
              this.sendState(id, true);
            }
          } else {
            this.trackBoundaries(id, endTime);
          }
        } catch (err) {
          // Stop only the failing deck; the other keeps playing and the error reaches the console with context.
          out[0].fill(0, offset, offset + n);
          out[1].fill(0, offset, offset + n);
          this.failPlayback(id, err);
        }
      }
    }
    this.measureAhead(0);
    this.measureAhead(1);
    this.sendState(0);
    this.sendState(1);
    return true;
  }
}

registerProcessor('dj-mixer', DjMixerProcessor);
