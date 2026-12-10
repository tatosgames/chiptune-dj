import { capabilitiesOf } from '../audio/deck-engine';
import type { Mixer } from '../audio/mixer';
import { streamingAvailable } from '../audio/stream-ring';
import { DEFAULT_AUTODJ, type Player, type Track } from '../dj/player';
import { Library } from '../library/library';
import type { Visualizer } from '../ui/visualizer';
import { loadBenchmarkFixtures, observeArcadeFixture, type BenchmarkFixture } from './fixtures';
import { benchmarkProgress } from './progress';
import {
  benchmarkArtifacts, BenchmarkTelemetry, makeBenchmarkReport, uploadBenchmarkArtifacts,
  type BenchmarkCase, type PhaseMetrics,
} from './report';

interface BenchmarkView {
  app: HTMLElement;
  gate: HTMLElement;
  startBtn: HTMLButtonElement;
  player: Player;
  mixer: Mixer;
  visualizer: Visualizer;
  params: URLSearchParams;
}

type CaseWork = (data: Record<string, unknown>) => Promise<PhaseMetrics | void>;

const AUDIBLE_PEAK = 0.001;
const PLAYER_TIMEOUT = 30_000;
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const elapsed = (start: number) => Math.round(performance.now() - start);

function assert(condition: unknown, detail: string): asserts condition {
  if (!condition) throw new Error(detail);
}

async function until(check: () => boolean, signal: AbortSignal, detail: string, ms = PLAYER_TIMEOUT) {
  const start = performance.now();
  do {
    signal.throwIfAborted();
    if (check()) return;
    await delay(50);
  } while (elapsed(start) < ms);
  throw new Error(detail);
}

