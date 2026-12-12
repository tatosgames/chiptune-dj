import type { Track } from '../dj/player';
import { audioAnalysis, rememberAudioAnalysis } from '../dj/analysis-cache';
import { deckBpm } from '../dj/tempo';
import { onGrid } from './deck-engine';
import type { ModuleMeta } from './xmp-engine';
import { AppError } from '../errors';
import { Mixer } from './mixer';
import { readTrackAudio } from './track-audio';

type PreviewMixer = Pick<Mixer, 'init' | 'unlock' | 'on' | 'send' | 'load' | 'close'> & Partial<Pick<Mixer, 'onPlaybackFault'>> & {
  ctx: Pick<AudioContext, 'state' | 'suspend'>;
};

interface PreviewEngine {
  mixer: PreviewMixer;
  ready: Promise<void>;
  initialized: boolean;
}

/** An independent context lets the full main mix pause without unloading either deck. */
export class LibraryPreview {
  id: string | null = null;
  loading = false;
  busy = false;
  private revision = 0;
  private preparation: AbortController | null = null;
  private engine: PreviewEngine | null = null;
  private stopping: Promise<void> | null = null;
  private disposed = false;

  constructor(
    private main: Pick<Mixer, 'suspendForPreview' | 'resumeFromPreview'> & Partial<Pick<Mixer, 'analyzeAudio' | 'cancelAudioAnalysis'>>,
    private onChange: () => void,
    private onError: (error: unknown) => void,
    private createMixer: () => PreviewMixer = () => new Mixer(),
    /** A previewed track's tempo and key, once known: from its notes, or measured from its audio (console formats). */
    private onMeasured: (id: string, found: { bpm?: number; key?: number }) => void = () => {},
  ) {}

  /** The previewed track whose tempo is still to be read from its first state report (trackers and MIDI). */
  private pendingTempo: { id: string; meta: ModuleMeta } | null = null;

  async play(track: Track): Promise<void> {
    if (this.disposed) return;
    const revision = ++this.revision;
    this.preparation?.abort();
    const preparation = this.preparation = new AbortController();
    this.main.cancelAudioAnalysis?.('preview');
    this.busy = true;
    this.loading = true;
    this.id = track.id;
    this.onChange();

    try {
      const engine = this.engine ?? this.initEngine();
      if (engine.initialized) engine.mixer.send({ type: 'pause', deck: 0 });
      // Request both context changes in the original touch/click, before any fetch finishes.
      const mainPaused = this.main.suspendForPreview();
      const previewUnlocked = engine.mixer.unlock();
      const [{ data, companions }] = await Promise.all([
        readTrackAudio(track, 'high', preparation.signal),
        mainPaused, previewUnlocked, engine.ready,
      ]);
      if (revision !== this.revision) return;
      const meta = await engine.mixer.load(0, data, track.name, { ext: track.ext, companions });
      if (revision !== this.revision) return;
      engine.mixer.send({ type: 'play', deck: 0 });
      this.measure(track, meta, data, companions);
      this.loading = false;
      if ((meta.subsongs ?? 1) <= 1 && Number.isFinite(meta.durationMs) && meta.durationMs > 0) {
        track.onDuration?.(meta.durationMs);
      }
      this.onChange();
    } catch (error) {
      if (revision === this.revision) await this.fail(error);
    } finally {
      if (this.preparation === preparation) this.preparation = null;
    }
  }

  /**
   * Reports the tempo and key of a previewed track: trackers and MIDI give them on loading and in their first state
   * report; console tracks are measured from their audio in the background (the analysis is kept for the decks).
   */
  private measure(track: Track, meta: ModuleMeta, data: ArrayBuffer, companions?: Record<string, ArrayBuffer>): void {
    if (onGrid(meta)) {
      this.pendingTempo = { id: track.id, meta };
      return;
    }
    const known = audioAnalysis(track.id);
    const measured = known ? Promise.resolve(known) : this.main.analyzeAudio?.(data, track.ext, companions);
    void measured?.then((analysis) => {
      if (this.disposed || !analysis) return;
      if (!known) rememberAudioAnalysis(track.id, analysis);
      this.onMeasured(track.id, { bpm: analysis.beat && Math.round(analysis.beat.bpm * 10) / 10, key: analysis.key?.key });
    });
  }

  stop(): Promise<void> {
    if (!this.busy) return Promise.resolve();
    if (this.id === null && this.stopping) return this.stopping;
    this.main.cancelAudioAnalysis?.('preview');
    const revision = ++this.revision;
    this.preparation?.abort();
    this.id = null;
    this.loading = false;
    this.onChange();
    const stopping = this.finishStop(revision).finally(() => {
      if (this.stopping === stopping) this.stopping = null;
    });
    this.stopping = stopping;
    return stopping;
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    ++this.revision;
    this.preparation?.abort();
    this.preparation = null;
    this.main.cancelAudioAnalysis?.('preview');
    const resumeMain = this.busy;
    this.id = null;
    this.loading = this.busy = false;
    if (this.engine) await this.discard(this.engine);
    if (resumeMain) await this.main.resumeFromPreview().catch(this.onError);
  }

  private initEngine(): PreviewEngine {
    const mixer = this.createMixer();
    const engine: PreviewEngine = {
      mixer,
      initialized: false,
      ready: mixer.init().then(() => { engine.initialized = true; }),
    };
    mixer.onPlaybackFault?.(({ error }) => {
      if (this.engine === engine && this.id !== null) void this.fail(AppError.fromInfo(error), true);
    });
    mixer.on((event) => {
      if (this.engine !== engine || this.id === null) return;
      if (event.type === 'ended' && event.deck === 0 && !this.loading) void this.stop();
      const pending = this.pendingTempo;
      if (event.type === 'state' && event.deck === 0 && pending?.id === this.id && event.state.info) {
        this.pendingTempo = null;
        const bpm = deckBpm(pending.meta, event.state.info, 1);
        this.onMeasured(pending.id, { bpm: bpm > 0 ? Math.round(bpm * 10) / 10 : undefined, key: pending.meta.analysis?.key?.key });
      }
      if (!mixer.onPlaybackFault && event.type === 'error' && event.id === undefined && event.error.code === 'AUDIO_PROCESSOR_CRASHED') {
        void this.fail(AppError.fromInfo(event.error), true);
      }
    });
    this.engine = engine;
    return engine;
  }

  private async finishStop(revision: number): Promise<void> {
    const engine = this.engine;
    try {
      if (engine?.initialized) engine.mixer.send({ type: 'unload', deck: 0 });
      if (engine && engine.mixer.ctx.state !== 'closed') await engine.mixer.ctx.suspend();
    } catch (error) {
      if (revision === this.revision) {
        if (engine) await this.discard(engine);
        this.onError(error);
      }
    }
    if (revision !== this.revision) return;
    try {
      await this.main.resumeFromPreview();
    } catch (error) {
      if (revision === this.revision) this.onError(error);
    } finally {
      if (revision === this.revision) {
        this.busy = false;
        this.onChange();
      }
    }
  }

  private async fail(error: unknown, fatal = false): Promise<void> {
    const engine = this.engine;
    this.onError(error);
    if (engine && (fatal || !engine.initialized)) void this.discard(engine);
    await this.stop();
  }

  private async discard(engine: PreviewEngine): Promise<void> {
    if (this.engine !== engine) return;
    this.engine = null;
    this.pendingTempo = null;
    await engine.mixer.close().catch(this.onError);
  }
}
