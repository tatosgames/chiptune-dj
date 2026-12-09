import { Mixer } from '../audio/mixer';
import { resetOutputLatency } from '../audio/output-stats';
import { DEFAULT_AUTODJ, Player, type Track } from '../dj/player';
import { loadBenchmarkFixtures } from './fixtures';
import { benchmarkProgress } from './progress';
import { benchmarkArtifacts, BenchmarkTelemetry, makeBenchmarkReport, uploadBenchmarkArtifacts,
  readJsHeap, type BenchmarkCase } from './report';

type Hint = 'playback' | 'interactive';
type Phase = 'Steady playback' | 'Crossfade';
const STEADY_MS = 5000;
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const msSince = (start: number) => Math.round(performance.now() - start);

function pairsFrom(params: URLSearchParams): number {
  const count = Number(params.get('pairs'));
  return Number.isInteger(count) && count >= 1 && count <= 5 ? count : 3;
}

async function until(signal: AbortSignal, predicate: () => boolean, timeoutMs: number, message: string) {
  const start = performance.now();
  while (true) {
    signal.throwIfAborted();
    if (predicate()) return;
    if (msSince(start) >= timeoutMs) throw new Error(message);
    await wait(40);
  }
}

async function beforeTimeout<T>(promise: Promise<T>, signal: AbortSignal, timeoutMs: number, message: string): Promise<T> {
  const timer = AbortSignal.timeout(timeoutMs);
  const gate = AbortSignal.any([signal, timer]);
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.aborted ? signal.reason : new Error(message));
    promise.then(resolve, reject).finally(() => gate.removeEventListener('abort', abort));
    if (gate.aborted) abort();
    else gate.addEventListener('abort', abort, { once: true });
  });
}

async function prepareTracks(): Promise<[Track, Track]> {
  const { samples } = await loadBenchmarkFixtures();
  const xm = samples.find(({ format }) => format === 'XM');
  const vgm = samples.find(({ profile }) => profile === 'mega-drive');
  if (!xm || !vgm) throw new Error('The playback and crossfade fixtures are missing.');
  const preload = async ({ track }: typeof xm): Promise<Track> => {
    const [data, companions] = await Promise.all([track.getData(), track.getCompanions?.()]);
    return { ...track, getData: async () => data, getCompanions: companions ? async () => companions : undefined };
  };
  return Promise.all([preload(xm), preload(vgm)]);
}

function median(values: (number | null)[]): number | null {
  const ordered = values.filter((value): value is number => value !== null).sort((a, b) => a - b);
  const mid = Math.floor(ordered.length / 2);
  if (!ordered.length) return null;
  return ordered.length % 2 ? ordered[mid] : (ordered[mid - 1] + ordered[mid]) / 2;
}

