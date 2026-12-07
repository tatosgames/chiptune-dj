import type { Track } from '../dj/player';
import { AppError } from '../errors';
import { Mixer } from './mixer';

type PreviewMixer = Pick<Mixer, 'init' | 'unlock' | 'on' | 'send' | 'load'> & {
  ctx: Pick<AudioContext, 'state' | 'suspend' | 'close'>;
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
  private engine: PreviewEngine | null = null;
  private stopping: Promise<void> | null = null;

  constructor(
    private main: Pick<Mixer, 'suspendForPreview' | 'resumeFromPreview'>,
    private onChange: () => void,
    private onError: (error: unknown) => void,
    private createMixer: () => PreviewMixer = () => new Mixer(),
  ) {}

  async play(track: Track): Promise<void> {
    const revision = ++this.revision;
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
      const [data, companions] = await Promise.all([
        track.getData(), track.getCompanions?.(), mainPaused, previewUnlocked, engine.ready,
      ]);
      if (revision !== this.revision) return;
      await engine.mixer.load(0, data, track.name, { ext: track.ext, companions });
      if (revision !== this.revision) return;
      engine.mixer.send({ type: 'play', deck: 0 });
      this.loading = false;
      this.onChange();
    } catch (error) {
      if (revision === this.revision) await this.fail(error);
    }
  }

  stop(): Promise<void> {
    if (!this.busy) return Promise.resolve();
    if (this.id === null && this.stopping) return this.stopping;
    const revision = ++this.revision;
    this.id = null;
    this.loading = false;
    this.onChange();
    const stopping = this.finishStop(revision).finally(() => {
      if (this.stopping === stopping) this.stopping = null;
    });
    this.stopping = stopping;
    return stopping;
  }

  private initEngine(): PreviewEngine {
    const mixer = this.createMixer();
    const engine: PreviewEngine = {
      mixer,
      initialized: false,
      ready: mixer.init().then(() => { engine.initialized = true; }),
    };
    mixer.on((event) => {
      if (this.engine !== engine || this.id === null) return;
      if (event.type === 'ended' && event.deck === 0 && !this.loading) void this.stop();
      if (event.type === 'error' && event.id === undefined && event.error.code === 'AUDIO_PROCESSOR_CRASHED') {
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
    await engine.mixer.ctx.close().catch(this.onError);
  }
}