// Keep a failed load or seek from holding the report open forever.
async function bounded<T>(work: Promise<T>, signal: AbortSignal, detail: string): Promise<T> {
  signal.throwIfAborted();
  let timeout: ReturnType<typeof setTimeout>;
  let onAbort: () => void;
  const limit = new Promise<never>((_, reject) => {
    timeout = setTimeout(() => reject(new Error(detail)), PLAYER_TIMEOUT);
    onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([work, limit]);
  } finally {
    clearTimeout(timeout!);
    signal.removeEventListener('abort', onAbort!);
  }
}

function controls(app: HTMLElement, titleText: string) {
  const panel = document.createElement('section');
  panel.className = 'benchmark-panel';
  const title = document.createElement('h2');
  title.textContent = titleText;
  const status = document.createElement('p');
  status.setAttribute('role', 'status');
  status.textContent = 'Waiting for audio';
  const progress = benchmarkProgress();
  const actions = document.createElement('div');
  actions.className = 'row';
  const stop = document.createElement('button');
  stop.type = 'button';
  stop.textContent = 'Stop';
  stop.disabled = true;
  actions.append(stop);
  if (titleText === 'Benchmark') {
    for (const [mode, label] of [['ab', 'Latency A/B'], ['arcade', 'Arcade load'], ['magic', 'Magic Mix with Auto DJ']]) {
      const link = document.createElement('a');
      link.href = `?benchmark=${mode}`;
      link.textContent = label;
      actions.append(link);
    }
  }
  panel.append(title, status, progress.element, actions);
  app.prepend(panel);
  return { panel, status, actions, stop, progress };
}

export function mountBenchmark(view: BenchmarkView): void {
  const { app, startBtn, gate, mixer, player, visualizer, params } = view;
  const mode = params.get('benchmark') === 'runner' ? params.get('suite') : params.get('benchmark');
  const arcadeOnly = mode === 'arcade';
  const magicOnly = mode === 'magic';
  const recordAudio = params.get('benchmarkRecord') !== '0';
  const ui = controls(app, magicOnly ? 'Magic Mix with Auto DJ' : arcadeOnly ? 'Arcade load benchmark' : 'Benchmark');
  const controller = new AbortController();
  const { signal } = controller;
  const telemetry = new BenchmarkTelemetry(mixer, visualizer);
  const cases: BenchmarkCase[] = [];
  const canvas = app.querySelector('canvas.visual')!;
  app.querySelector<HTMLElement>('.app')!.inert = true;
  ui.stop.onclick = () => controller.abort(new Error('Stopped by the user'));

  const audible = () => until(() => player.playing && telemetry.outputPeak() >= AUDIBLE_PEAK,
    signal, 'No audible signal from the mixer', 7000);
  const activeInfo = () => mixer.state[player.active].info;
  const pause = async () => {
    player.setAutoDj(false);
    if (player.playing || player.mix) {
      player.stop();
      await until(() => !player.playing, signal, 'Player did not pause', 3000);
    }
    // Let the analyser release samples left over from the previous case.
    await delay(120);
  };
  const start = async (track: Track, playlist = [track]) => {
    signal.throwIfAborted();
    player.setPlaylist(playlist);
    const startTime = performance.now();
    telemetry.diagnostic('track-load-start', track.name);
    await bounded(player.playIndex(player.playlist.findIndex(({ id }) => id === track.id)),
      signal, 'Track loading timed out');
    assert(!player.error, player.error ?? '');
    assert(player.track?.id === track.id, 'Player did not load the requested track');
    const loadMs = elapsed(startTime);
    await audible();
    telemetry.diagnostic('first-mixer-signal', track.name);
    return { loadMs, firstAudioMs: elapsed(startTime) };
  };

  const startArcade = async (fixture: BenchmarkFixture, data: Record<string, unknown>) => {
    const track = observeArcadeFixture(fixture, (timing) => { data.arcadeAsset = timing; });
    const unsubscribe = mixer.observeArcadeLoad((timing) => { data.arcadeDecode = timing; });
    try {
      Object.assign(data, await start(track));
      assert(data.arcadeAsset && data.arcadeDecode, 'Arcade load timings are unavailable');
    } finally {
      unsubscribe();
    }
  };

  const runCase = async (
    name: string, work: CaseWork, data: Record<string, unknown> = {},
  ) => {
    signal.throwIfAborted();
    ui.status.textContent = name;
    let cursor: ReturnType<BenchmarkTelemetry['begin']> | undefined;
    try {
      await pause();
      cursor = telemetry.begin();
      telemetry.mark(name);
      telemetry.diagnostic('case-start', name, true);
      const playback = await work(data);
      cases.push({ name, status: 'pass', data, metrics: playback ?? telemetry.measure(cursor),
        measurement: playback ? 'steady playback' : 'scenario' });
    } catch (error) {
      if (signal.aborted) throw error;
      cases.push({ name, status: 'fail', data, metrics: cursor && telemetry.measure(cursor),
        detail: error instanceof Error ? error.message : String(error) });
      player.setAutoDj(false);
      player.stop();
    }
    telemetry.diagnostic('case-end', name, true);
    ui.progress.complete();
  };

  const seek = async (data: Record<string, unknown>, crossfade: boolean) => {
    const meta = mixer.meta[player.active];
    assert(meta, 'Decoder did not report track metadata');
    const capabilities = capabilitiesOf(meta);
    if (!capabilities.seek || meta.length < 2) {
      data.seek = 'not applicable';
      return;
    }
    // Fixture loops can use extreme tempos. Test their positions paused and use a representative track for the live crossfade.
    if (!crossfade && capabilities.grid) await pause();
    const target = Math.min(meta.length - 1, capabilities.grid ? 3 : 1);
    const before = activeInfo()?.pos;
    const beforeMs = activeInfo()?.timeMs ?? 0;
    const order = before === target ? 0 : target;
    const started = performance.now();
    const deck = crossfade ? player.idle : player.active;
    const observed = new Set<number>();
    let landedMs: number | undefined;
    const unsubscribe = mixer.on((event) => {
      if (event.type !== 'state' || event.deck !== deck || !event.state.playing || !event.state.info) return;
      observed.add(event.state.info.pos);
      const wallMs = elapsed(started);
      const jumped = capabilities.grid || Math.abs(event.state.info.timeMs - beforeMs - wallMs) > 400;
      if (event.state.info.pos === order && jumped) landedMs ??= wallMs;
    });
    try {
      telemetry.diagnostic('seek-start', crossfade ? 'crossfade' : 'order');
      await bounded(player.seek(order, 0), signal, 'Seek command timed out');
      if (!crossfade && capabilities.grid) player.togglePlay();
      await until(() => landedMs !== undefined, signal, 'Seek did not reach the requested position', 8000);
      if (crossfade) await until(() => !player.mix, signal, 'Seek crossfade did not complete', 10_000);
    } finally {
      unsubscribe();
      data.seek = { order, elapsedMs: landedMs ?? null, observedOrders: [...observed],
        mode: crossfade ? 'crossfade' : capabilities.grid ? 'paused' : 'live' };
    }
  };

  const sample = async (fixture: BenchmarkFixture, data: Record<string, unknown>) => {
    if (fixture.profile === 'arcade') await startArcade(fixture, data);
    else Object.assign(data, await start(fixture.track));
    const meta = mixer.meta[player.active];
    assert(meta, 'Decoder did not report track metadata');
    const path = mixer.playbackPath(player.active);
    const expected = fixture.expectedRenderAhead && streamingAvailable() ? 'render-ahead' : 'worklet';
    Object.assign(data, { path, expected, decoderFormat: meta.format, channels: meta.channels, durationMs: meta.durationMs });
    assert(path === expected, `Expected ${expected}, used ${path}`);
    const playback = telemetry.begin();
    const deck = player.active;
    let ended = false;
    const unsubscribe = mixer.on((event) => {
      if (event.type === 'ended' && event.deck === deck) ended = true;
    });
    try {
      // Capture a full worklet window where the sample is long enough to supply one.
      await until(() => ended || !player.playing || elapsed(playback.wall) >= 2100, signal, 'Playback measurement timed out');
    } finally {
      unsubscribe();
    }
    const metrics = telemetry.measure(playback);
    if (ended || !player.playing) {
      data.endedDuringMeasurement = true;
      if (meta.durationMs > 0 && meta.durationMs <= 2100) {
        data.transportChecks = 'Fixture ended during the playback window';
        return metrics;
      }
      await pause();
      await start(fixture.track);
    }

    player.toggleLoop();
    await until(() => mixer.state[player.active].loopPattern, signal, 'Loop did not enable', 2500);
    player.toggleLoop();
    await until(() => !mixer.state[player.active].loopPattern, signal, 'Loop did not disable', 2500);
    data.loop = capabilitiesOf(meta).grid ? 'pattern on/off verified' : 'timed on/off verified';
    await seek(data, false);

    if (player.subsong.count > 1) {
      await pause();
      const started = performance.now();
      const index = (player.subsong.index + 1) % player.subsong.count;
      player.setSubsong(index);
      await until(() => player.subsong.index === index && player.playing, signal, 'Subsong did not start', 10_000);
      await audible();
      data.subsong = { index, elapsedMs: elapsed(started) };
    } else data.subsong = 'not applicable';
    return metrics;
  };

  const transition = async (from: BenchmarkFixture, to: BenchmarkFixture, data: Record<string, unknown>) => {
    Object.assign(data, await start(from.track, [from.track, to.track]));
    let fadingAt: number | undefined;
    const unsubscribe = player.onChange(() => {
      if (player.mix?.phase === 'fading') fadingAt ??= performance.now();
    });
    try {
      const queuedAt = performance.now();
      player.setAutoDj(true);
      await until(() => player.nextReady || !!player.mix, signal, 'Incoming deck could not preload');
      data.preloadMs = elapsed(queuedAt);
      data.fromPath = mixer.playbackPath(player.active);
      data.toPath = mixer.playbackPath(player.idle);
      const requested = performance.now();
      telemetry.diagnostic('mix-requested', to.track.name);
      if (!player.mix) player.startMix('beat');
      await until(() => fadingAt !== undefined, signal, 'Crossfade did not start', 15_000);
      data.startMixMs = Math.max(0, Math.round(fadingAt! - requested));
      await until(() => player.track?.id === to.track.id && !player.mix && player.playing,
        signal, 'Crossfade did not complete', 20_000);
      data.completedMs = elapsed(requested);
      await audible();
      await delay(1200);
    } finally {
      unsubscribe();
    }
  };

  const visual = async (fixture: BenchmarkFixture, data: Record<string, unknown>) => {
    await start(fixture.track);
    const marker = document.createElement('div');
    marker.style.minHeight = '100vh';
    marker.setAttribute('aria-hidden', 'true');
    app.append(marker);
    try {
      for (let cycle = 0; cycle < 3; cycle++) {
        marker.scrollIntoView({ block: 'end', behavior: 'instant' });
        await until(() => canvas.getBoundingClientRect().bottom <= 0, signal, 'Canvas did not leave the viewport', 1500);
        await delay(220);
        const hidden = telemetry.begin();
        await audible();
        await delay(1050);
        const offscreen = telemetry.measure(hidden);
        assert(offscreen.visualizer?.draws === 0, 'Canvas drew while outside the viewport');
        assert((offscreen.signalPeak ?? 0) >= AUDIBLE_PEAK, 'No audio while canvas was offscreen');
        canvas.scrollIntoView({ block: 'center', behavior: 'instant' });
        const previous = visualizer.drawCount;
        await until(() => visualizer.drawCount > previous, signal, 'Canvas did not resume drawing', 2000);
        const visible = telemetry.begin();
        await delay(1050);
        const resumed = telemetry.measure(visible);
        assert(resumed.visualizer, 'Canvas diagnostics are unavailable');
        const screenFrames = resumed.main.frames;
        data[`cycle${cycle + 1}`] = { offscreenDraws: offscreen.visualizer.draws, screenFrames,
          resumedDraws: resumed.visualizer.draws, offscreenSignalPeak: offscreen.signalPeak };
        assert(resumed.visualizer.draws > 0 && resumed.visualizer.draws <= screenFrames + 1,
          'Visible canvas drew more than once per screen frame or stopped drawing');
      }
    } finally {
      marker.remove();
      ui.panel.scrollIntoView({ block: 'start', behavior: 'instant' });
    }
  };

  const runSuite = async (coverage: Awaited<ReturnType<typeof loadBenchmarkFixtures>>) => {
    const probeOnline = params.get('benchmarkOnline') === '1';
    const probeLibrary = params.get('benchmarkLibrary') === '1';
    const tracker = coverage.samples.find(({ format }) => format === 'XM');
    const midi = coverage.samples.find(({ format }) => format === 'MIDI');
    const heavy = coverage.samples.find(({ profile }) => profile === 'mega-drive');
    const secondHeavy = coverage.samples.find(({ profile }) => profile === 'mega-drive-second');
    const scenarios: [name: string, work: CaseWork | undefined, missing: string][] = [
      ['Player · live seek crossfade', tracker && (async (data) => {
        Object.assign(data, await start(tracker.track));
        await seek(data, true);
      }), 'Tracker fixture missing'],
      ['Auto DJ · tracker to MIDI', tracker && midi && ((data) => transition(tracker, midi, data)), 'Transition fixtures missing'],
      ['Auto DJ · MIDI to Mega Drive', midi && heavy && ((data) => transition(midi, heavy, data)), 'Transition fixtures missing'],
      ['Auto DJ · two Mega Drive decks', heavy && secondHeavy && ((data) => transition(heavy, secondHeavy, data)), 'Transition fixtures missing'],
      ['Visualizer · scroll and resume', tracker && ((data) => visual(tracker, data)), 'Tracker fixture missing'],
    ];
    const skip = (name: string, detail: string) => {
      cases.push({ name, status: 'skip', detail });
      ui.progress.complete();
    };
    ui.progress.start(coverage.missingFormats.length + coverage.samples.length + scenarios.length + Number(probeOnline) + Number(probeLibrary));
    if (probeLibrary) {
      await runCase('Library · read imported track metadata', async (data) => {
        const started = performance.now();
        const files = await bounded(new Library().localTracks(), signal, 'Local library metadata read timed out');
        data.importedTracks = files.length;
        data.readMs = elapsed(started);
      });
    }
    for (const format of coverage.missingFormats) {
      const detail = format === 'DSM' ? 'The bundled libxmp has no DSIK DSMF decoder' : 'No verified fixture';
      skip(`${format} coverage`, detail);
    }
    for (const fixture of coverage.samples) {
      await runCase(`${fixture.format} · ${fixture.track.name}`, (data) => sample(fixture, data),
        { format: fixture.format, profile: fixture.profile, source: fixture.source });
    }
    for (const [name, work, missing] of scenarios) {
      if (work) await runCase(name, work);
      else skip(name, missing);
    }
    if (probeOnline) {
      await runCase('Online · Chiptune.app lookup, download and playback', (data) => onlineProbe(start, signal, data));
    }
  };

  const run = async (startError?: string) => {
    let coverage: Awaited<ReturnType<typeof loadBenchmarkFixtures>> | undefined;
    const notes: string[] = [];
    let wakeLock: WakeLockSentinel | undefined;
    let requestingWakeLock = false;
    let finished = false;
    const keepScreenOn = async () => {
      if (finished || requestingWakeLock || document.hidden || !navigator.wakeLock || (wakeLock && !wakeLock.released)) return;
      requestingWakeLock = true;
      try {
        const acquired = await navigator.wakeLock.request('screen');
        if (finished) await acquired.release();
        else wakeLock = acquired;
      } catch {
        // The benchmark can still run when the browser denies a wake lock.
      } finally {
        requestingWakeLock = false;
      }
    };
    try {
      if (startError) throw new Error(startError);
      ui.status.textContent = 'Preparing samples';
      document.addEventListener('visibilitychange', keepScreenOn);
      void keepScreenOn();
      telemetry.start({ recording: recordAudio, diagnostics: true });
      player.settings = { ...DEFAULT_AUTODJ, transition: 'fade', fadePatterns: 1 };
      player.setNormalize(true);
      const fixtureLibrary = new Library();
      coverage = await bounded(loadBenchmarkFixtures(fixtureLibrary), signal, 'Sample manifest timed out');
      assert(coverage.samples.length, 'No benchmark samples are available');
      if (magicOnly) {
        ui.progress.start(1);
        const { runMagicBenchmark } = await import('./magic-benchmark');
        notes.push('Magic Mix uses repeatable HTTP fixtures and a simulated 429. Playback and crossfades run on the device.');
        notes.push('Cache snapshots cover the four app audio caches. Logical bytes count every entry. Unique bytes count each ArrayBuffer object once per snapshot.');
        const fixtures = coverage.samples;
        coverage = undefined;
        await runCase('Magic Mix · 64 offline tracks while Auto DJ plays', (data) =>
          runMagicBenchmark({ player, library: fixtureLibrary, fixtures, start, signal, data, status: (text) => {
            if (ui.status.textContent !== text) ui.status.textContent = text;
          },
            progress: ui.progress.partial }));
      } else if (arcadeOnly) {
        ui.progress.start(2);
        const fixture = coverage.samples.find(({ profile }) => profile === 'arcade');
        assert(fixture, 'Arcade sample missing');
        coverage = { samples: [fixture], missingFormats: [] };
        notes.push('The first read can use HTTP or PWA cache. The same-page replay can also use the app audio cache and an already compiled decoder.');
        for (const phase of ['First read', 'Same-page replay']) {
          await runCase(`${phase} · ${fixture.track.name}`, async (data) => {
            await startArcade(fixture, data);
            await delay(1100);
          }, { format: fixture.format, profile: fixture.profile, source: fixture.source });
        }
      } else {
        await runSuite(coverage);
      }
      await pause();
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      cases.push({ name: 'Benchmark completion', status: 'fail', detail });
    } finally {
      ui.stop.disabled = true;
      ui.progress.stop();
      finished = true;
      document.removeEventListener('visibilitychange', keepScreenOn);
      void wakeLock?.release().catch(() => {});
      player.setAutoDj(false);
      player.stop();
    }
    ui.status.textContent = 'Preparing report';
    const captured = await telemetry.stop();
    const recording = recordAudio ? captured : undefined;
    if (recording?.error) {
      notes.push(recording.error);
      cases.push({ name: 'Mix recording', status: 'fail', detail: recording.error });
    } else if (recording) cases.push({ name: 'Mix recording', status: 'pass' });
    try {
      await mixer.close();
      telemetry.diagnostic('mixer-closed', mixer.ctx.state, true);
    } catch (error) {
      telemetry.diagnostic('mixer-close-error', String(error), true);
    }
    const report = makeBenchmarkReport(telemetry, { cases, recording, notes, coverage: magicOnly ? { suite: 'magic-mix' } : coverage && {
      ...(arcadeOnly ? { suite: 'arcade-load' } : {}),
      fixtureFormats: [...new Set(coverage.samples.map(({ format }) => format))],
      passedFormats: [...new Set(cases.filter(({ status, data }) => status === 'pass' && typeof data?.format === 'string')
        .map(({ data }) => data!.format))],
      missingFormats: coverage.missingFormats,
    } });
    const artifacts = benchmarkArtifacts(report, recording);
    ui.status.textContent = `Functional checks · ${report.passCount} passed · ${report.failureCount} failed · ${report.skipCount} skipped`;
    for (const { name, blob } of artifacts) {
      const link = document.createElement('a');
      link.href = URL.createObjectURL(blob);
      link.download = name;
      link.textContent = name;
      ui.actions.append(link);
      if (blob.type.startsWith('audio/')) {
        const audio = document.createElement('audio');
        audio.controls = true;
        audio.preload = 'none';
        audio.src = link.href;
        ui.panel.append(audio);
      }
    }
    try {
      for (const result of await uploadBenchmarkArtifacts(artifacts, params)) {
        if (result.status === 'failed') ui.status.textContent += ` · ${result.name} export failed (${result.error})`;
      }
    } catch (error) {
      ui.status.textContent += ` · Export failed: ${error instanceof Error ? error.message : String(error)}`;
    }
  };

  startBtn.onclick = async () => {
    startBtn.disabled = true;
    try {
      await bounded(mixer.unlock(), signal, 'Audio unlock timed out');
      assert(mixer.ctx.state === 'running', 'Audio was not unlocked');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (params.get('benchmark') === 'runner') {
        gate.hidden = true;
        await run(message);
      } else {
        startBtn.disabled = false;
        let detail = gate.querySelector('.error');
        if (!detail) {
          detail = document.createElement('p');
          detail.className = 'error';
          gate.append(detail);
        }
        detail.textContent = message;
      }
      return;
    }
    gate.hidden = true;
    ui.stop.disabled = false;
    await run();
  };
}

async function onlineProbe(
  play: (track: Track) => Promise<{ loadMs: number; firstAudioMs: number }>,
  signal: AbortSignal,
  data: Record<string, unknown>,
) {
  const base = (import.meta.env.VITE_LIBRARY_WORKER_URL as string | undefined)?.replace(/\/+$/, '');
  assert(base, 'Online lookup is not configured in this build');
  const path = 'Famitracker Forum Archive (NSF)/- Unknown Artist/mother.ftm.nsf';
  const trackId = 'XAcxct4T';
  const lookup = new URLSearchParams({ id: trackId, path });
  let started = performance.now();
  const response = await fetch(`${base}/track?${lookup}`, { signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]) });
  data.lookupMs = elapsed(started);
  data.lookupStatus = response.status;
  assert(response.ok, `Lookup responded HTTP ${response.status}`);
  const { ticket } = await response.json() as { ticket?: string };
  assert(ticket, 'Lookup did not return a download ticket');
  started = performance.now();
  const download = await fetch(`${base}/audio?${new URLSearchParams({ ticket })}`,
    { signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]) });
  data.downloadStatus = download.status;
  assert(download.ok, `Audio download responded HTTP ${download.status}`);
  const bytes = await download.arrayBuffer();
  data.downloadMs = elapsed(started);
  data.bytes = bytes.byteLength;
  Object.assign(data, await play({ id: trackId, name: 'mother.ftm', source: 'online', ext: 'NSF',
    getData: async () => bytes.slice(0) }));
}