export function mountLatencyAB(app: HTMLElement, params: URLSearchParams): void {
  const section = document.createElement('section');
  section.className = 'benchmark-panel';
  const title = document.createElement('h2');
  title.textContent = 'Output latency A/B';
  const status = document.createElement('p');
  status.setAttribute('role', 'status');
  const actions = document.createElement('div');
  const progress = benchmarkProgress();
  actions.className = 'row';
  const start = document.createElement('button');
  start.textContent = 'Start audio';
  start.setAttribute('aria-label', 'Start audio');
  const stop = document.createElement('button');
  stop.textContent = 'Stop';
  stop.hidden = true;
  actions.append(start, stop);
  section.append(title, status, progress.element, actions);
  app.append(section);

  const pairs = pairsFrom(params);
  const controller = new AbortController();
  const { signal } = controller;
  status.textContent = `${pairs} paired trials · Playback and Interactive`;
  stop.onclick = () => controller.abort(new Error('Stopped by the user.'));
  start.onclick = async () => {
    start.disabled = true;
    stop.hidden = false;
    const cases: BenchmarkCase[] = [];
    const suiteStart = performance.now();
    const order: Hint[][] = Array.from({ length: pairs }, (_, i) =>
      i % 2 ? ['interactive', 'playback'] : ['playback', 'interactive']);
    const memoryCycles: {
      pair: number; hint: Hint; offsetMs: number; state: AudioContextState;
      beforeOpen: ReturnType<typeof readJsHeap>; beforeClose: ReturnType<typeof readJsHeap>; afterClose: ReturnType<typeof readJsHeap>;
    }[] = [];
    progress.start(pairs * 2);
    let reportTelemetry: BenchmarkTelemetry | undefined;
    let tracks: [Track, Track] | undefined;
    let fixturePreparationMs: number | undefined;
    let lock: WakeLockSentinel | undefined;
    let finished = false;
    const stopWhenHidden = () => {
      if (document.hidden) controller.abort(new Error('A/B stopped because the page went to the background.'));
    };
    document.addEventListener('visibilitychange', stopWhenHidden);
    void navigator.wakeLock?.request('screen').then((result) => {
      if (finished) void result.release();
      else lock = result;
    }).catch(() => {});

    try {
      for (const [index, hints] of order.entries()) {
        for (const hint of hints) {
          signal.throwIfAborted();
          const label = `Pair ${index + 1} of ${pairs} · ${hint}`;
          status.textContent = label;
          const beforeOpen = readJsHeap();
          const mixer = new Mixer(hint);
          const telemetry = new BenchmarkTelemetry(mixer);
          reportTelemetry ??= telemetry;
          const player = new Player(mixer, false);
          const data: Record<string, unknown> = { pair: index + 1, requestedHint: hint };
          let initialized = false;
          const phase = async (name: Phase, work: () => Promise<void>): Promise<void> => {
            status.textContent = `${label} · ${name}`;
            const reset = resetOutputLatency(mixer.ctx);
            const cursor = telemetry.begin();
            const offsetMs = msSince(suiteStart);
            await work();
            const metrics = { ...telemetry.measure(cursor), offsetMs };
            const { baseLatencyMs, outputLatencyMs, sampleRate } = telemetry.environment;
            cases.push({ name: `${label} · ${name}`, status: 'pass', metrics,
              measurement: name === 'Steady playback' ? 'steady playback' : 'scenario',
              data: { ...data, phase: name, latencyReset: reset, baseLatencyMs, outputLatencyMs, sampleRate } });
          };
          try {
            // Resume the first fresh context while handling Start audio for mobile autoplay policies.
            const unlockStart = performance.now();
            await beforeTimeout(mixer.unlock(), signal, 5000,
              `Audio could not be unlocked for ${hint}. This browser may require activation for each fresh context.`);
            data.unlockMs = msSince(unlockStart);
            await beforeTimeout(mixer.init(), signal, 30_000, 'Audio initialization timed out.');
            initialized = true;
            telemetry.start({ recording: false });
            const preparation = performance.now();
            if (!tracks) {
              tracks = await beforeTimeout(prepareTracks(), signal, 30_000, 'Test fixture loading timed out.');
              fixturePreparationMs = msSince(preparation);
            }
            const [from, to] = tracks;
            player.settings = { ...DEFAULT_AUTODJ, transition: 'fade', fadePatterns: 1 };
            player.setPlaylist([from, to]);
            const loadStart = performance.now();
            await beforeTimeout(player.playIndex(0), signal, 30_000, 'Track loading timed out.');
            if (player.error) throw new Error(player.error);
            data.loadedMs = msSince(loadStart);
            await until(signal, () => player.playing && telemetry.outputPeak() >= 0.001, 7000, 'No audible mixer signal.');
            data.firstMixerSignalMs = msSince(loadStart);
            data.fromPath = mixer.playbackPath(player.active);
            await phase('Steady playback', async () => {
              const start = performance.now();
              await until(signal, () => msSince(start) >= STEADY_MS, STEADY_MS + 1000, 'Playback window timed out.');
              if (!player.playing || player.track?.id !== from.id) throw new Error('The source stopped during playback.');
            });
            const preloadStart = performance.now();
            player.setAutoDj(true);
            await until(signal, () => player.nextReady, 30_000, 'The incoming deck could not preload.');
            data.preloadMs = msSince(preloadStart);
            data.toPath = mixer.playbackPath(player.idle);
            const mixRequest = performance.now();
            player.startMix('beat');
            await until(signal, () => player.mix?.phase === 'fading', 10_000, 'The scheduled crossfade did not start.');
            data.waitForCrossfadeMs = msSince(mixRequest);
            await phase('Crossfade', async () => {
              await until(signal, () => player.playing && player.track?.id === to.id && !player.mix,
                20_000, 'The crossfade did not complete.');
            });
          } catch (error) {
            cases.push({ name: label, status: 'fail', data, detail: error instanceof Error ? error.message : String(error) });
            if (signal.aborted || !initialized || !tracks) throw error;
          } finally {
            try {
              if (initialized) player.stop();
              await telemetry.stop();
            } finally {
              const beforeClose = readJsHeap();
              await mixer.close();
              memoryCycles.push({ pair: index + 1, hint, offsetMs: msSince(suiteStart), state: mixer.ctx.state,
                beforeOpen, beforeClose, afterClose: readJsHeap() });
            }
          }
          progress.complete();
        }
      }
    } catch (error) {
      cases.push({ name: 'A/B stopped', status: 'fail', detail: error instanceof Error ? error.message : String(error) });
    } finally {
      finished = true;
      progress.stop();
      document.removeEventListener('visibilitychange', stopWhenHidden);
      void lock?.release().catch(() => {});
      stop.hidden = true;
    }

    if (!reportTelemetry) {
      status.textContent = cases.at(-1)?.detail ?? 'Audio initialization failed.';
      return;
    }
    const comparison = ['Steady playback', 'Crossfade'].map((phase) => {
      const byHint = (hint: Hint) => cases.filter((item) => item.status === 'pass' && item.metrics &&
        item.data?.phase === phase && item.data.requestedHint === hint);
      const summarize = (trials: BenchmarkCase[]) => {
        const metrics = trials.flatMap(({ metrics }) => metrics ? [metrics] : []);
        return {
          trials: metrics.length,
          medianBrowserLatencyMs: median(trials.map(({ data, metrics }) =>
            data?.latencyReset === true ? metrics?.output.latencyMs ?? null : null)),
          dropouts: metrics.some(({ output }) => output.dropouts !== null)
            ? metrics.reduce((sum, { output }) => sum + (output.dropouts ?? 0), 0) : null,
          measuredMs: metrics.reduce((sum, item) => sum + item.durationMs, 0),
          overBudget: metrics.some(({ worklet }) => worklet)
            ? metrics.reduce((sum, { worklet }) => sum + (worklet?.overBudget ?? 0), 0) : null,
          ringDryMs: metrics.some(({ worklet }) => worklet?.starvedMs != null)
            ? metrics.reduce((sum, { worklet }) => sum + (worklet?.starvedMs ?? 0), 0) : null,
        };
      };
      const playback = byHint('playback');
      const interactive = byHint('interactive');
      const differences = playback.flatMap((first) => {
        if (first.data?.latencyReset !== true) return [];
        const second = interactive.find(({ data }) => data?.latencyReset === true &&
          data.pair === first.data?.pair && data.sampleRate === first.data?.sampleRate);
        const a = first.metrics?.output;
        const b = second?.metrics?.output;
        return a?.latencyMs != null && b?.latencyMs != null && a.source === b.source ? [b.latencyMs - a.latencyMs] : [];
      });
      return {
        phase, playback: summarize(playback), interactive: summarize(interactive),
        comparablePairs: differences.length,
        medianPairedInteractiveMinusPlaybackMs: median(differences),
      };
    });
    const report = makeBenchmarkReport(reportTelemetry, {
      cases, coverage: { suite: 'latency-ab', pairs, order, fixturePreparationMs, comparison, memoryCycles },
      notes: [
        'Each trial starts a fresh audio context. The same prefetched bytes are used throughout.',
        'Latency hints are requested browser settings. Output statistics and first mixer signal do not measure physical tap-to-sound latency.',
        'A/B runs without recording to keep recorder overhead out of the comparison.',
        'Each memory sample after closing is immediate. The browser may reclaim JavaScript memory later.',
      ],
    });
    if (report.status === 'pass' && comparison.some(({ comparablePairs }) => comparablePairs < pairs)) {
      report.status = 'incomplete';
      report.notes.push('Some pairs lack phase-specific latency statistics from the same API and sample rate.');
    }
    const artifacts = benchmarkArtifacts(report);
    status.textContent = `A/B ${report.status} · ${report.passCount} passed · ${report.failureCount} failed`;
    for (const { name, blob } of artifacts) {
      const link = document.createElement('a');
      link.href = URL.createObjectURL(blob);
      link.download = name;
      link.textContent = name;
      actions.append(link);
    }
    try {
      for (const result of await uploadBenchmarkArtifacts(artifacts, params)) {
        if (result.status === 'failed') status.textContent += ` · ${result.name} export failed (${result.error})`;
      }
    } catch (error) {
      status.textContent += ` · Export failed (${error instanceof Error ? error.message : String(error)})`;
    }
  };
}
