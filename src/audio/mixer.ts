import workletUrl from './dj-worklet.ts?worker&url';
import { detectFormat, formatById, rendersAhead, tooLargeToPlay, type ConsoleEngineId } from '../formats/registry';
import { convertForPlayback } from '../formats/convert';
import type { DeckId, DeckState, MixerCommand, MixerEvent, TrackLoadOptions } from './protocol';
import { consoleDecoder, consoleFormat } from './console-format';
import type { FrameInfo, ModuleMeta } from './xmp-engine';
import { crossfadeGains } from '../dj/tempo';
import { transitionLevels, type TransitionKind, type TransitionLevels } from '../dj/transitions';
import { AppError, networkErrorKind, retryOnce, toErrorInfo } from '../errors';
import type { TrackAnalysis } from '../dj/analysis';
import { readTags, songTitle, type TrackTags } from '../formats/tags';
import { SEGMENT_SECONDS } from './console-engine';
import type { Opened, OpenRequest } from './engine-open';
import type { WorkerRequest, WorkerResponse } from './engine-worker';
import { isMidi } from '../formats/registry';
import { reportError } from '../error-center';
import { createRing, streamingAvailable } from './stream-ring';
import type { StreamCancelOpen, StreamOpen, StreamOpened } from './stream-producer';
import { AudioAnalysisQueue, type AnalysisSlot, type AudioAnalysisInput } from './analysis-queue';

type Listener = (ev: MixerEvent) => void;
type PlaybackFault = Extract<MixerEvent, { type: 'error' }>;
type StreamLoad = { id: number; worker: Worker };
type PendingStreamOpen = StreamLoad & { resolve: (response: StreamOpened | null) => void; failed: (error: unknown) => void };
const consoleModules = new Map<ConsoleEngineId, Promise<WebAssembly.Module>>();
const MAX_VGM_BYTES = 16 * 1024 * 1024;

/** Output rate unless `?rate=` picks another: about 16 kHz of bandwidth, above most consoles' own output filters, and a third less rendering than 48 kHz. */
export const DEFAULT_SAMPLE_RATE = 32000;
const MIN_SAMPLE_RATE = 8000;
const MAX_SAMPLE_RATE = 96000;

/**
 * The output rate chosen by `?rate=`: Hz (`22050`) or kHz (`22.05k`), `device` for the output device's own rate
 * (undefined). A missing or invalid value gives DEFAULT_SAMPLE_RATE.
 */
export function requestedSampleRate(search = typeof location === 'undefined' ? '' : location.search): number | undefined {
  const value = new URLSearchParams(search).get('rate')?.trim().toLowerCase();
  if (!value) return DEFAULT_SAMPLE_RATE;
  if (value === 'device') return undefined;
  const kilo = value.endsWith('k');
  const rate = Math.round(Number(kilo ? value.slice(0, -1) : value) * (kilo ? 1000 : 1));
  return Number.isFinite(rate) && rate >= MIN_SAMPLE_RATE && rate <= MAX_SAMPLE_RATE ? rate : DEFAULT_SAMPLE_RATE;
}

/** Rates tried, in order, when the browser rejects the requested one; the device rate comes last. */
const FALLBACK_SAMPLE_RATES = [DEFAULT_SAMPLE_RATE, 44100, 48000];

/**
 * Opens the AudioContext at the requested rate. If the browser rejects it, tries the other usual rates and then the
 * device's own rate, and reports the rate it settled on.
 */
export function createContext(latencyHint: AudioContextLatencyCategory, sampleRate: number | undefined): AudioContext {
  if (sampleRate === undefined) return new AudioContext({ latencyHint });
  const candidates = [...new Set([sampleRate, ...FALLBACK_SAMPLE_RATES]), undefined];
  const rejected: { sampleRate: number; error: unknown }[] = [];
  for (const rate of candidates) {
    let ctx: AudioContext;
    try {
      ctx = new AudioContext(rate === undefined ? { latencyHint } : { latencyHint, sampleRate: rate });
    } catch (err) {
      if (rate === undefined) throw err;
      rejected.push({ sampleRate: rate, error: err });
      continue;
    }
    if (rejected.length) {
      reportError(new AppError('AUDIO_INIT_FAILED', `Output rate ${sampleRate} Hz not supported, using ${ctx.sampleRate} Hz`, {
        cause: rejected[0].error,
        details: { requested: sampleRate, rejected: rejected.map(r => r.sampleRate), used: ctx.sampleRate },
      }), 'mixer.createContext', {}, 'recovered');
    }
    return ctx;
  }
  throw new Error('unreachable');
}

/** Timings for the optional arcade benchmark, in wall-clock milliseconds. */
export interface ArcadeLoadTiming {
  inputBytes: number;
  expandedBytes?: number;
  gzipMs?: number;
  wasmReadyMs?: number;
  wasmAlreadyRequested?: boolean;
  workerQueueMs?: number;
  workerStarted?: boolean;
  workerRoundTripMs?: number;
  workerOpenMs?: number;
  workerStartupAndTransportMs?: number;
  imageBytes?: number;
  workletReadyMs?: number;
  usedOpenWorker?: boolean;
}

async function expandVgz(data: ArrayBuffer, signal?: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
  signal?.throwIfAborted();
  try {
    const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('gzip'));
    const reader = stream.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    const abort = () => { void reader.cancel().catch(() => {}); };
    signal?.addEventListener('abort', abort, { once: true });
    try {
      for (;;) {
        const { done, value } = await reader.read();
        signal?.throwIfAborted();
        if (done) break;
        size += value.byteLength;
        if (size > MAX_VGM_BYTES) {
          await reader.cancel();
          throw new Error('Uncompressed data exceeds 16 MiB');
        }
        chunks.push(value);
      }
    } finally {
      signal?.removeEventListener('abort', abort);
      reader.releaseLock();
    }
    const result = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      result.set(chunk, offset);
      offset += chunk.byteLength;
    }
    if (consoleFormat(result) !== 'VGM') throw new Error('The gzip member does not contain a VGM file');
    return result;
  } catch (cause) {
    signal?.throwIfAborted();
    throw new AppError('CORRUPT_FILE', 'This VGZ file could not be opened', { cause });
  }
}

function untilAborted<T>(task: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    task.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
  });
}

async function fetchAudioAsset(url: string): Promise<Response> {
  const response = await fetch(url);
  if (!response.ok) {
    throw new AppError('NETWORK_FAILED', 'An audio resource could not be downloaded', {
      details: { url, status: response.status },
    });
  }
  return response;
}

function transientAudioAsset(error: unknown): boolean {
  return networkErrorKind(error) === 'transient' || (error instanceof DOMException && error.name === 'AbortError');
}

async function compileAudioModule(url: string): Promise<WebAssembly.Module> {
  const { value: response, retry } = await retryOnce(() => fetchAudioAsset(url), transientAudioAsset);
  const mime = response.headers.get('Content-Type');
  const streaming = mime?.trim().toLowerCase() === 'application/wasm';
  const module = streaming ? await WebAssembly.compileStreaming(response) : await WebAssembly.compile(await response.arrayBuffer());
  if (retry || !streaming) {
    const alternative = streaming ? 'retry' : retry ? 'retry and buffered compile' : 'buffered compile';
    reportError(new AppError(retry ? 'NETWORK_FAILED' : 'ENGINE_INIT_FAILED', 'The audio engine loaded', { cause: retry?.cause }),
      'mixer.loadWasm', { url, mime, alternative }, 'recovered');
  }
  return module;
}

