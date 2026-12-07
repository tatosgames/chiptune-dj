import workletUrl from './dj-worklet.ts?worker&url';
import type { DeckId, DeckState, MixerCommand, MixerEvent } from './protocol';
import type { ModuleMeta } from './xmp-engine';
import { crossfadeGains } from '../dj/tempo';
import { AppError, toErrorInfo } from '../errors';
import { reportError } from '../error-center';

type Listener = (ev: MixerEvent) => void;

/**
 * Owns the AudioContext and the audio graph:
 * worklet (deck A, deck B) -> per-deck gain -> master gain -> limiter -> analyser -> speakers.
 */
export class Mixer {
  readonly ctx: AudioContext;
  readonly analyser: AnalyserNode;
  private node: AudioWorkletNode | null = null;
  private deckGain: [GainNode, GainNode];
  private master: GainNode;
  private listeners = new Set<Listener>();
  readonly state: [DeckState, DeckState] = [emptyState(), emptyState()];
  readonly meta: [ModuleMeta | null, ModuleMeta | null] = [null, null];
  private loadSeq = 0;
  private pendingLoads = new Map<number, { resolve: (m: ModuleMeta) => void; reject: (e: Error) => void }>();
  private previewPause: { ready: Promise<void>; resume: boolean; revision: number } | null = null;
  private previewResumePending = false;

  constructor() {
    this.ctx = new AudioContext({ latencyHint: 'playback' });
    this.deckGain = [this.ctx.createGain(), this.ctx.createGain()];
    this.master = this.ctx.createGain();
    const limiter = this.ctx.createDynamicsCompressor();
    limiter.threshold.value = -3;
    limiter.knee.value = 0;
    limiter.ratio.value = 20;
    limiter.attack.value = 0.002;
    limiter.release.value = 0.1;
    this.analyser = this.ctx.createAnalyser();
    this.analyser.fftSize = 2048;
    this.deckGain[0].connect(this.master);
    this.deckGain[1].connect(this.master);
    this.master.connect(limiter).connect(this.analyser).connect(this.ctx.destination);
    this.deckGain[1].gain.value = 0;
  }

  async init(): Promise<void> {
    const [wasm] = await Promise.all([
      WebAssembly.compileStreaming(fetch(`${import.meta.env.BASE_URL}xmp.wasm`)),
      this.ctx.audioWorklet.addModule(workletUrl),
    ]);
    this.node = new AudioWorkletNode(this.ctx, 'dj-mixer', {
      numberOfInputs: 0,
      numberOfOutputs: 2,
      outputChannelCount: [2, 2],
      processorOptions: { module: wasm },
    });
    this.node.connect(this.deckGain[0], 0);
    this.node.connect(this.deckGain[1], 1);
    await new Promise<void>((resolve, reject) => {
      this.node!.onprocessorerror = (cause) => {
        const error = new AppError('AUDIO_PROCESSOR_CRASHED', 'The audio processor crashed; reload the page', { cause });
        for (const load of this.pendingLoads.values()) load.reject(error);
        this.pendingLoads.clear();
        this.onEvent({ type: 'error', deck: 0, error: toErrorInfo(error, 'mixer.processor') });
        reject(error);
      };
      this.node!.port.onmessage = (e: MessageEvent<MixerEvent>) => {
        if (e.data.type === 'ready') resolve();
        else if (e.data.type === 'error' && e.data.error.where === 'worklet.init') reject(AppError.fromInfo(e.data.error));
        this.onEvent(e.data);
      };
    });
    await this.loadSoundFont(`${import.meta.env.BASE_URL}soundfont/GXSCC_gm_033.sf2`);
  }

  /** Sends a SoundFont to the worklet; MIDI files loaded afterwards use it. */
  async loadSoundFont(url: string): Promise<void> {
    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
      const data = await res.arrayBuffer();
      this.node!.port.postMessage({ type: 'soundfont', deck: 0, data }, [data]);
    } catch (err) {
      reportError(new AppError('SOUNDFONT_MISSING', 'The SoundFont could not be downloaded; MIDI files will not play', { cause: err, details: { url } }), 'mixer.loadSoundFont');
    }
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

  send(cmd: MixerCommand): void {
    if (!this.node) throw new Error('Mixer not initialised');
    this.node.port.postMessage(cmd, cmd.type === 'load' ? [cmd.data] : []);
  }

  /** Loads bytes on a deck; resolves with the module metadata or rejects if libxmp refuses the file. */
  load(deck: DeckId, data: ArrayBuffer, name?: string): Promise<ModuleMeta> {
    const id = ++this.loadSeq;
    return new Promise((resolve, reject) => {
      this.pendingLoads.set(id, { resolve, reject });
      try {
        this.send({ type: 'load', deck, id, data: data.slice(0), name });
      } catch (error) {
        this.pendingLoads.delete(id);
        reject(error);
      }
    });
  }

  /** Cancels any automation and sets a deck's gain at once. */
  setDeckGain(deck: DeckId, value: number): void {
    const g = this.deckGain[deck].gain;
    g.cancelScheduledValues(this.ctx.currentTime);
    g.setValueAtTime(value, this.ctx.currentTime);
  }

  /** Schedules an equal-power crossfade and returns its end in AudioContext seconds. */
  crossfade(from: DeckId, to: DeckId, startTime: number, seconds: number): number {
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
    return start + dur;
  }

  setMasterVolume(v: number): void {
    this.master.gain.setTargetAtTime(v, this.ctx.currentTime, 0.02);
  }

  private onEvent(ev: MixerEvent) {
    if (ev.type === 'state') this.state[ev.deck] = ev.state;
    if (ev.type === 'loaded') {
      this.meta[ev.deck] = ev.meta;
      this.pendingLoads.get(ev.id)?.resolve(ev.meta);
      this.pendingLoads.delete(ev.id);
    }
    if (ev.type === 'error') {
      const pending = ev.id !== undefined ? this.pendingLoads.get(ev.id) : undefined;
      if (pending) {
        // The caller (Player) reports it with its own context.
        this.meta[ev.deck] = null;
        pending.reject(AppError.fromInfo(ev.error));
        this.pendingLoads.delete(ev.id!);
      } else if (ev.error.where !== 'worklet.init') {
        reportError(AppError.fromInfo(ev.error), ev.error.where);
      }
    }
    for (const fn of this.listeners) fn(ev);
  }
}

function emptyState(): DeckState {
  return { playing: false, loaded: false, info: null, tempoFactor: 1, loopPattern: false, loopOrder: -1 };
}
