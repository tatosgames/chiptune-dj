/// <reference lib="webworker" />
/**
 * AudioWorklet that hosts both decks. Keeping them in one processor makes sync sample-accurate:
 * a deck can start, jump or loop exactly on the other deck's row, beat or pattern boundary.
 * Output 0 = deck A, output 1 = deck B (stereo each); gain and crossfade live in the Web Audio graph.
 */
import { XmpEngine } from './xmp-engine';
import { MidiEngine } from './midi-engine';
import { ConsoleEngine } from './console-engine';
import { isMidi, type DeckEngine } from './deck-engine';
import { AppError, describeBytes, toErrorInfo } from '../errors';
import { rowsPerSecond } from '../dj/tempo';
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
const STATE_INTERVAL_S = 0.06;

// Indexes into XmpEngine.head()
const H_POS = 0, H_ROW = 2, H_NUMROWS = 3, H_SPEED = 4, H_BPM = 5, H_LOOP = 8, H_FRAME = 12;

interface PendingJump { order: number; row?: number; quantize: Quantize }
interface PendingStart { syncTo: DeckId; quantize: Quantize; matchTempo?: boolean }

let soundBank: BasicSoundBank | null = null;

class Deck {
  /** Engine playing the loaded file. */
  engine: DeckEngine | null = null;
  xmp: XmpEngine | null = null;
  playing = false;
  loaded = false;
  tempoFactor = 1;
  loopPattern = false;
  loopOrder = -1;
  pendingJump: PendingJump | null = null;
  pendingStart: PendingStart | null = null;
  lastPos = -1;
  lastRow = -1;
  lastLoopCount = 0;
  lastStateAt = -1;
  /** True during the last tick of the current row, beat or pattern (computed once per sub-chunk). */
  edge: Record<Exclude<Quantize, 'now'>, boolean> = { row: false, beat: false, pattern: false };

  resetEngine(): void {
    const previous = this.engine;
    this.engine = this.xmp;
    if (previous !== this.xmp) previous?.dispose?.();
  }
}

function lastTickEdges(h: Int32Array) {
  const lastTick = h[H_FRAME] >= h[H_SPEED] - 1;
  const row = h[H_ROW];
  const pattern = lastTick && row >= h[H_NUMROWS] - 1;
  return {
    row: lastTick,
    beat: pattern || (lastTick && (row + 1) % 4 === 0),
    pattern,
  };
}