function getConsoleModule(decoder: ConsoleEngineId): Promise<WebAssembly.Module> {
  const existing = consoleModules.get(decoder);
  if (existing) return existing;
  const url = `${import.meta.env.BASE_URL}console/${decoder}.wasm`;
  const pending = compileAudioModule(url).catch((cause) => {
    consoleModules.delete(decoder);
    throw new AppError('ENGINE_INIT_FAILED', 'The console audio engine could not be loaded', { cause, details: { url, retryExhausted: true } });
  });
  consoleModules.set(decoder, pending);
  return pending;
}

/** A console track as loaded on a deck. */
interface ConsoleSource {
  /** The load it belongs to. */
  id: number;
  module: WebAssembly.Module;
  decoder: ConsoleEngineId;
  format: string;
  data: ArrayBuffer;
  companions?: Record<string, ArrayBuffer>;
  subsong?: number;
}

type WorkerJob = WorkerRequest extends infer R ? (R extends { id: number } ? Omit<R, 'id'> : never) : never;

type WorkerDispatch = { job: WorkerJob; transfer: Transferable[] };

interface EngineRequest {
  id: number;
  start(): void;
  reject(error: unknown): void;
  resolve(response: WorkerResponse): void;
}

function replacedLoad(): AppError {
  return new AppError('ENGINE_INIT_FAILED', 'This load was replaced by a newer request');
}

/** One worker, with at most one active request. Cancelled requests leave the queue immediately. */
class EngineWorker {
  static get available(): boolean { return typeof Worker !== 'undefined'; }
  private worker: Worker | null = null;
  private closed = false;
  private seq = 0;
  private readonly queue = new Set<EngineRequest>();
  private active?: EngineRequest;
  private idleTimer?: ReturnType<typeof setTimeout>;

  run(dispatch: () => WorkerDispatch, timing?: ArcadeLoadTiming, signal?: AbortSignal): Promise<WorkerResponse> {
    if (this.closed) return Promise.reject(new Error('The audio engine worker is closed'));
    if (signal?.aborted) return Promise.reject(signal.reason);
    const queuedAt = timing ? performance.now() : 0;
    return new Promise((resolve, reject) => {
      let dispatchedAt = 0;
      const finish = () => {
        signal?.removeEventListener('abort', abort);
        this.queue.delete(request);
        if (this.active === request) {
          this.active = undefined;
          // A worker with no more jobs may never trigger GC after it drops its decoder.
          if (this.worker) this.idleTimer = setTimeout(() => this.terminate(), 30_000);
          this.schedule();
        }
      };
      const abort = () => {
        if (this.active === request) this.terminate();
        request.reject(signal?.reason);
      };
      const request: EngineRequest = {
        id: ++this.seq,
        start: () => {
          clearTimeout(this.idleTimer);
          dispatchedAt = timing ? performance.now() : 0;
          if (timing) {
            timing.workerQueueMs = dispatchedAt - queuedAt;
            timing.workerStarted = !this.worker;
          }
          try {
            const worker = this.worker ??= this.start();
            const { job, transfer } = dispatch();
            worker.postMessage({ ...job, id: request.id }, transfer);
          } catch (error) {
            request.reject(error);
          }
        },
        reject: (error) => { finish(); reject(error); },
        resolve: (response) => {
          if (timing) {
            timing.workerRoundTripMs = performance.now() - dispatchedAt;
            timing.workerOpenMs = response.openMs;
            if (response.openMs !== undefined) {
              timing.workerStartupAndTransportMs = Math.max(0, timing.workerRoundTripMs - response.openMs);
            }
          }
          finish();
          resolve(response);
        },
      };
      signal?.addEventListener('abort', abort, { once: true });
      this.queue.add(request);
      if (this.queue.size === 1) this.schedule();
    });
  }

  private schedule(): void {
    if (this.active || !this.queue.size || this.closed) return;
    queueMicrotask(() => {
      const request = this.queue.values().next().value;
      if (this.active || !request || this.closed) return;
      this.queue.delete(request);
      this.active = request;
      request.start();
    });
  }

  /** Stops all outstanding requests. An idle worker can be reused. */
  cancel(): void {
    const error = replacedLoad();
    for (const request of this.queue) request.reject(error);
    if (this.active) {
      this.terminate();
      this.active.reject(error);
    }
  }

  close(): void {
    this.closed = true;
    this.reset();
  }

  reset(): void {
    this.cancel();
    this.terminate();
  }

  private terminate(): void {
    clearTimeout(this.idleTimer);
    this.worker?.terminate();
    this.worker = null;
  }

  private start(): Worker {
    const worker = new Worker(new URL('./engine-worker.ts', import.meta.url), { type: 'module' });
    worker.onmessage = (ev: MessageEvent<WorkerResponse>) => {
      if (this.worker !== worker || this.active?.id !== ev.data.id) return;
      if (ev.data.release) this.terminate();
      this.active.resolve(ev.data);
    };
    worker.onerror = (ev) => {
      ev.preventDefault?.();
      if (this.worker !== worker) return;
      this.terminate();
      this.active?.reject(new AppError('ENGINE_INIT_FAILED', 'The audio engine worker stopped', { details: { message: ev.message } }));
    };
    return worker;
  }
}

function cloneCompanions(companions: Record<string, ArrayBuffer>): Record<string, ArrayBuffer> {
  return Object.fromEntries(Object.entries(companions).map(([name, bytes]) => [name, bytes.slice(0)]));
}

/** One movement of the manual fader. Positions go from 0 (outgoing deck only) to 1 (incoming deck only). */
export interface TransitionMove {
  kind: TransitionKind;
  beatSeconds: number;
  position: number;
  target: number;
  seconds: number;
}

/**
 * Owns the AudioContext and the audio graph:
 * worklet (deck A, deck B) -> loudness trim -> high-pass -> low-pass -> per-deck gain -> transport gain -> master gain -> limiter ->
 * analyser -> speakers. Each deck also feeds an echo send (delay with filtered feedback) that returns to the transport.
 * Filters and echo sends rest in a neutral state and are only automated during a transition.
 */
export class Mixer {
  readonly ctx: AudioContext;
  readonly analyser: AnalyserNode;
  private node: AudioWorkletNode | null = null;
  private deckGain: [GainNode, GainNode];
  /** Per-track volume matching (src/audio/loudness.ts), apart from the transition gains. */
  private trim: [GainNode, GainNode];
  private highpass: [BiquadFilterNode, BiquadFilterNode];
  private lowpass: [BiquadFilterNode, BiquadFilterNode];
  private echoSend: [GainNode, GainNode];
  private echoDelay: [DelayNode, DelayNode];
  private echoFeedback: [GainNode, GainNode];
  /** Curves of the transition driven by hand, to continue each one from the level it has reached. */
  private handCurves = new Map<AudioParam, { curve: Float32Array; start: number; seconds: number }>();
  private transport: GainNode;
  private transportRamp = { from: 1, to: 1, start: 0, end: 0 };
  private master: GainNode;
  private listeners = new Set<Listener>();
  private playbackFault?: (event: PlaybackFault) => void;
  private processorRecovery?: Promise<void>;
  private processorFaulted = false;
  private perfEnabled = false;
  private soundFontReconnect?: () => void;
  readonly state: [DeckState, DeckState] = [emptyState(), emptyState()];
  readonly meta: [ModuleMeta | null, ModuleMeta | null] = [null, null];
  private loadSeq = 0;
  private latestLoad: [number, number] = [0, 0];
  private readonly loadControllers: [AbortController | null, AbortController | null] = [null, null];
  private readonly pendingLoads = new Map<number, {
    deck: DeckId;
    resolve: (m: ModuleMeta) => void;
    reject: (e: Error) => void;
    tags?: TrackTags;
    source?: ConsoleSource;
  }>();
  private previewPause: { ready: Promise<void>; resume: boolean; revision: number } | null = null;
  private previewResumePending = false;
  private closed = false;
  private rejectInit?: (error: Error) => void;
  private arcadeLoadObserver?: (timing: ArcadeLoadTiming) => void;

