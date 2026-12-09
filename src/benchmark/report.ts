import type { Mixer } from '../audio/mixer';
import { readOutputStats } from '../audio/output-stats';
import type { ArcadeLoadTiming } from '../audio/mixer';
import type { ArcadeAssetTiming } from './fixtures';
import type { MixerEvent } from '../audio/protocol';
import type { Visualizer } from '../ui/visualizer';

type Perf = Extract<MixerEvent, { type: 'perf' }>;

export function readJsHeap() {
  const { memory } = performance as Performance & { memory?: { usedJSHeapSize: number; totalJSHeapSize: number } };
  return memory ? { usedBytes: memory.usedJSHeapSize, allocatedBytes: memory.totalJSHeapSize } : null;
}

interface DiagnosticEvent {
  offsetMs: number;
  event: string;
  detail?: string;
  durationMs?: number;
  heap?: ReturnType<typeof readJsHeap>;
}

const MAX_DIAGNOSTIC_EVENTS = 1024;
const FRAME_GAP_MS = 50;

function counterDelta(start: number | null, end: number | null): number | null {
  return start !== null && end !== null && end >= start ? end - start : null;
}

function peakOf(values: readonly number[]): number {
  return values.reduce((peak, value) => Math.max(peak, value), 0);
}

function summarizeWorklet(samples: readonly Perf[]) {
  if (!samples.length) return null;
  let quanta = 0, cpuMs = 0, budgetMs = 0, overBudget = 0;
  let starvedMs: number | null = null;
  for (const sample of samples) {
    quanta += sample.quanta;
    cpuMs += sample.meanMs * sample.quanta;
    budgetMs += sample.budgetMs * sample.quanta;
    overBudget += sample.over;
    if (sample.starvedMs !== undefined) starvedMs = (starvedMs ?? 0) + sample.starvedMs;
  }
  return {
    samples: samples.length, quanta, overBudget, starvedMs,
    cpuPercent: budgetMs > 0 ? 100 * cpuMs / budgetMs : null,
    quantumBudgetMs: samples.at(-1)!.budgetMs,
    maxMs: peakOf(samples.map((sample) => sample.maxMs)),
    preciseClock: samples.every((sample) => sample.precise),
  };
}

interface PhaseCursor {
  offsetMs: number;
  wall: number;
  audio: number;
  draws: number;
  drawTimeMs: number;
  frame: number;
  task: number;
  signal: number;
  perf: number;
  output: ReturnType<typeof readOutputStats>;
}

export interface PhaseMetrics {
  offsetMs: number;
  durationMs: number;
  audioClockMs: number;
  /** Peak amplitude and highest window RMS sampled from the master analyser, 0 to 1. */
  signalPeak: number | null;
  signalRms: number | null;
  worklet: ReturnType<typeof summarizeWorklet>;
  output: Pick<ReturnType<typeof readOutputStats>, 'source' | 'latencyMs' | 'minLatencyMs' | 'maxLatencyMs'> & {
    dropouts: number | null;
    dropoutMs: number | null;
  };
  main: { frames: number; fps: number; worstFrameMs: number | null; longTasks: number | null; longTaskMs: number | null };
  visualizer: { draws: number; fps: number; meanDrawMs: number | null; quality: Visualizer['stats']['quality'] } | null;
}

export interface RecordingResult {
  blob?: Blob;
  mimeType?: string;
  error?: string;
}

function startRecording(mixer: Mixer): () => Promise<RecordingResult> {
  if (typeof MediaRecorder === 'undefined' || typeof mixer.ctx.createMediaStreamDestination !== 'function') {
    return async () => ({ error: 'Mix recording is unavailable in this browser.' });
  }
  const destination = mixer.ctx.createMediaStreamDestination();
  const mimeType = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/ogg;codecs=opus']
    .find((type) => MediaRecorder.isTypeSupported?.(type));
  const chunks: Blob[] = [];
  let connected = false;
  const disconnect = () => {
    if (connected) mixer.analyser.disconnect(destination);
    for (const track of destination.stream.getTracks()) track.stop();
  };
  try {
    const recorder = new MediaRecorder(destination.stream, mimeType ? { mimeType } : undefined);
    recorder.addEventListener('dataavailable', (event) => {
      if (event.data.size) chunks.push(event.data);
    });
    let finish!: (result: RecordingResult) => void;
    const finished = new Promise<RecordingResult>((resolve) => { finish = resolve; });
    let recordingError: string | undefined;
    recorder.addEventListener('error', () => { recordingError = 'The browser interrupted mix recording.'; }, { once: true });
    recorder.addEventListener('stop', () => {
      const type = recorder.mimeType || chunks[0]?.type || mimeType;
      if (!chunks.length || !type) {
        finish({ error: recordingError ?? 'The browser returned no audio recording.' });
        return;
      }
      finish({ blob: new Blob(chunks, { type }), mimeType: type, error: recordingError });
    }, { once: true });
    mixer.analyser.connect(destination);
    connected = true;
    recorder.start(1000);
    return async () => {
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        if (recorder.state !== 'inactive') recorder.stop();
        return await Promise.race([
          finished,
          new Promise<RecordingResult>((resolve) => {
            timeout = setTimeout(() => resolve({ error: 'Mix recording did not finish in time.' }), 5000);
          }),
        ]);
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) };
      } finally {
        clearTimeout(timeout);
        disconnect();
      }
    };
  } catch (error) {
    disconnect();
    return async () => ({ error: error instanceof Error ? error.message : String(error) });
  }
}

