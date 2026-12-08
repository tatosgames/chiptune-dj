import type { FrameInfo } from '../audio/xmp-engine';
import { planTransition, type TrackAnalysis } from './analysis';
import { BEATS_PER_BAR, ROWS_PER_BAR, ROWS_PER_BEAT, secondsForRows, TIME_EXIT_MS } from './tempo';
import { CUT_SECONDS, type TransitionKind } from './transitions';

interface FadeTimingInput {
  info: Pick<FrameInfo, 'numRows' | 'bpm' | 'speed' | 'totalMs' | 'timeMs'> | null;
  grid: boolean;
  outgoing?: TrackAnalysis;
  incoming?: TrackAnalysis;
  outgoingFactor: number;
  incomingFactor: number;
  seek: boolean;
  kind: TransitionKind;
  fadePatterns: number;
}

interface FadeTiming {
  seconds: number;
  beatSeconds: number;
  /** Omitted when this fade leaves the outgoing order unchanged, or -1 to clear it. */
  extendOrder?: number;
}

/** Shortest overlap that sounds like a blend with a very short intro. */
const MIN_MIX_BARS = 2;
const MAX_TIME_MIX_SECONDS = 30;

/** Calculates the fade from deck snapshots. Scheduling and deck changes belong to Player. */
export function planFadeTiming({
  info, grid, outgoing, incoming, outgoingFactor, incomingFactor, seek, kind, fadePatterns,
}: FadeTimingInput): FadeTiming {
  const patternRows = info?.numRows || 64;
  const rows = seek ? ROWS_PER_BAR : patternRows * fadePatterns;
  let seconds = !grid && info
    ? Math.max(0.15, Math.min(TIME_EXIT_MS / 1000, (info.totalMs - info.timeMs) / 1000))
    : (info && secondsForRows(rows, info.bpm, info.speed, outgoingFactor)) || (seek ? 2 : 8);
  let extendOrder: number | undefined;
  const beat = outgoing?.beat;
  if (!seek && outgoing && info) {
    if (grid) {
      const bar = secondsForRows(ROWS_PER_BAR, info.bpm, info.speed, outgoingFactor) || 1;
      const max = secondsForRows(patternRows * 4, info.bpm, info.speed, outgoingFactor) || 30;
      const plan = planTransition(outgoing, incoming, outgoingFactor, incomingFactor, bar * MIN_MIX_BARS, max);
      seconds = plan.seconds;
      // A cut has no overlap, so the outgoing deck never needs to be extended.
      extendOrder = kind === 'cut' ? -1 : plan.extendOrder;
    } else {
      const bar = beat ? (beat.periodMs * BEATS_PER_BAR / 1000) * outgoingFactor : 2;
      const left = Math.max(0.15, ((info.totalMs - info.timeMs) / 1000) * outgoingFactor - 0.1);
      const plan = planTransition(outgoing, incoming, outgoingFactor, incomingFactor, bar * MIN_MIX_BARS, MAX_TIME_MIX_SECONDS);
      seconds = Math.min(left, plan.seconds);
      extendOrder = -1;
    }
  }
  if (kind === 'cut') seconds = CUT_SECONDS;
  const beatSeconds = (beat && !grid ? (beat.periodMs / 1000) * outgoingFactor : 0) ||
    (info && secondsForRows(ROWS_PER_BEAT, info.bpm, info.speed, outgoingFactor)) || 0.5;
  return { seconds, beatSeconds, extendOrder };
}