  constructor(latencyHint: AudioContextLatencyCategory = 'playback', sampleRate = requestedSampleRate()) {
    this.ctx = createContext(latencyHint, sampleRate);
    this.deckGain = [this.ctx.createGain(), this.ctx.createGain()];
    this.transport = this.ctx.createGain();
    this.master = this.ctx.createGain();
    const limiter = this.ctx.createDynamicsCompressor();
    limiter.threshold.value = -3;
    limiter.knee.value = 0;
    limiter.ratio.value = 20;
    limiter.attack.value = 0.002;
    limiter.release.value = 0.1;
    this.analyser = this.ctx.createAnalyser();
    this.analyser.fftSize = 2048;
    this.trim = [this.ctx.createGain(), this.ctx.createGain()];
    this.highpass = [this.ctx.createBiquadFilter(), this.ctx.createBiquadFilter()];
    this.lowpass = [this.ctx.createBiquadFilter(), this.ctx.createBiquadFilter()];
    this.echoSend = [this.ctx.createGain(), this.ctx.createGain()];
    this.echoDelay = [this.ctx.createDelay(4), this.ctx.createDelay(4)];
    this.echoFeedback = [this.ctx.createGain(), this.ctx.createGain()];
    for (const d of [0, 1] as const) {
      this.highpass[d].type = 'highpass';
      this.lowpass[d].type = 'lowpass';
      this.trim[d].connect(this.highpass[d]);
      this.highpass[d].connect(this.lowpass[d]).connect(this.deckGain[d]).connect(this.transport);
      // Echo: taken after the filters, before the deck gain, so the dry signal can drop while the echo keeps ringing.
      const tone = this.ctx.createBiquadFilter();
      tone.type = 'bandpass';
      tone.frequency.value = 1400;
      tone.Q.value = 0.5;
      this.lowpass[d].connect(this.echoSend[d]).connect(this.echoDelay[d]).connect(tone).connect(this.echoFeedback[d]).connect(this.echoDelay[d]);
      tone.connect(this.transport);
      this.neutral(d, 0);
    }
    this.transport.connect(this.master);
    this.master.connect(limiter).connect(this.analyser).connect(this.ctx.destination);
    this.deckGain[1].gain.value = 0;
  }

  async init(): Promise<void> {
    if (this.closed) throw new Error('The audio mixer is closed');
    const url = `${import.meta.env.BASE_URL}xmp.wasm`;
    const [wasm, worklet] = await Promise.all([
      compileAudioModule(url),
      retryOnce(() => this.ctx.audioWorklet.addModule(workletUrl), transientAudioAsset),
    ]);
    if (this.closed) throw new Error('The audio mixer is closed');
    this.xmpModule = wasm;
    await this.startProcessor(wasm);
    if (worklet.retry) reportError(new AppError('NETWORK_FAILED', 'The audio processor loaded on retry', worklet.retry),
      'mixer.loadWorklet', { url: workletUrl, alternative: 'retry' }, 'recovered');
    await this.loadSoundFont(`${import.meta.env.BASE_URL}soundfont/GXSCC_gm_033.sf2`);
  }

  private async startProcessor(wasm: WebAssembly.Module): Promise<void> {
    const node = this.node = new AudioWorkletNode(this.ctx, 'dj-mixer', {
      numberOfInputs: 0,
      numberOfOutputs: 2,
      outputChannelCount: [2, 2],
      processorOptions: { module: wasm },
    });
    node.connect(this.trim[0], 0);
    node.connect(this.trim[1], 1);
    let ready = false;
    await new Promise<void>((resolve, reject) => {
      this.rejectInit = reject;
      node.onprocessorerror = (cause) => {
        if (this.closed || this.node !== node) return;
        this.processorFaulted = true;
        const error = new AppError('AUDIO_PROCESSOR_CRASHED', 'The audio processor stopped', { cause });
        for (const load of this.pendingLoads.values()) load.reject(error);
        this.pendingLoads.clear();
        for (const deck of [0, 1] as const) {
          this.loadControllers[deck]?.abort(error);
          this.stopStream(deck);
          this.dropSource(deck);
        }
        if (ready) this.onEvent({ type: 'error', deck: 0, error: toErrorInfo(error, 'mixer.processor') });
        else reject(error);
        if (!this.processorRecovery) this.disconnectProcessor();
      };
      node.port.onmessage = (e: MessageEvent<MixerEvent>) => {
        if (this.closed || this.node !== node) return;
        if (e.data.type === 'ready') {
          ready = true;
          resolve();
        }
        else if (e.data.type === 'error' && e.data.error.where === 'worklet.init') reject(AppError.fromInfo(e.data.error));
        this.onEvent(e.data);
      };
    }).finally(() => { this.rejectInit = undefined; });
    this.processorFaulted = false;
    if (this.perfEnabled) this.send({ type: 'perf', deck: 0, on: true });
  }

  /** Rebuilds the worklet in this context so the player can reload its selected track. */
  recoverProcessor(): Promise<void> {
    if (this.processorRecovery) return this.processorRecovery;
    const wasm = this.xmpModule;
    if (this.closed || !wasm) return Promise.reject(new Error('The audio mixer is closed or uninitialised'));
    this.processorRecovery = Promise.resolve().then(async () => {
      if (this.closed) throw new Error('The audio mixer is closed');
      this.disconnectProcessor();
      for (const deck of [0, 1] as const) {
        this.beginLoad(deck);
        this.stopStream(deck);
        this.state[deck] = emptyState();
        this.meta[deck] = null;
      }
      await this.startProcessor(wasm);
      await this.loadSoundFont(`${import.meta.env.BASE_URL}soundfont/GXSCC_gm_033.sf2`);
    }).catch((error: unknown) => {
      this.disconnectProcessor();
      throw error;
    }).finally(() => { this.processorRecovery = undefined; });
    return this.processorRecovery;
  }

  private disconnectProcessor(): void {
    if (!this.node) return;
    this.node.disconnect();
    this.node.port.close();
    this.node = null;
  }

  /** Sends a SoundFont to the worklet; MIDI files loaded afterwards use it. */
  async loadSoundFont(url: string, reconnect = false): Promise<void> {
    const node = this.node;
    try {
      const { value: data, retry } = await retryOnce(async () => (await fetchAudioAsset(url)).arrayBuffer(), transientAudioAsset);
      if (this.closed || !node || this.node !== node) return;
      node.port.postMessage({ type: 'soundfont', deck: 0, data }, [data]);
      this.clearSoundFontReconnect();
      if (retry || reconnect) reportError(new AppError('SOUNDFONT_MISSING', 'The SoundFont download resumed', { cause: retry?.cause }),
        'mixer.loadSoundFont', { url, alternative: reconnect ? 'download on reconnect' : 'retry' }, 'recovered');
    } catch (err) {
      if (this.closed || !node || this.node !== node) return;
      const deferred = !reconnect && transientAudioAsset(err) && typeof window !== 'undefined';
      if (deferred && !this.soundFontReconnect) {
        this.soundFontReconnect = () => {
          this.clearSoundFontReconnect();
          void this.loadSoundFont(url, true);
        };
        window.addEventListener('online', this.soundFontReconnect, { once: true });
      }
      reportError(new AppError('SOUNDFONT_MISSING', 'The SoundFont could not be downloaded. Other formats are available.', { cause: err }),
        'mixer.loadSoundFont', { url, alternative: 'non-MIDI playback' }, deferred ? 'deferred' : 'failed');
    }
  }