export class BenchmarkTelemetry {
  startedAt = new Date().toISOString();
  readonly timeline: { offsetMs: number; label: string; detail?: string }[] = [];
  readonly diagnostics: DiagnosticEvent[] = [];
  droppedDiagnosticEvents = 0;
  private diagnosticsEnabled = false;
  private lifecycle?: AbortController;
  private lastOutput?: ReturnType<typeof readOutputStats>;
  private origin = performance.now();
  private readonly perf: Perf[] = [];
  private readonly frames: number[] = [];
  private readonly tasks: { startTime: number; duration: number }[] = [];
  private readonly signal: { peak: number; rms: number }[] = [];
  private stopWorklet?: () => void;
  private frameRequest?: number;
  private taskObserver?: PerformanceObserver;
  private signalTimer?: ReturnType<typeof setInterval>;
  private splitter?: ChannelSplitterNode;
  private channels: { analyser: AnalyserNode; samples: Float32Array<ArrayBuffer> }[] = [];
  private stopRecording?: () => Promise<RecordingResult>;
  private lastFrame?: number;
  private running = false;
  private recordingEnabled = true;
  private outputLatencies = {
    baseLatencyMs: null as number | null,
    outputLatencyMs: null as number | null,
    outputStatsSource: null as ReturnType<typeof readOutputStats>['source'],
  };

  constructor(
    private readonly mixer: Mixer,
    private readonly visualizer?: Pick<Visualizer, 'drawCount' | 'drawTimeMs' | 'stats'>,
  ) {}

  private captureOutputLatencies() {
    const ctx = this.mixer.ctx;
    if (ctx.state !== 'running') return;
    this.outputLatencies = {
      baseLatencyMs: typeof ctx.baseLatency === 'number' ? ctx.baseLatency * 1000 : null,
      outputLatencyMs: typeof ctx.outputLatency === 'number' ? ctx.outputLatency * 1000 : null,
      outputStatsSource: readOutputStats(ctx).source,
    };
  }

  get environment() {
    this.captureOutputLatencies();
    return {
      build: __BUILD_ID__, buildTime: __BUILD_TIME__, userAgent: navigator.userAgent,
      platform: navigator.platform, logicalCores: navigator.hardwareConcurrency,
      viewport: { width: innerWidth, height: innerHeight, devicePixelRatio },
      sampleRate: this.mixer.ctx.sampleRate,
      ...this.outputLatencies,
      crossOriginIsolated, sharedMemory: typeof SharedArrayBuffer === 'function',
    };
  }

  private frame = (timestamp: number) => {
    const gap = this.lastFrame === undefined ? 0 : timestamp - this.lastFrame;
    this.frames.push(gap);
    if (this.diagnosticsEnabled && gap >= FRAME_GAP_MS && !document.hidden) {
      this.addDiagnostic({ event: 'frame-gap', offsetMs: Math.round(timestamp - this.origin), durationMs: Math.round(gap) });
    }
    this.lastFrame = timestamp;
    this.frameRequest = requestAnimationFrame(this.frame);
  };

  private readSignal(): { peak: number; rms: number } {
    let peak = 0, squares = 0, count = 0;
    for (const { analyser, samples } of this.channels) {
      analyser.getFloatTimeDomainData(samples);
      for (const sample of samples) {
        peak = Math.max(peak, Math.abs(sample));
        squares += sample * sample;
      }
      count += samples.length;
    }
    return { peak, rms: count ? Math.sqrt(squares / count) : 0 };
  }