class DjMixerProcessor extends AudioWorkletProcessor {
  private decks: [Deck, Deck] = [new Deck(), new Deck()];
  private ready = false;
  private queue: MixerCommand[] = [];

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
      } catch (err) {
        this.emit({ type: 'error', deck: cmd.deck, error: toErrorInfo(err, 'worklet.soundfont', { sizeBytes: cmd.data.byteLength }) });
      }
      return;
    }
    let engine = d.engine!;
    switch (cmd.type) {
      case 'load': {
        const bytes = new Uint8Array(cmd.data);
        try {
          d.playing = false;
          d.resetEngine();
          if (cmd.console) {
            engine = new ConsoleEngine(cmd.console.module, cmd.console.format, cmd.name, cmd.companions);
          } else if (isMidi(bytes)) {
            if (!soundBank) throw new AppError('SOUNDFONT_MISSING', 'MIDI needs a SoundFont, but none is loaded');
            const bank = soundBank;
            engine = new MidiEngine(() => bank);
          } else {
            engine = d.xmp!;
          }
          d.engine = engine;
          const meta = engine.load(bytes, sampleRate);
          if (engine.analyze) {
            try {
              meta.analysis = engine.analyze();
            } catch (err) {
              // Not fatal: the Auto DJ falls back to fixed exit points.
              this.emit({ type: 'error', deck: cmd.deck, error: toErrorInfo(err, 'worklet.analyze', { fileName: cmd.name ?? '(unknown)' }) });
            }
          }
          d.loaded = true;
          d.tempoFactor = 1;
          d.loopPattern = false;
          d.loopOrder = -1;
          d.pendingJump = null;
          d.pendingStart = null;
          d.lastPos = -1;
          d.lastRow = -1;
          d.lastLoopCount = 0;
          this.emit({ type: 'loaded', deck: cmd.deck, id: cmd.id, meta });
        } catch (err) {
          d.loaded = false;
          d.resetEngine();
          const error = toErrorInfo(err, 'worklet.load', {
            fileName: cmd.name ?? '(unknown)',
            deck: cmd.deck === 0 ? 'A' : 'B',
            detected: cmd.console?.format ?? (isMidi(bytes) ? 'MIDI' : 'tracker module (libxmp)'),
            ...describeBytes(bytes),
          });
          this.emit({ type: 'error', deck: cmd.deck, id: cmd.id, error });
        }
        break;
      }
      case 'play':
        if (!d.loaded) break;
        if (engine instanceof ConsoleEngine && engine.ended) {
          engine.setPosition(0);
        }
        if (cmd.syncTo !== undefined && cmd.quantize && cmd.quantize !== 'now' &&
          this.decks[cmd.syncTo].playing && this.decks[cmd.syncTo].engine?.kind !== 'console') {
          d.pendingStart = { syncTo: cmd.syncTo, quantize: cmd.quantize, matchTempo: cmd.matchTempo };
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
        if (cmd.quantize === 'now' || !d.playing || engine.kind === 'console') {
          engine.setPosition(cmd.order, cmd.row);
          if (d.loopPattern) d.loopOrder = cmd.order;
          d.pendingJump = null;
        } else {
          d.pendingJump = { order: cmd.order, row: cmd.row, quantize: cmd.quantize };
        }
        break;
      case 'loopPattern':
        if (engine.kind === 'console') break;
        d.loopPattern = cmd.enabled;
        d.loopOrder = cmd.enabled && d.loaded ? (cmd.order ?? engine.head()[H_POS]) : -1;
        break;
      case 'tempo':
        d.tempoFactor = cmd.factor;
        if (d.loaded) engine.setTempoRelative(cmd.factor);
        break;
      case 'unload':
        d.playing = false;
        d.loaded = false;
        d.resetEngine();
        break;
    }
    this.sendState(cmd.deck, true);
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
      // MIDI jumps here. For trackers this also catches early pattern breaks, which aren't visible in lastTickEdges.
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
    const notes = newRow || engine.kind === 'midi' ? engine.rowNotes() : [];
    if (newRow || notes.length) this.emitRow(id, time, newRow, notes);
    // The waiting deck begins its row 0 within one sub-chunk (< 1 ms) of our new row.
    const otherId: DeckId = id === 0 ? 1 : 0;
    const other = this.decks[otherId];
    const ps = other.pendingStart;
    if (ps && ps.syncTo === id && ps.quantize !== 'now' && crossed[ps.quantize]) {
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
    const frames = outputs[0][0].length;
    for (let offset = 0; offset < frames; offset += SUB_CHUNK) {
      const n = Math.min(SUB_CHUNK, frames - offset);
      const time = currentTime + offset / sampleRate;
      // Edges first for both decks, so sync decisions use the same instant.
      for (const id of [0, 1] as DeckId[]) {
        const d = this.decks[id];
        if (d.loaded && d.playing && d.engine?.kind !== 'console') {
          const e = lastTickEdges(d.engine!.head());
          d.edge.row = e.row; d.edge.beat = e.beat; d.edge.pattern = e.pattern;
        } else {
          d.edge.row = d.edge.beat = d.edge.pattern = false;
        }
      }
      for (const id of [0, 1] as DeckId[]) {
        const d = this.decks[id];
        const out = outputs[id];
        if (!out || out.length < 2) continue;
        if (!d.loaded || !d.playing) {
          out[0].fill(0, offset, offset + n);
          out[1].fill(0, offset, offset + n);
          continue;
        }
        try {
          this.applyEdges(id);
          const { left, right } = d.engine!.render(n);
          out[0].set(left, offset);
          out[1].set(right, offset);
          const endTime = time + n / sampleRate;
          if (d.engine instanceof ConsoleEngine) {
            if (d.engine.ended) {
              d.playing = false;
              this.emit({ type: 'ended', deck: id, contextTime: endTime });
              this.sendState(id, true);
            }
          } else {
            this.trackBoundaries(id, endTime);
          }
        } catch (err) {
          // Stop only the failing deck; the other keeps playing and the error reaches the console with context.
          d.playing = false;
          out[0].fill(0, offset, offset + n);
          out[1].fill(0, offset, offset + n);
          const error = toErrorInfo(
            new AppError('AUDIO_PROCESSOR_CRASHED', 'Playback stopped because of an engine error', { cause: err }),
            'worklet.process',
            { deck: id === 0 ? 'A' : 'B', engine: d.engine?.kind ?? 'none', head: Array.from(d.engine?.head() ?? []) },
          );
          this.emit({ type: 'error', deck: id, error });
        }
      }
    }
    this.sendState(0);
    this.sendState(1);
    return true;
  }
}

registerProcessor('dj-mixer', DjMixerProcessor);