  private clearSoundFontReconnect(): void {
    if (!this.soundFontReconnect) return;
    window.removeEventListener('online', this.soundFontReconnect);
    this.soundFontReconnect = undefined;
  }

  /** Must be called from a user gesture on mobile browsers. */
  async unlock(): Promise<void> {
    if (!this.previewPause && this.ctx.state !== 'running') await this.ctx.resume();
  }

  /** Freeze the render clock and its scheduled crossfade while another context plays. */
  suspendForPreview(): Promise<void> {
    if (this.previewPause) {
      this.previewPause.revision++;
      return this.previewPause.ready;
    }
    const resume = this.ctx.state === 'running' || this.previewResumePending;
    const ready = this.ctx.suspend();
    this.previewPause = { ready, resume, revision: 0 };
    return ready;
  }

  async resumeFromPreview(): Promise<void> {
    const pause = this.previewPause;
    if (!pause) return;
    const revision = pause.revision;
    // A failed suspension still needs to release the intentional pause guard.
    await pause.ready.catch(() => {});
    if (this.previewPause !== pause || pause.revision !== revision) return;
    this.previewPause = null;
    if (!pause.resume || this.ctx.state === 'closed') return;
    this.previewResumePending = true;
    try {
      await this.ctx.resume();
    } finally {
      this.previewResumePending = false;
    }
  }

  on(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  onPlaybackFault(fn: (event: PlaybackFault) => void): void {
    this.playbackFault = fn;
  }

  send(cmd: MixerCommand): void {
    if (cmd.type === 'perf') this.perfEnabled = cmd.on;
    if (!this.node && (this.processorRecovery || this.processorFaulted)) return;
    if (!this.node) throw new Error('Mixer not initialised');
    if (cmd.type === 'unload') {
      this.beginLoad(cmd.deck);
      this.streamed[cmd.deck] = null;
      this.expireUnusedStream(cmd.deck);
      this.meta[cmd.deck] = null;
    }
    if (cmd.type === 'jump') {
      const source = this.sources[cmd.deck];
      const capabilities = this.meta[cmd.deck]?.capabilities;
      if (source && capabilities && !capabilities.grid && !capabilities.instantSeek) {
        const ms = Math.min((this.meta[cmd.deck]?.durationMs ?? 1) - 1, (cmd.order * SEGMENT_SECONDS + (cmd.row ?? 0)) * 1000);
        if (capabilities.seek || ms <= 0) void this.seekConsole(cmd.deck, source, Math.max(0, ms), cmd.whileIdle);
        return;
      }
    }
    const transfer: Transferable[] = cmd.type === 'load' ? [cmd.data, ...(cmd.opened ? [cmd.opened.image.memory] : [])]
      : cmd.type === 'stream' ? [cmd.port] : [];
    this.node.port.postMessage(cmd, transfer);
  }

  /** Loads, each deck's seeks, and console analyses have their own workers, so none waits for another. */
  private readonly openWorker = new EngineWorker();
  private readonly seekWorkers = [new EngineWorker(), new EngineWorker()] as const;
  private readonly analysisWorker = new EngineWorker();
  private readonly analysisQueue = new AudioAnalysisQueue((input, signal) => this.runAudioAnalysis(input, signal));

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.rejectInit?.(new Error('The audio mixer is closed'));
    this.clearSoundFontReconnect();
    this.playbackFault = undefined;
    this.arcadeLoadObserver = undefined;
    this.analysisQueue.close();
    for (const deck of [0, 1] as const) {
      this.stopStream(deck);
      this.beginLoad(deck);
      this.seekWorkers[deck].close();
    }
    this.openWorker.close();
    this.analysisWorker.close();
    this.disconnectProcessor();
    this.listeners.clear();
    if (this.ctx.state !== 'closed') await this.ctx.close();
  }
  private xmpModule: WebAssembly.Module | null = null;
  /** What each console deck plays, to open it again at another position (a seek). */
  private sources: [ConsoleSource | null, ConsoleSource | null] = [null, null];
  private seekSeq: [number, number] = [0, 0];

  observeArcadeLoad(observer: (timing: ArcadeLoadTiming) => void): () => void {
    this.arcadeLoadObserver = observer;
    return () => { if (this.arcadeLoadObserver === observer) this.arcadeLoadObserver = undefined; };
  }

  /**
   * Measures a track whose engine gives only audio (console decoders): beat grid, intro, outro and key, rendered in a
   * Web Worker (src/audio/engine-worker.ts) so neither the page nor the audio stutters. Undefined for tracks
   * with their own note analysis, and when the measurement fails (the Auto DJ then keeps its fixed rules).
   */
  analyzeAudio(data: ArrayBuffer, ext?: string, companions?: Record<string, ArrayBuffer>, subsong?: number,
    slot: AnalysisSlot = 'preview'): Promise<TrackAnalysis | undefined> {
    return this.analysisQueue.run(slot, { data, ext, companions, subsong });
  }

  cancelAudioAnalysis(slot: AnalysisSlot): void {
    this.analysisQueue.cancel(slot);
  }

  private async runAudioAnalysis({ data, ext, companions, subsong }: AudioAnalysisInput, signal: AbortSignal): Promise<TrackAnalysis | undefined> {
    signal.throwIfAborted();
    const format = consoleFormat(new Uint8Array(data), ext);
    if (!format || !EngineWorker.available) return undefined;
    const vgm = format === 'VGZ' ? await expandVgz(data, signal) : null;
    const decoder = consoleDecoder(format, vgm ?? new Uint8Array(data));
    if (!decoder) return undefined;
    signal.throwIfAborted();
    const module = await untilAborted(getConsoleModule(decoder), signal);
    signal.throwIfAborted();
    const response = await this.analysisWorker.run(() => {
      const bytes = vgm?.buffer ?? data.slice(0);
      const banks = companions && cloneCompanions(companions);
      return {
        job: { kind: 'analyze', module, decoder, format, data: bytes, companions: banks, subsong },
        transfer: [bytes, ...Object.values(banks ?? {})],
      };
    }, undefined, signal);
    signal.throwIfAborted();
    if (response.error) throw AppError.fromInfo(response.error);
    return response.analysis;
  }