  outputPeak(): number {
    return this.readSignal().peak;
  }

  start({ recording = true, diagnostics = false }: { recording?: boolean; diagnostics?: boolean } = {}): void {
    if (this.running) return;
    this.running = true;
    this.recordingEnabled = recording;
    this.captureOutputLatencies();
    this.startedAt = new Date().toISOString();
    this.origin = performance.now();
    this.diagnosticsEnabled = diagnostics;
    if (diagnostics) this.observeLifecycle();
    this.stopWorklet = this.mixer.on((event) => {
      if (event.type === 'perf') {
        this.perf.push(event);
        if (this.diagnosticsEnabled && event.starvedMs) {
          this.diagnostic('render-ahead-dry', `${event.starvedMs.toFixed(1)} ms across decks in the last worklet window`);
        }
      }
      else if (event.type === 'loaded') this.diagnostic('deck-loaded', `Deck ${event.deck + 1} · ${event.meta.format}`);
      else if (event.type === 'ended') this.diagnostic('deck-ended', `Deck ${event.deck + 1}`);
      else if (event.type === 'error') this.diagnostic('deck-error', `Deck ${event.deck + 1} · ${event.error.code}`);
    });
    this.mixer.send({ type: 'perf', deck: 0, on: true });
    this.frameRequest = requestAnimationFrame(this.frame);
    if (typeof PerformanceObserver !== 'undefined' && PerformanceObserver.supportedEntryTypes?.includes('longtask')) {
      this.taskObserver = new PerformanceObserver((list) => {
        for (const { startTime, duration } of list.getEntries()) this.tasks.push({ startTime, duration });
      });
      this.taskObserver.observe({ type: 'longtask' });
    }
    // Measure both channels. A mono downmix can hide audible samples with opposite polarity.
    const ctx = this.mixer.ctx;
    const splitter = this.splitter = ctx.createChannelSplitter(2);
    this.mixer.analyser.connect(splitter);
    this.channels = [0, 1].map((channel) => {
      const analyser = ctx.createAnalyser();
      splitter.connect(analyser, channel);
      return { analyser, samples: new Float32Array(analyser.fftSize) };
    });
    this.signalTimer = setInterval(() => {
      this.signal.push(this.readSignal());
      if (this.diagnosticsEnabled && this.signal.length % 5 === 0) this.captureDropouts();
    }, 50);
    if (!recording) return;
    try {
      this.stopRecording = startRecording(this.mixer);
    } catch (error) {
      this.stopRecording = async () => ({ error: error instanceof Error ? error.message : String(error) });
    }
  }

  begin(): PhaseCursor {
    const wall = performance.now();
    return {
      wall, offsetMs: Math.round(wall - this.origin), audio: this.mixer.ctx.currentTime,
      draws: this.visualizer?.drawCount ?? 0, drawTimeMs: this.visualizer?.drawTimeMs ?? 0, frame: this.frames.length, task: this.tasks.length,
      signal: this.signal.length, perf: this.perf.length, output: readOutputStats(this.mixer.ctx),
    };
  }

  measure(cursor: PhaseCursor): PhaseMetrics {
    this.captureOutputLatencies();
    const end = performance.now();
    const durationMs = Math.max(1, end - cursor.wall);
    const output = readOutputStats(this.mixer.ctx);
    const frames = this.frames.slice(cursor.frame);
    const tasks = this.tasks.slice(cursor.task)
      .filter(({ startTime, duration }) => startTime >= cursor.wall && startTime + duration <= end);
    const signal = this.signal.slice(cursor.signal);
    const draws = (this.visualizer?.drawCount ?? 0) - cursor.draws;
    return {
      offsetMs: cursor.offsetMs, durationMs: Math.round(durationMs),
      audioClockMs: Math.round((this.mixer.ctx.currentTime - cursor.audio) * 1000),
      signalPeak: signal.length ? peakOf(signal.map((point) => point.peak)) : null,
      signalRms: signal.length ? peakOf(signal.map((point) => point.rms)) : null,
      worklet: summarizeWorklet(this.perf.slice(cursor.perf).filter(({ windowStart }) => windowStart >= cursor.audio)),
      output: {
        source: output.source,
        dropouts: cursor.output.source === output.source ? counterDelta(cursor.output.events, output.events) : null,
        dropoutMs: cursor.output.source === output.source ? counterDelta(cursor.output.ms, output.ms) : null,
        latencyMs: output.latencyMs,
        minLatencyMs: output.minLatencyMs,
        maxLatencyMs: output.maxLatencyMs,
      },
      main: {
        frames: frames.length, fps: frames.length * 1000 / durationMs,
        worstFrameMs: frames.length > 1 ? peakOf(frames.slice(1)) : null,
        longTasks: this.taskObserver ? tasks.length : null,
        longTaskMs: this.taskObserver ? tasks.reduce((sum, task) => sum + task.duration, 0) : null,
      },
      visualizer: this.visualizer ? {
        draws, fps: draws * 1000 / durationMs, quality: this.visualizer.stats.quality,
        meanDrawMs: draws > 0 ? (this.visualizer.drawTimeMs - cursor.drawTimeMs) / draws : null,
      } : null,
    };
  }

