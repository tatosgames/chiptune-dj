import { cutPoint, shouldTriggerMix, type TrackAnalysis } from './analysis';
import { BEATS_PER_BAR, exitOrder, ROWS_PER_BEAT, TIME_EXIT_MS } from './tempo';

export function patternMixCue(
  order: number, length: number, exitPatterns: number, analysis: TrackAnalysis | undefined, cut: boolean,
): 'pattern' | undefined {
  if (analysis && analysis.steps.length > 1) {
    // A cut with a precise ending is handled by row events.
    if (cut && cutPoint(analysis)) return;
    return shouldTriggerMix(analysis, order, cut) ? 'pattern' : undefined;
  }
  if (length > 0 && order >= exitOrder(length, exitPatterns)) return 'pattern';
}

/** Cue the incoming deck on the beat before the cut so it starts on the cut point. */
export function isCutCue(order: number, row: number, analysis: TrackAnalysis | undefined): boolean {
  const point = analysis && cutPoint(analysis);
  return !!point && order === point.order && row >= point.row - ROWS_PER_BEAT;
}

export function timeMixCue(
  timeMs: number, totalMs: number, analysis: TrackAnalysis | undefined, cut: boolean,
): 'pattern' | 'now' | undefined {
  const barMs = analysis?.beat ? analysis.beat.periodMs * BEATS_PER_BAR : 0;
  const exitAt = analysis ? (cut ? analysis.outro.endMs : analysis.outro.start.ms) - barMs : Infinity;
  const exitMs = Math.min(exitAt, totalMs - TIME_EXIT_MS);
  if (timeMs >= exitMs) return analysis?.beat ? 'pattern' : 'now';
}