  /**
   * Jumps a console deck whose decoder has to emulate its way to the target: a worker opens the track again at
   * that position and the deck takes over its memory, so the audio thread never waits for the emulation. The deck
   * keeps playing where it is until the image arrives. A newer jump or load stops the one being worked out (a far
   * jump in an N64 or Mega Drive song takes seconds).
   */
  private async seekConsole(deck: DeckId, source: ConsoleSource, ms: number, whileIdle?: boolean): Promise<boolean> {
    const seq = ++this.seekSeq[deck];
    const worker = this.seekWorkers[deck];
    worker.cancel();
    const current = () => !this.closed && seq === this.seekSeq[deck] && this.sources[deck] === source && !!this.node;
    const attempt = () => worker.run(() => {
      const data = source.data.slice(0);
      const companions = source.companions && cloneCompanions(source.companions);
      return {
        job: {
          kind: 'open', engine: 'console', module: source.module, decoder: source.decoder, format: source.format, data, companions, subsong: source.subsong,
          rate: this.ctx.sampleRate, seekMs: ms,
        },
        transfer: [data, ...Object.values(companions ?? {})],
      };
    });
    let firstFailure: unknown;
    try {
      const response = await attempt().catch((error: unknown) => {
        if (!current()) throw error;
        firstFailure = error;
        worker.reset();
        return attempt();
      });
      if (!current()) return false;
      if (response.error || !response.opened) throw response.error ? AppError.fromInfo(response.error) : new Error('No image');
      const image = response.opened.image;
      this.node?.port.postMessage({ type: 'adopt', deck, id: source.id, image, whileIdle } satisfies MixerCommand, [image.memory]);
      if (firstFailure) reportError(firstFailure, 'mixer.seek', { format: source.format, ms, alternative: 'new worker' }, 'recovered');
      return true;
    } catch (err) {
      if (current()) reportError(err, 'mixer.seek', { format: source.format, ms }, 'failed');
      return false;
    }
  }

  /** Queue the position before play. The worklet waits for any pending image before starting the deck. */
  async restorePosition(deck: DeckId, info: FrameInfo): Promise<boolean> {
    const meta = this.meta[deck];
    if (!meta?.capabilities.seek) return false;
    if (meta.capabilities.grid) {
      this.send({ type: 'jump', deck, order: info.pos, row: info.row, quantize: 'now' });
      return true;
    }
    const ms = Math.max(0, Math.min(meta.durationMs - 1, info.timeMs));
    const source = this.sources[deck];
    if (source && !meta.capabilities.instantSeek) return this.seekConsole(deck, source, ms);
    if (!meta.capabilities.instantSeek) return false;
    this.send({ type: 'jump', deck, order: Math.floor(ms / (SEGMENT_SECONDS * 1000)),
      row: (ms / 1000) % SEGMENT_SECONDS, quantize: 'now' });
    return true;
  }

  /**
   * Loads bytes and optional console companion files on a deck. Console tracks and tracker modules are opened in a
   * Web Worker and handed to the deck as a memory image; a MIDI file is parsed and analysed there. The audio thread
   * is left with a copy, in steps, instead of the decoding.
   */
  async load(deck: DeckId, data: ArrayBuffer, name?: string, options: TrackLoadOptions = {}): Promise<ModuleMeta> {
    if (this.processorRecovery) await this.processorRecovery;
    if (this.closed) throw new Error('The audio mixer is closed');
    if (this.processorFaulted && !this.node) throw new AppError('AUDIO_PROCESSOR_CRASHED', 'The audio processor stopped');
    const id = this.beginLoad(deck);
    const controller = this.loadControllers[deck] = new AbortController();
    const observer = this.arcadeLoadObserver;
    const timing: ArcadeLoadTiming | undefined = observer && { inputBytes: data.byteLength };
    try {
      return await this.loadTrack(deck, id, data, name, options, controller.signal, timing);
    } finally {
      if (this.loadControllers[deck] === controller) {
        this.loadControllers[deck] = null;
        this.expireUnusedStream(deck);
      }
      if (timing?.expandedBytes !== undefined && this.arcadeLoadObserver === observer) observer?.(timing);
    }
  }

  private async loadTrack(
    deck: DeckId, id: number, data: ArrayBuffer, name: string | undefined, options: TrackLoadOptions,
    signal: AbortSignal, observed?: ArcadeLoadTiming, skipOpenWorker = false,
  ): Promise<ModuleMeta> {
    const fallbacks: { error: unknown; where: string }[] = [];
    const streamFailure = (error: unknown) => fallbacks.push({ error, where: 'mixer.stream' });
    const openFailure = (error: unknown) => fallbacks.push({ error, where: 'mixer.open' });
    if (tooLargeToPlay(new Uint8Array(data), detectFormat(new Uint8Array(data), options.ext))) {
      throw new AppError('UNSUPPORTED_FORMAT', 'This file is too large to play here', { details: { bytes: data.byteLength } });
    }
    const converted = convertForPlayback(new Uint8Array(data), options.ext);
    if (converted.buffer !== data) data = converted.slice().buffer;
    const format = consoleFormat(new Uint8Array(data), options.ext);
    const gzipStart = observed && format === 'VGZ' ? performance.now() : undefined;
    const vgm = format === 'VGZ' ? await expandVgz(data, signal) : null;
    const gzipMs = gzipStart === undefined ? undefined : performance.now() - gzipStart;
    const decoder = format && consoleDecoder(format, vgm ?? new Uint8Array(data));
    if (format && !decoder) throw new AppError('UNSUPPORTED_FORMAT', 'This VGM uses a chip combination the app cannot decode');
    const timing = decoder === 'arcade' ? observed : undefined;
    const wasmStart = timing ? performance.now() : 0;
    if (timing) {
      timing.expandedBytes = vgm?.byteLength ?? data.byteLength;
      timing.gzipMs = gzipMs;
      timing.wasmAlreadyRequested = consoleModules.has('arcade');
    }
    const consoleTrack = format && decoder ? { module: await untilAborted(getConsoleModule(decoder), signal), format, decoder } : undefined;
    if (timing) timing.wasmReadyMs = performance.now() - wasmStart;
    signal.throwIfAborted();
    // Titles, artist and game written in console files.
    const tags = consoleTrack ? readTags(vgm ?? new Uint8Array(data)) : undefined;
    const bytes = vgm?.buffer ?? data;
    let opened: Opened | undefined;
    let stream: { meta: ModuleMeta; worker: Worker } | undefined;
    if (EngineWorker.available && !skipOpenWorker) {
      if (consoleTrack) {
        const request = {
          ...consoleTrack, companions: options.companions, subsong: options.subsong, rate: this.ctx.sampleRate,
        };
        // Heavy decoders open in the deck's render-ahead worker, which then plays them: no memory image to copy.
        const skipStream = this.streamFailed[deck];
        this.streamFailed[deck] = false;
        if (!skipStream && rendersAhead(formatById(consoleTrack.format), new Uint8Array(bytes)) && this.streamFor(deck, streamFailure)) {
          stream = await this.openInStream(deck, id, { ...request, data: bytes.slice(0),
            companions: request.companions && cloneCompanions(request.companions) }, streamFailure);
          signal.throwIfAborted();
        }
        if (!stream) opened = await this.open({ engine: 'console', ...request, data: bytes }, signal, openFailure, timing);
      } else if (isMidi(new Uint8Array(bytes))) {
        opened = await this.open({ engine: 'midi', data: bytes, rate: this.ctx.sampleRate }, signal, openFailure);
      } else if (this.xmpModule) {
        opened = await this.open({ engine: 'tracker', module: this.xmpModule, decoder: 'xmp', data: bytes, rate: this.ctx.sampleRate }, signal, openFailure);
      }
    }
    signal.throwIfAborted();
    const workletStart = timing ? performance.now() : 0;
    if (timing) {
      timing.usedOpenWorker = !!opened;
      timing.imageBytes = opened?.image.memory.byteLength;
    }
    const source = EngineWorker.available && consoleTrack
      ? { id, ...consoleTrack, data: bytes, companions: options.companions, subsong: options.subsong }
      : undefined;
    const pending = new Promise<ModuleMeta>((resolve, reject) => {
      this.pendingLoads.set(id, { deck, resolve, reject, tags, source });
      try {
        this.send({
          type: 'load', deck, id, data: opened || stream ? new ArrayBuffer(0) : bytes.slice(0),
          name, console: consoleTrack, measure: options.measure, subsong: options.subsong,
          opened, companions: opened || stream ? undefined : options.companions, stream: stream && { meta: stream.meta },
        });
        this.streamed[deck] = stream ? { id, worker: stream.worker } : null;
      } catch (error) {
        this.pendingLoads.delete(id);
        reject(error);
      }
    });
    const meta = await pending.catch(async (error: unknown) => {
      if (!opened || !(error instanceof AppError) || error.details.stage !== 'image-adoption') throw error;
      signal.throwIfAborted();
      const restored = await this.loadTrack(deck, id, data, name, options, signal, undefined, true);
      fallbacks.push({ error, where: 'mixer.adopt' });
      opened = undefined;
      return restored;
    });
    if (timing) timing.workletReadyMs = performance.now() - workletStart;
    const first = fallbacks[0];
    if (first && id === this.latestLoad[deck]) {
      reportError(first.error, first.where, { alternative: opened ? 'open worker' : 'worklet', stages: fallbacks.map(({ where }) => where) }, 'recovered');
    }
    return meta;
  }