  mark(label: string, detail?: string): void {
    this.timeline.push({ offsetMs: Math.round(performance.now() - this.origin), label, detail });
  }

  diagnostic(event: string, detail?: string, snapshotHeap = false): void {
    if (!this.diagnosticsEnabled) return;
    this.addDiagnostic({ event, detail, offsetMs: Math.round(performance.now() - this.origin),
      ...(snapshotHeap ? { heap: readJsHeap() } : {}) });
  }

  private addDiagnostic(event: DiagnosticEvent): void {
    if (this.diagnostics.length < MAX_DIAGNOSTIC_EVENTS) this.diagnostics.push(event);
    else this.droppedDiagnosticEvents++;
  }

  private observeLifecycle(): void {
    this.lifecycle = new AbortController();
    const { signal } = this.lifecycle;
    this.diagnostic('benchmark-start', this.mixer.ctx.state, true);
    this.lastOutput = readOutputStats(this.mixer.ctx);
    document.addEventListener('visibilitychange', () => {
      this.lastFrame = undefined;
      this.diagnostic('visibility', document.visibilityState, true);
    }, { signal });
    for (const type of ['pagehide', 'pageshow'] as const) {
      window.addEventListener(type, (event) => {
        this.diagnostic(type, `persisted=${event.persisted}`, true);
      }, { signal });
    }
    this.mixer.ctx.addEventListener('statechange', () => this.diagnostic('audio-context', this.mixer.ctx.state), { signal });
  }

  private captureDropouts(): void {
    const output = readOutputStats(this.mixer.ctx);
    const previous = this.lastOutput;
    this.lastOutput = output;
    if (!previous || previous.source !== output.source) return;
    const events = counterDelta(previous.events, output.events);
    const duration = counterDelta(previous.ms, output.ms);
    if (events || duration) {
      this.diagnostic('browser-dropout', `${events ?? 'n/a'} events · ${metric(duration)} ms since the previous sample`);
    }
  }

  async stop(): Promise<RecordingResult> {
    this.captureOutputLatencies();
    const missingRecording = this.recordingEnabled ? { error: 'Mix recording did not start.' } : {};
    if (!this.running) return missingRecording;
    this.running = false;
    if (this.diagnosticsEnabled) this.captureDropouts();
    this.lifecycle?.abort();
    if (this.frameRequest !== undefined) cancelAnimationFrame(this.frameRequest);
    clearInterval(this.signalTimer);
    if (this.splitter) {
      this.mixer.analyser.disconnect(this.splitter);
      this.splitter.disconnect();
      this.splitter = undefined;
      this.channels = [];
    }
    this.taskObserver?.disconnect();
    this.stopWorklet?.();
    this.mixer.send({ type: 'perf', deck: 0, on: false });
    return await this.stopRecording?.() ?? missingRecording;
  }
}

export interface BenchmarkCase {
  name: string;
  status: 'pass' | 'fail' | 'skip';
  metrics?: PhaseMetrics;
  measurement?: 'steady playback' | 'scenario';
  detail?: string;
  data?: Record<string, unknown>;
}

