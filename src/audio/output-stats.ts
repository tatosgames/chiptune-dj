/** Cumulative output statistics from Chrome's current and earlier Web Audio interfaces. */
interface PlaybackStats {
  underrunEvents?: number;
  underrunDuration?: number;
  fallbackFramesEvents?: number;
  fallbackDuration?: number;
  averageLatency?: number;
}

export function readOutputStats(ctx: AudioContext) {
  const chrome = ctx as AudioContext & { playbackStats?: PlaybackStats; playoutStats?: PlaybackStats };
  const stats = chrome.playbackStats ?? chrome.playoutStats;
  const duration = stats?.underrunDuration ?? stats?.fallbackDuration;
  return {
    events: stats?.underrunEvents ?? stats?.fallbackFramesEvents ?? null,
    ms: duration === undefined ? null : duration * 1000,
    latencyMs: stats?.averageLatency === undefined ? null : stats.averageLatency * 1000,
  };
}