  /** Per deck: the Web Worker that renders heavy decoders ahead, started on first use (src/audio/stream-ring.ts). */
  private readonly streams: [Worker | null, Worker | null] = [null, null];
  /** The deck's track plays from its render-ahead worker. */
  private readonly streamed: [StreamLoad | null, StreamLoad | null] = [null, null];
  private readonly streamFailed: [boolean, boolean] = [false, false];
  playbackPath(deck: DeckId): 'render-ahead' | 'worklet' {
    return this.streamed[deck] ? 'render-ahead' : 'worklet';
  }
  private readonly streamOpens: [PendingStreamOpen | null, PendingStreamOpen | null] = [null, null];
  private readonly streamExpiry: [ReturnType<typeof setTimeout>?, ReturnType<typeof setTimeout>?] = [];

  private cancelStreamExpiry(deck: DeckId): void {
    clearTimeout(this.streamExpiry[deck]);
    this.streamExpiry[deck] = undefined;
  }

  private stopStream(deck: DeckId): void {
    this.cancelStreamExpiry(deck);
    this.streams[deck]?.terminate();
    this.streams[deck] = this.streamed[deck] = null;
    this.cancelStreamOpen(deck);
  }

  /** After the producer's reuse window, release its entire isolate and the worklet's end of the ring.
   * Paused and preloaded decks still need their worker, even when they have played no audio for minutes. */
  private expireUnusedStream(deck: DeckId): void {
    const worker = this.streams[deck];
    if (!worker || this.streamed[deck] || this.streamOpens[deck] || this.streamExpiry[deck] !== undefined) return;
    this.streamExpiry[deck] = setTimeout(() => {
      this.streamExpiry[deck] = undefined;
      if (this.streams[deck] !== worker || this.streamed[deck] || this.streamOpens[deck]) return;
      this.stopStream(deck);
      this.node?.port.postMessage({ type: 'releaseStream', deck } satisfies MixerCommand);
    }, 10_000);
  }

  /**
   * Opens a track in the deck's render-ahead worker. Its meta; undefined when the worker itself failed (the deck then
   * takes the usual path). A file the decoder refuses is an error.
   */
  private async openInStream(deck: DeckId, id: number, request: StreamOpen['request'], failed: (error: unknown) => void): Promise<{ meta: ModuleMeta; worker: Worker } | undefined> {
    const worker = this.streams[deck];
    if (!worker) return undefined;
    const response = await new Promise<StreamOpened | null>((resolve) => {
      this.streamOpens[deck] = { id, worker, resolve, failed };
      const transfer = [request.data, ...Object.values(request.companions ?? {})];
      try {
        worker.postMessage({ type: 'open', id, request } satisfies StreamOpen, transfer);
      } catch (error) {
        this.streamOpens[deck] = null;
        failed(error);
        resolve(null);
      }
    });
    if (!response || this.streams[deck] !== worker) return undefined;
    if (response.error || !response.meta) {
      // The producer stopped the old decoder before attempting this open. Its old ring can no longer play.
      if (this.latestLoad[deck] === id && this.streamed[deck]?.worker === worker) {
        this.streamed[deck] = null;
        this.meta[deck] = null;
        this.node?.port.postMessage({ type: 'unload', deck } satisfies MixerCommand);
      }
      throw response.error ? AppError.fromInfo(response.error) : new AppError('ENGINE_INIT_FAILED', 'The track could not be opened');
    }
    return { meta: response.meta, worker };
  }

  /**
   * The deck's render-ahead worker, started (with its ring, handed to the worklet) when missing. False where the page
   * cannot share memory between threads: the deck then renders on the audio thread as before.
   */
  private streamFor(deck: DeckId, failed: (error: unknown) => void): boolean {
    this.cancelStreamExpiry(deck);
    if (this.streams[deck]) return true;
    if (!streamingAvailable() || !this.node) return false;
    let startupWorker: Worker | undefined;
    let channel: MessageChannel | undefined;
    try {
      const ring = createRing(this.ctx.sampleRate);
      channel = new MessageChannel();
      const worker = startupWorker = new Worker(new URL('./stream-worker.ts', import.meta.url), { type: 'module' });
      worker.postMessage({ ring, port: channel.port2, sampleRate: this.ctx.sampleRate }, [channel.port2]);
      worker.onmessage = (ev: MessageEvent<StreamOpened>) => {
        const open = this.streamOpens[deck];
        if (!open || open.worker !== worker || open.id !== ev.data.id) return;
        this.streamOpens[deck] = null;
        open.resolve(ev.data);
      };
      // The worker died (out of memory): the deck would wait for audio that never comes.
      worker.onerror = (ev) => {
        ev.preventDefault?.();
        worker.terminate();
        if (this.streams[deck] !== worker) return;
        this.cancelStreamExpiry(deck);
        this.streams[deck] = null;
        const error = new AppError('AUDIO_PROCESSOR_CRASHED', 'Playback stopped because of an engine error', {
          details: { deck: deck === 0 ? 'A' : 'B', message: ev.message },
        });
        this.streamOpens[deck]?.failed(error);
        this.cancelStreamOpen(deck);
        const loaded = this.streamed[deck];
        if (loaded?.worker === worker) {
          const wasPending = this.pendingLoads.has(loaded.id);
          this.rejectPendingLoad(loaded.id, error);
          this.streamed[deck] = null;
          if (this.sources[deck]?.id === loaded.id) this.dropSource(deck);
          // A replacement may already be opening on this deck. Only unload the failed worklet track.
          this.node?.port.postMessage({ type: 'unload', deck } satisfies MixerCommand);
          if (!wasPending && loaded.id === this.latestLoad[deck]) {
            this.streamFailed[deck] = true;
            this.onEvent({ type: 'error', deck, error: toErrorInfo(error, 'mixer.stream') });
          }
          if (loaded.id === this.latestLoad[deck]) this.meta[deck] = null;
        }
      };
      this.send({ type: 'stream', deck, ring, port: channel.port1 });
      this.streams[deck] = worker;
      return true;
    } catch (err) {
      startupWorker?.terminate();
      channel?.port1.close();
      channel?.port2.close();
      failed(err);
      return false;
    }
  }

