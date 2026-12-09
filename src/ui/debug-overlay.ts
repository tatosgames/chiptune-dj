/**
 * Diagnostics overlay, shown with ?debug: where the time goes on the device itself.
 * - Audio thread: cost of the worklet's process() per render quantum against its real-time budget, reported by the
 *   worklet once a second (`perf` events, only while this overlay is on).
 * - Audio output: dropouts counted by the browser (AudioContext.playbackStats, where Chrome offers it) and how fast
 *   the audio clock runs against the wall clock (below 100% the output is falling behind). On Android the audio clock
 *   moves in large steps, so the one-second value swings around 100%; the 10 s average is the one to read.
 * - Render ahead: silence caused by a deck whose decoder renders in a worker running dry (shown once such a deck exists).
 * - Cross-origin isolation: whether the page may share memory between threads (SharedArrayBuffer).
 * - Main thread: display frame rate, long tasks, and the visualizer's own drawing cost and quality mode.
 * Tap it to fold it to one line.
 */
import type { Mixer } from '../audio/mixer';
import type { MixerEvent } from '../audio/protocol';
import type { Visualizer } from './visualizer';

type Perf = Extract<MixerEvent, { type: 'perf' }>;

/** Chrome's AudioPlaybackStats (newer) or the earlier playoutStats; every field is optional here. */
interface PlaybackStats {
  underrunEvents?: number;
  underrunDuration?: number;
  fallbackFramesEvents?: number;
  fallbackDuration?: number;
  averageLatency?: number;
}

export function mountDebugOverlay(mixer: Mixer, visualizer: Visualizer): void {
  const box = document.createElement('pre');
  box.className = 'debug-overlay';
  // Updated every second: not announced to screen readers.
  box.setAttribute('aria-live', 'off');
  box.setAttribute('aria-label', 'Performance diagnostics');
  document.body.append(box);
  let folded = false;
  box.onclick = () => { folded = !folded; render(); };

  let perf: Perf | null = null;
  let perfOn = false;
  mixer.on((ev) => { if (ev.type === 'perf') perf = ev; });

  let longTasks = 0, longMs = 0;
  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) { longTasks++; longMs += e.duration; }
    }).observe({ type: 'longtask' });
  } catch { /* not supported */ }

  let frames = 0, worstFrame = 0, lastFrame = performance.now();
  const tick = (t: number) => {
    frames++;
    worstFrame = Math.max(worstFrame, t - lastFrame);
    lastFrame = t;
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);

  /**
   * Audio and wall time read together. getOutputTimestamp pairs the audio position with the moment it was heard,
   * which removes most of the step jitter of currentTime; it reads zero before the output starts.
   */
  const clocks = (): { wall: number; audio: number } => {
    const ts = mixer.ctx.getOutputTimestamp?.();
    if (ts?.contextTime && ts.performanceTime) return { wall: ts.performanceTime, audio: ts.contextTime };
    return { wall: performance.now(), audio: mixer.ctx.currentTime };
  };
  const CLOCK_WINDOW = 10;
  /** Clock readings of the last CLOCK_WINDOW seconds while the context runs; emptied when it stops. */
  const history: { wall: number; audio: number }[] = [];
  let last = { ...clocks(), underruns: 0, underrunMs: 0 };
  let lines: string[] = ['diagnostics: waiting for audio'];
  let lastSample = performance.now();

  const statsOf = (): PlaybackStats | null => {
    const ctx = mixer.ctx as AudioContext & { playbackStats?: PlaybackStats; playoutStats?: PlaybackStats };
    return ctx.playbackStats ?? ctx.playoutStats ?? null;
  };

  const sample = () => {
    if (!perfOn) {
      try {
        mixer.send({ type: 'perf', deck: 0, on: true });
        perfOn = true;
      } catch { /* the worklet starts with the first tap */ }
    }
    const { wall, audio } = clocks();
    const seconds = (performance.now() - lastSample) / 1000;
    lastSample = performance.now();
    const running = mixer.ctx.state === 'running';
    const rate = (a: { wall: number; audio: number }) => (wall > a.wall ? (audio - a.audio) / ((wall - a.wall) / 1000) : NaN);
    const clock = running ? rate(last) : NaN;
    if (running) {
      history.push({ wall, audio });
      if (history.length > CLOCK_WINDOW + 1) history.shift();
    } else {
      history.length = 0;
    }
    const average = history.length > CLOCK_WINDOW ? rate(history[0]) : NaN;
    const stats = statsOf();
    const underruns = stats?.underrunEvents ?? stats?.fallbackFramesEvents;
    const underrunMs = ((stats?.underrunDuration ?? stats?.fallbackDuration) ?? 0) * 1000;

    const out: string[] = [];
    const p = perf as Perf | null;
    if (p) {
      const load = (p.meanMs / p.budgetMs) * 100;
      out.push(`audio thread ${load.toFixed(1)}% · max ${p.maxMs.toFixed(p.precise ? 2 : 0)} ms / ${p.budgetMs.toFixed(2)} ms · over ${p.over}/${p.quanta}${p.precise ? '' : ' (ms clock)'}`);
      // Decks rendered ahead in a worker: silence because the ring ran dry over the last second.
      if (p.starvedMs !== undefined) out.push(`render ahead · dry ${p.starvedMs.toFixed(0)} ms`);
    } else {
      out.push('audio thread: no report yet');
    }
    const percent = (r: number) => `${(r * 100).toFixed(1)}%`;
    const clockText = Number.isNaN(clock) ? 'stopped'
      : `${percent(clock)} (${CLOCK_WINDOW} s ${Number.isNaN(average) ? 'measuring' : percent(average)})`;
    const dropText = underruns === undefined ? 'n/a' : `${underruns - last.underruns} (${(underrunMs - last.underrunMs).toFixed(0)} ms)`;
    out.push(`isolated ${crossOriginIsolated ? 'yes' : 'no'} · shared memory ${typeof SharedArrayBuffer === 'function' ? 'yes' : 'no'}`);
    out.push(`output ${mixer.ctx.sampleRate} Hz · clock ${clockText} · dropouts/s ${dropText}${stats?.averageLatency !== undefined ? ` · latency ${(stats.averageLatency * 1000).toFixed(0)} ms` : ''}`);
    const v = visualizer.stats;
    out.push(`main ${Math.round(frames / Math.max(seconds, 0.001))} fps · worst frame ${worstFrame.toFixed(0)} ms · long tasks ${longTasks} (${longMs.toFixed(0)} ms)`);
    out.push(`visualizer ${v.fps} fps · draw ${v.drawMs.toFixed(2)} ms (max ${v.maxDrawMs.toFixed(1)}) · ${v.quality} · ${v.sprites} sprites`);
    lines = out;
    frames = 0;
    worstFrame = 0;
    longTasks = 0;
    longMs = 0;
    last = { wall, audio, underruns: underruns ?? 0, underrunMs };
    render();
  };

  const render = () => {
    box.textContent = folded ? lines[0] : lines.join('\n');
  };

  render();
  setInterval(sample, 1000);
}