export function makeBenchmarkReport(telemetry: BenchmarkTelemetry, result: {
  cases: BenchmarkCase[];
  coverage?: unknown;
  recording?: RecordingResult;
  notes?: string[];
}) {
  const { cases, coverage, recording, notes = [] } = result;
  const failureCount = cases.filter(({ status }) => status === 'fail').length;
  const skipCount = cases.filter(({ status }) => status === 'skip').length;
  return {
    schemaVersion: 1,
    status: failureCount ? 'fail' : skipCount || !cases.length || (recording && (!recording.blob || recording.error)) ? 'incomplete' : 'pass',
    failureCount, skipCount, passCount: cases.length - failureCount - skipCount,
    startedAt: telemetry.startedAt, endedAt: new Date().toISOString(),
    environment: telemetry.environment, cases, coverage, timeline: telemetry.timeline,
    diagnostics: telemetry.diagnostics, droppedDiagnosticEvents: telemetry.droppedDiagnosticEvents,
    recording: { requested: recording !== undefined, mimeType: recording?.mimeType ?? null,
      bytes: recording?.blob?.size ?? 0, error: recording?.error ?? null },
    notes: [
      'Pass means functional checks passed. Dropouts, dry buffers and budget overruns are reported separately.',
      'Worklet windows that start before a measurement are excluded using the audio clock.',
      'Render-ahead starvation and browser output dropouts are independent measurements.',
      'Heap snapshots, where available, are browser estimates of JavaScript memory. They cannot establish process RAM, worker/WASM memory or a leak.',
      ...(recording ? ['The recording taps the mixer before the browser and the output device.'] : []),
      ...notes,
    ],
  };
}

export type BenchmarkReport = ReturnType<typeof makeBenchmarkReport>;
export interface BenchmarkArtifact { name: string; blob: Blob }
type ArtifactExport = { name: string; status: 'saved' } | { name: string; status: 'failed'; error: string };