  private beginLoad(deck: DeckId): number {
    this.cancelAudioAnalysis(deck);
    const previous = this.latestLoad[deck];
    this.latestLoad[deck] = ++this.loadSeq;
    const error = replacedLoad();
    this.loadControllers[deck]?.abort(error);
    this.loadControllers[deck] = null;
    this.cancelStreamOpen(deck);
    this.rejectPendingLoad(previous, error);
    this.dropSource(deck);
    return this.latestLoad[deck];
  }

  private cancelStreamOpen(deck: DeckId): void {
    const open = this.streamOpens[deck];
    this.streamOpens[deck] = null;
    if (!open) return;
    open.resolve(null);
    if (this.streams[deck] === open.worker) {
      open.worker.postMessage({ type: 'cancel-open', id: open.id } satisfies StreamCancelOpen);
    }
  }

  private rejectPendingLoad(id: number, error: Error): void {
    const pending = this.pendingLoads.get(id);
    if (!pending) return;
    this.pendingLoads.delete(id);
    pending.reject(error);
  }

  /** Forgets what a deck played, and stops a jump still being worked out for it. */
  private dropSource(deck: DeckId): void {
    if (!this.sources[deck]) return;
    this.sources[deck] = null;
    this.cancelSeek(deck);
  }

  private cancelSeek(deck: DeckId): void {
    this.seekSeq[deck]++;
    this.seekWorkers[deck].cancel();
  }

  /**
   * Opens a track in the worker. Undefined when the worker itself failed (it died, or cannot start): the deck then
   * opens the file on its own, as it did before there was a worker. A file the decoder refuses is an error.
   */
  private async open(request: OpenRequest, signal: AbortSignal, failed: (error: unknown) => void, timing?: ArcadeLoadTiming): Promise<Opened | undefined> {
    let response: WorkerResponse;
    try {
      response = await this.openWorker.run(() => {
        const data = request.data.slice(0);
        const companions = request.companions && cloneCompanions(request.companions);
        return {
          job: { kind: 'open', ...request, data, companions, ...(timing ? { measureOpen: true } : {}) },
          transfer: [data, ...Object.values(companions ?? {})],
        };
      }, timing, signal);
    } catch (err) {
      signal.throwIfAborted();
      failed(err);
      return undefined;
    }
    signal.throwIfAborted();
    if (response.error || !response.opened) {
      throw response.error ? AppError.fromInfo(response.error) : new AppError('ENGINE_INIT_FAILED', 'The track could not be opened');
    }
    const diagnostic = response.opened.diagnostic;
    if (diagnostic) reportError(AppError.fromInfo(diagnostic), diagnostic.where, { alternative: 'fixed exit cue' }, 'recovered');
    return response.opened;
  }

  /** Volume matching for the track on a deck: set at once on a silent deck, or glided over `seconds` while it plays. */
  setDeckTrim(deck: DeckId, gain: number, seconds = 0): void {
    const g = this.trim[deck].gain;
    const now = this.ctx.currentTime;
    g.cancelScheduledValues(now);
    g.setValueAtTime(seconds > 0 ? g.value : gain, now);
    if (seconds > 0) g.linearRampToValueAtTime(gain, now + seconds);
  }

  /** Cancels any automation and sets a deck's gain at once; its filters and echo send go back to neutral. */
  setDeckGain(deck: DeckId, value: number): void {
    const g = this.deckGain[deck].gain;
    g.cancelScheduledValues(this.ctx.currentTime);
    g.setValueAtTime(value, this.ctx.currentTime);
    this.neutral(deck, this.ctx.currentTime);
  }

  /** Open filters, no echo send: the deck sounds as if the effects were not there. */
  private neutral(deck: DeckId, at: number) {
    this.handCurves.clear();
    const top = Math.min(20000, this.ctx.sampleRate / 2 - 100);
    const params: [AudioParam, number][] = [
      [this.highpass[deck].frequency, 10], [this.highpass[deck].Q, 0.707],
      [this.lowpass[deck].frequency, top], [this.lowpass[deck].Q, 0.707],
      [this.echoSend[deck].gain, 0], [this.echoFeedback[deck].gain, 0],
    ];
    for (const [param, value] of params) {
      param.cancelScheduledValues(at);
      param.setValueAtTime(value, at);
    }
  }

  /**
   * Schedules a transition from one deck to the other and returns its end in AudioContext seconds.
   * `fx.beatSeconds` sets the echo time (one beat at the outgoing tempo).
   */
  crossfade(from: DeckId, to: DeckId, startTime: number, seconds: number, fx?: { kind: TransitionKind; beatSeconds: number }): number {
    const kind = fx?.kind ?? 'fade';
    this.neutral(from, this.ctx.currentTime);
    this.neutral(to, this.ctx.currentTime);
    if (kind === 'swap') return this.swapGains(from, to, startTime, seconds);
    const steps = 64;
    const out = new Float32Array(steps);
    const inn = new Float32Array(steps);
    for (let i = 0; i < steps; i++) {
      const g = crossfadeGains(i / (steps - 1));
      out[i] = g.out;
      inn[i] = g.in;
    }
    const start = Math.max(startTime, this.ctx.currentTime + 0.005);
    const dur = Math.max(0.05, seconds);
    for (const [deck, curve] of [[from, out], [to, inn]] as const) {
      const g = this.deckGain[deck].gain;
      g.cancelScheduledValues(0);
      g.setValueAtTime(curve[0], this.ctx.currentTime);
      g.setValueCurveAtTime(curve, start, dur);
    }
    const end = start + dur;
    if (kind === 'filter') {
      // Outgoing: high-pass rises with some resonance; incoming: low-pass opens from the bass up.
      const hp = this.highpass[from];
      hp.Q.setValueAtTime(4, start);
      hp.frequency.setValueAtTime(30, start);
      hp.frequency.exponentialRampToValueAtTime(2500, end);
      const lp = this.lowpass[to];
      const top = Math.min(20000, this.ctx.sampleRate / 2 - 100);
      lp.Q.setValueAtTime(2, start);
      lp.frequency.setValueAtTime(220, start);
      lp.frequency.exponentialRampToValueAtTime(top, end);
      lp.Q.setValueAtTime(0.707, end);
    } else if (kind === 'echo') {
      // The dry outgoing deck leaves in the second half while its echo, synced to the beat, rings on.
      const beat = Math.max(0.08, Math.min(2, fx?.beatSeconds ?? 0.5));
      this.echoDelay[from].delayTime.setValueAtTime(beat * 0.75, start);
      const send = this.echoSend[from].gain;
      send.setValueAtTime(0, start);
      send.linearRampToValueAtTime(0.9, start + dur * 0.5);
      send.setValueAtTime(0.9, start + dur * 0.75);
      send.linearRampToValueAtTime(0, end);
      this.echoFeedback[from].gain.setValueAtTime(0.55, start);
      const g = this.deckGain[from].gain;
      g.cancelScheduledValues(0);
      g.setValueAtTime(1, this.ctx.currentTime);
      g.setValueAtTime(1, start + dur * 0.5);
      g.linearRampToValueAtTime(0, start + dur * 0.75);
      // Let the tail decay, then clear the feedback so the deck is neutral for the next track.
      this.echoFeedback[from].gain.setValueAtTime(0.55, end + beat * 6);
      this.echoFeedback[from].gain.linearRampToValueAtTime(0, end + beat * 8);
    }
    // Back to neutral once the outgoing deck is silent (the incoming one is already open).
    if (kind === 'filter') {
      this.highpass[from].frequency.setValueAtTime(10, end + 0.05);
      this.highpass[from].Q.setValueAtTime(0.707, end + 0.05);
    }
    return end;
  }

