interface LatencyStats {
  averageLatency?: number;
  minimumLatency?: number;
  maximumLatency?: number;
  resetLatency?(): void;
}

interface PlaybackStats extends LatencyStats {
  underrunEvents?: number;
  underrunDuration?: number;
}

interface PlayoutStats extends LatencyStats {
  fallbackFramesEvents?: number;
  fallbackFramesDuration?: number;
}

function selectStats(ctx: AudioContext) {
  const chrome = ctx as AudioContext & { playbackStats?: PlaybackStats; playoutStats?: PlayoutStats };
  const playbackStats = chrome.playbackStats;
  if (playbackStats) return { source: 'playbackStats', stats: playbackStats } as const;
  const playoutStats = chrome.playoutStats;
  if (playoutStats) return { source: 'playoutStats', stats: playoutStats } as const;
  return { source: null, stats: undefined } as const;
}

/** Chrome playbackStats reports seconds. The earlier playoutStats reports milliseconds. */
export function readOutputStats(ctx: AudioContext) {
  const { source, stats } = selectStats(ctx);
  const ms = (value: number | undefined) => value === undefined ? null : value * (source === 'playbackStats' ? 1000 : 1);
  const events = source === 'playbackStats' ? stats.underrunEvents : stats?.fallbackFramesEvents;
  const duration = source === 'playbackStats' ? stats.underrunDuration : stats?.fallbackFramesDuration;
  return {
    source,
    events: events ?? null,
    ms: ms(duration),
    latencyMs: ms(stats?.averageLatency),
    minLatencyMs: ms(stats?.minimumLatency),
    maxLatencyMs: ms(stats?.maximumLatency),
  };
}

export function resetOutputLatency(ctx: AudioContext): boolean {
  const { stats } = selectStats(ctx);
  if (!stats?.resetLatency) return false;
  try {
    stats.resetLatency();
    return true;
  } catch {
    return false;
  }
}