function clock(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

function metric(value: number | null | undefined, digits = 1): string {
  return value == null ? 'n/a' : value.toFixed(digits);
}

function reportText(report: BenchmarkReport): string {
  const { environment: env, recording, cases, timeline } = report;
  const lines = [
    'Chiptune DJ benchmark',
    `Build ${env.build} · ${report.startedAt}`,
    `Functional checks · ${report.status.toUpperCase()} · ${report.passCount} passed · ${report.failureCount} failed · ${report.skipCount} skipped`,
    `${env.userAgent} · ${env.viewport.width}×${env.viewport.height} · ${env.sampleRate} Hz`,
    `Cross-origin isolated ${env.crossOriginIsolated} · shared memory ${env.sharedMemory}`,
    `Output stats ${env.outputStatsSource ?? 'n/a'} · base latency ${metric(env.baseLatencyMs)} ms · output latency ${metric(env.outputLatencyMs)} ms`,
    '',
  ];
  for (const item of cases) {
    const m = item.metrics;
    lines.push(`${item.status.toUpperCase()} ${item.name}${m ? ` (${clock(m.offsetMs)})` : ''}`);
    if (item.detail) lines.push(`  ${item.detail}`);
    if (item.data) {
      const { arcadeAsset, arcadeDecode, ...data } = item.data;
      lines.push(`  ${JSON.stringify(data)}`);
      const asset = arcadeAsset as ArcadeAssetTiming | undefined;
      const decode = arcadeDecode as ArcadeLoadTiming | undefined;
      if (asset) {
        lines.push(`  Asset read ${metric(asset.readMs, 2)} ms · ${asset.bytes ?? 'n/a'} bytes`);
        if (asset.resource) {
          const resource = asset.resource;
          lines.push(`  Resource response ${metric(resource.responseStartMs, 2)} ms · body ${metric(resource.responseBodyMs, 2)} ms · transferred ${resource.transferBytes} bytes · service worker ${resource.serviceWorker ? 'yes' : 'no'}`);
        }
      }
      if (decode) {
        const wasm = decode.wasmAlreadyRequested ? 'already requested' : 'first request';
        lines.push(`  Gzip ${metric(decode.gzipMs, 2)} ms · WASM ready ${metric(decode.wasmReadyMs, 2)} ms (${wasm}) · worklet ready ${metric(decode.workletReadyMs, 2)} ms`);
        if (decode.usedOpenWorker) {
          lines.push(`  Worker queue ${metric(decode.workerQueueMs, 2)} ms · round trip ${metric(decode.workerRoundTripMs, 2)} ms · decoder open ${metric(decode.workerOpenMs, 2)} ms · startup and transport ${metric(decode.workerStartupAndTransportMs, 2)} ms`);
        }
      }
    }
    if (!m) continue;
    lines.push(
      `  Measurement · ${item.measurement ?? 'scenario'}`,
      `  Duration ${m.durationMs} ms · audio clock ${m.audioClockMs} ms · peak ${metric(m.signalPeak, 4)} · RMS ${metric(m.signalRms, 4)}`,
      `  Worklet ${metric(m.worklet?.cpuPercent)}% · max ${metric(m.worklet?.maxMs, 2)} ms / ${metric(m.worklet?.quantumBudgetMs, 2)} ms budget · over ${metric(m.worklet?.overBudget, 0)}/${metric(m.worklet?.quanta, 0)} · dry ${metric(m.worklet?.starvedMs)} ms`,
      `  Browser dropouts ${metric(m.output.dropouts, 0)} (${metric(m.output.dropoutMs)} ms) · average latency ${metric(m.output.latencyMs)} ms · range ${metric(m.output.minLatencyMs)}–${metric(m.output.maxLatencyMs)} ms`,
      `  UI ${metric(m.main.fps)} fps · worst frame ${metric(m.main.worstFrameMs)} ms · long tasks ${metric(m.main.longTasks, 0)}`,
    );
    if (m.visualizer) {
      const { draws, fps, meanDrawMs } = m.visualizer;
      lines.push(`  Canvas ${draws} draws (${metric(fps)} fps, mean ${metric(meanDrawMs, 2)} ms)`);
    }
  }
  if (report.coverage !== undefined) lines.push('', 'Coverage', JSON.stringify(report.coverage, null, 2));
  if (recording.requested) lines.push('', `Recording: ${recording.mimeType ?? 'unavailable'} (${recording.bytes} bytes)`);
  if (recording.error) lines.push(recording.error);
  if (timeline.length) lines.push('', 'Playback timeline', ...timeline.map((item) =>
    `${clock(item.offsetMs)} ${item.label}${item.detail ? ` · ${item.detail}` : ''}`));
  if (report.diagnostics.length) {
    lines.push('', 'Diagnostics (milliseconds since benchmark start)');
    for (const { offsetMs, event, detail, durationMs, heap } of report.diagnostics) {
      const duration = durationMs === undefined ? '' : ` · ${durationMs} ms`;
      const memory = heap === undefined ? '' : ` · JS heap ${heap ? `${(heap.usedBytes / 1048576).toFixed(1)} MiB used` : 'unavailable'}`;
      lines.push(`${offsetMs} ${event}${detail ? ` · ${detail}` : ''}${duration}${memory}`);
    }
    if (report.droppedDiagnosticEvents) lines.push(`${report.droppedDiagnosticEvents} additional events omitted`);
  }
  lines.push('', ...report.notes);
  return lines.join('\n') + '\n';
}

export function benchmarkArtifacts(report: BenchmarkReport, recording: RecordingResult = {}): BenchmarkArtifact[] {
  const files: BenchmarkArtifact[] = [];
  if (recording.blob && recording.mimeType) {
    const mimeType = recording.mimeType.toLowerCase();
    const ext = mimeType.includes('mp4') ? 'm4a' : mimeType.includes('ogg') ? 'ogg'
      : mimeType.includes('wav') ? 'wav' : 'webm';
    files.push({ name: `playback.${ext}`, blob: recording.blob });
  }
  files.push(
    { name: 'report.txt', blob: new Blob([reportText(report)], { type: 'text/plain;charset=utf-8' }) },
    { name: 'report.json', blob: new Blob([JSON.stringify(report, null, 2) + '\n'], { type: 'application/json' }) },
  );
  return files;
}

export async function uploadBenchmarkArtifacts(files: BenchmarkArtifact[], params: URLSearchParams): Promise<ArtifactExport[]> {
  if (params.get('benchmark') !== 'runner') return [];
  if (location.hostname !== '127.0.0.1') throw new Error('Automatic export requires the local benchmark runner.');
  const token = params.get('token');
  if (!token) throw new Error('Missing local benchmark runner token.');
  const report = files.find(({ name }) => name === 'report.json');
  if (!report) throw new Error('Missing JSON benchmark report.');

  const upload = async ({ name, blob }: BenchmarkArtifact): Promise<ArtifactExport> => {
    try {
      const response = await fetch(`/__benchmark/report/${name}`, {
        method: 'POST', redirect: 'error', headers: { Authorization: `Bearer ${token}` }, body: blob,
        signal: AbortSignal.timeout(15_000),
      });
      return response.ok ? { name, status: 'saved' } : { name, status: 'failed', error: `HTTP ${response.status}` };
    } catch (error) {
      return { name, status: 'failed', error: error instanceof Error ? error.message : String(error) };
    }
  };

  const exports = await Promise.all(files.filter((file) => file !== report).map(upload));
  const result = JSON.parse(await report.blob.text()) as BenchmarkReport;
  const json = new Blob([JSON.stringify({ ...result, exports }, null, 2) + '\n'], { type: 'application/json' });
  return [...exports, await upload({ name: report.name, blob: json })];
}