  /**
   * Moves a transition driven by hand from `position` to `target` (0 to 1) over `seconds`, and returns the end of the
   * move in AudioContext seconds. A new move replaces the running one from the level it has reached.
   */
  moveTransition(from: DeckId, to: DeckId,
    { kind, beatSeconds, position, target, seconds }: TransitionMove): number {
    const now = this.ctx.currentTime;
    const start = now + 0.005;
    const duration = Math.max(0.02, seconds);
    const end = start + duration;
    const open = Math.min(20000, this.ctx.sampleRate / 2 - 100);
    // Short moves are straight ramps: the exact shape is inaudible and a sampled cut would click.
    const points = duration > 0.1 ? 64 : 2;
    const path = Array.from({ length: points }, (_, i) =>
      transitionLevels(kind, position + (target - position) * i / (points - 1), open));
    const params: [AudioParam, keyof TransitionLevels][] = [
      [this.deckGain[from].gain, 'outGain'], [this.deckGain[to].gain, 'inGain'],
    ];
    if (kind === 'filter') {
      params.push([this.highpass[from].frequency, 'highpass'], [this.highpass[from].Q, 'highpassQ'],
        [this.lowpass[to].frequency, 'lowpass'], [this.lowpass[to].Q, 'lowpassQ']);
    } else if (kind === 'echo') {
      params.push([this.echoSend[from].gain, 'echoSend']);
    }
    for (const [param, level] of params) {
      const curve = Float32Array.from(path, (levels) => levels[level]);
      const running = this.handCurves.get(param);
      if (running) {
        const at = Math.max(0, Math.min(1, (now - running.start) / running.seconds)) * (running.curve.length - 1);
        const i = Math.min(running.curve.length - 2, Math.floor(at));
        curve[0] = running.curve[i] + (running.curve[i + 1] - running.curve[i]) * (at - i);
      }
      param.cancelScheduledValues(0);
      param.setValueAtTime(curve[0], now);
      param.setValueCurveAtTime(curve, start, duration);
      this.handCurves.set(param, { curve, start, seconds: duration });
    }
    if (kind === 'echo') {
      const beat = Math.max(0.08, Math.min(2, beatSeconds));
      const feedback = this.echoFeedback[from].gain;
      this.echoDelay[from].delayTime.setValueAtTime(beat * 0.75, now);
      feedback.cancelScheduledValues(0);
      feedback.setValueAtTime(0.55, now);
      if (target >= 1) {
        // Let the tail decay, as at the end of an automatic echo.
        feedback.setValueAtTime(0.55, end + beat * 6);
        feedback.linearRampToValueAtTime(0, end + beat * 8);
      }
    }
    return end;
  }

  /** Channel swap: both decks at full level, the Player mutes and unmutes channels during the transition. */
  private swapGains(from: DeckId, to: DeckId, startTime: number, seconds: number): number {
    const start = Math.max(startTime, this.ctx.currentTime + 0.005);
    const end = start + Math.max(0.05, seconds);
    for (const [deck, target] of [[from, 1], [to, 1]] as const) {
      const g = this.deckGain[deck].gain;
      g.cancelScheduledValues(0);
      g.setValueAtTime(g.value, this.ctx.currentTime);
      g.linearRampToValueAtTime(target, start + 0.02);
    }
    const out = this.deckGain[from].gain;
    out.setValueAtTime(1, end - 0.03);
    out.linearRampToValueAtTime(0, end);
    return end;
  }

  /** Ramps the shared playback level without changing the mix or master volume. */
  fadeTransport(target: 0 | 1, seconds: number): number {
    const now = this.ctx.currentTime;
    const previous = this.transportRamp;
    const current = now < previous.end
      ? previous.from + (previous.to - previous.from) * (now - previous.start) / (previous.end - previous.start)
      : previous.to;
    const gain = this.transport.gain;
    const end = now + seconds;
    gain.cancelScheduledValues(now);
    gain.setValueAtTime(seconds > 0 ? current : target, now);
    if (seconds > 0) gain.linearRampToValueAtTime(target, end);
    this.transportRamp = { from: current, to: target, start: now, end };
    return end;
  }

  setMasterVolume(v: number): void {
    this.master.gain.setTargetAtTime(v, this.ctx.currentTime, 0.02);
  }

  private onEvent(ev: MixerEvent) {
    if (ev.type === 'state') this.state[ev.deck] = ev.state;
    // A measurement of a track that has since been replaced on that deck is stale.
    if (ev.type === 'loudness' && ev.id !== this.latestLoad[ev.deck]) return;
    if (ev.type === 'loaded') {
      const pending = this.pendingLoads.get(ev.id);
      if (!pending || pending.deck !== ev.deck) return;
      const tags = pending.tags;
      if (tags) {
        ev.meta.tags = tags;
        ev.meta.title = songTitle(tags, ev.meta.subsong) ?? ev.meta.title;
      }
      this.meta[ev.deck] = ev.meta;
      const source = pending.source;
      if (source && !ev.meta.capabilities.instantSeek) {
        // Only emulated seeks reopen the file. Keep an owned copy so caller buffers may be reused.
        this.sources[ev.deck] = {
          ...source, data: source.data.slice(0), companions: source.companions && cloneCompanions(source.companions),
        };
      }
      pending.resolve(ev.meta);
      this.pendingLoads.delete(ev.id);
    }
    if (ev.type === 'error') {
      if (ev.id !== undefined) {
        if (this.pendingLoads.get(ev.id)?.deck !== ev.deck) return;
        // The caller (Player) reports it with its own context.
        this.meta[ev.deck] = null;
        if (this.streamed[ev.deck]?.id === ev.id) this.streamed[ev.deck] = null;
        if (this.sources[ev.deck]?.id === ev.id) this.dropSource(ev.deck);
        this.rejectPendingLoad(ev.id, AppError.fromInfo(ev.error));
      } else if (ev.error.where !== 'worklet.init') {
        const where = ev.error.where;
        if (where === 'worklet.process' || where === 'worklet.adopt') {
          // A recovery can already be opening another track when the fault reaches the page.
          const loadId = ev.error.details.loadId;
          if (typeof loadId === 'number') {
            if (this.sources[ev.deck]?.id === loadId) this.dropSource(ev.deck);
            if (this.streamed[ev.deck]?.id === loadId) {
              this.streamed[ev.deck] = null;
              this.expireUnusedStream(ev.deck);
            }
            if (this.latestLoad[ev.deck] !== loadId) return;
          }
        }
        const runtimeFault = where === 'mixer.processor' || where === 'mixer.stream' ||
          where === 'worklet.process' || where === 'worklet.adopt';
        if (runtimeFault && this.playbackFault) {
          this.playbackFault(ev);
        } else {
          const alternative = where === 'worklet.analyze' ? 'fixed exit cue'
            : where === 'worklet.measureLoudness' ? 'live measurement' : undefined;
          reportError(AppError.fromInfo(ev.error), where, alternative ? { alternative } : {}, alternative ? 'recovered' : 'failed');
        }
      }
    }
    for (const fn of this.listeners) fn(ev);
  }
}

function emptyState(): DeckState {
  return { playing: false, loaded: false, info: null, tempoFactor: 1, loopPattern: false, loopOrder: -1 };
}
