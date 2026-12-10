/**
 * Tempo math for tracker modules.
 * In ProTracker-style players one tick lasts 2.5 / bpm seconds and one row lasts `speed` ticks,
 * so the musical rate is rows per second, not the raw BPM field.
 */

export const ROWS_PER_BEAT = 4;
export const BEATS_PER_BAR = 4;
export const ROWS_PER_BAR = BEATS_PER_BAR * ROWS_PER_BEAT;
/** Tracks without rows and without a measured outro start mixing out this long before their end. */
export const TIME_EXIT_MS = 4000;
const TEMPO_RATIOS = [0.5, 1, 2] as const;

export function rowsPerSecond(bpm: number, speed: number): number {
  if (bpm <= 0 || speed <= 0) return 0;
  return bpm / (2.5 * speed);
}

/** The BPM a listener hears, assuming 4 rows per beat (true for most MOD/XM/S3M/IT music). */
export function perceivedBpm(bpm: number, speed: number, tickFactor = 1): number {
  return (rowsPerSecond(bpm, speed) * 60) / ROWS_PER_BEAT / tickFactor;
}

export interface TempoMatch {
  /** Tick duration multiplier to give the incoming deck (libxmp relative tempo factor). */
  factor: number;
  /** True when the decks are close enough to beat-match. Otherwise the incoming deck keeps its own tempo. */
  matched: boolean;
  /** 0.5, 1 or 2: the incoming track is matched at half, same or double time. */
  ratio: number;
}

/**
 * Finds the tick factor that makes the incoming deck play at the outgoing deck's row rate,
 * trying half and double time too, and refuses stretches larger than `maxDeviation` (0.12 = 12%).
 */
export function matchTempo(outgoingRowRate: number, incomingRowRate: number, maxDeviation = 0.12): TempoMatch {
  if (outgoingRowRate <= 0 || incomingRowRate <= 0) return { factor: 1, matched: false, ratio: 1 };
  let best: TempoMatch = { factor: 1, matched: false, ratio: 1 };
  let bestDistance = Infinity;
  for (const ratio of TEMPO_RATIOS) {
    const target = outgoingRowRate * ratio;
    const factor = incomingRowRate / target;
    const distance = Math.abs(Math.log(factor));
    if (distance < bestDistance) {
      bestDistance = distance;
      best = { factor, matched: true, ratio };
    }
  }
  if (best.factor < 1 - maxDeviation || best.factor > 1 + maxDeviation) return { factor: 1, matched: false, ratio: 1 };
  return best;
}

const relativeTempoDistance = (candidate: number, target: number) => Math.abs(candidate / target - 1);

/** Distance to the nearest BPM in the range at half, normal or double time. */
export function distanceToTempoRange(reference: number, range: { min: number; max: number },
  measure = relativeTempoDistance,
): number {
  let distance = Infinity;
  for (const ratio of TEMPO_RATIOS) {
    const target = reference * ratio;
    const candidate = Math.max(range.min, Math.min(range.max, target));
    distance = Math.min(distance, measure(candidate, target));
  }
  return distance;
}

/** Seconds needed to play `rows` rows at the given tempo and tick factor. */
export function secondsForRows(rows: number, bpm: number, speed: number, tickFactor = 1): number {
  const rate = rowsPerSecond(bpm, speed);
  if (rate <= 0) return 0;
  return (rows / rate) * tickFactor;
}

/** Equal-power crossfade gains for progress t in [0, 1]. */
export function crossfadeGains(t: number): { out: number; in: number } {
  const x = Math.min(1, Math.max(0, t));
  return { out: Math.cos((x * Math.PI) / 2), in: Math.sin((x * Math.PI) / 2) };
}

/**
 * Order position where Auto DJ starts mixing out: `patternsBeforeEnd` patterns before the end of the order list,
 * never earlier than the second pattern so very short songs still play their intro.
 */
export function exitOrder(length: number, patternsBeforeEnd: number): number {
  if (length <= 1) return 0;
  return Math.max(1, length - patternsBeforeEnd);
}

/**
 * The BPM a deck plays now: from its rows for trackers and MIDI, from the beat measured in the audio for decks without
 * rows (console decoders). 0 when unknown.
 */
export function deckBpm(
  meta: { capabilities?: { grid: boolean }; analysis?: { beat?: { bpm: number } } } | null | undefined,
  info: { bpm: number; speed: number } | null | undefined,
  tempoFactor: number,
): number {
  if (!meta) return 0;
  const bpm = meta.capabilities?.grid === false
    ? (meta.analysis?.beat?.bpm ?? 0) / tempoFactor
    : info ? perceivedBpm(info.bpm, info.speed, tempoFactor) : 0;
  return Number.isFinite(bpm) && bpm > 0 ? bpm : 0;
}
