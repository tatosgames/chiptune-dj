/**
 * Auto DJ track analysis, computed once when a track is loaded (like Apple Music precomputing its catalog,
 * but exact: trackers and MIDI give us the notes, so nothing is guessed from audio).
 *
 * The song is walked in play order (following position jumps and pattern breaks) until it loops or ends.
 * Each step (one order position, or one bar for MIDI) gets a time, a note density and an energy value.
 * From that we derive, Mixxx style:
 * - intro: where an incoming track should start (first sound, on a beat) and how long its light opening lasts
 * - outro: where an outgoing track should start mixing out and where its music really ends (before silence or the loop)
 */

import { RoleTally, roleFromName, type ChannelRole } from './roles';
import { PitchHistogram, type KeyResult } from './key';
import { NoteProfile } from './note-profile';

export const MAX_STEPS = 1024;
const ROWS_PER_BEAT = 4;
const CUT_AFTER_BEATS = 2;
/** Longest a single note counts for in the key histogram, in rows (sixteenths). */
const MAX_NOTE_ROWS = 16;
const MAX_INTRO_STEPS = 4;
const MAX_OUTRO_STEPS = 4;
const DEFAULT_OUTRO_STEPS = 2;
const MIN_OUTRO_STEPS = 0.75;
const INTRO_ENERGY = 0.6;
const OUTRO_ENERGY = 0.7;

export interface SongStep {
  /** Order position (tracker) or bar index (MIDI). */
  order: number;
  pattern: number;
  startRow: number;
  /** Exclusive. */
  endRow: number;
  startMs: number;
  durationMs: number;
  notes: number;
  activeChannels: number;
  /** 0..1, relative to the densest step of the song. */
  energy: number;
  /** First and last row with a note in this step, or -1. */
  firstSoundRow: number;
  lastSoundRow: number;
  /** Duration of one row at the step's starting tempo. */
  rowMs: number;
}

export interface SectionPoint {
  step: number;
  row: number;
  ms: number;
}

export interface TrackAnalysis {
  steps: SongStep[];
  /** Step index the song jumps back to after the last step, or -1 when it ends. */
  loopsTo: number;
  /** Length of one pass through the song. */
  durationMs: number;
  firstSoundMs: number;
  lastSoundMs: number;
  /** Incoming side: start of the music (on a beat) and the end of its light opening. */
  intro: { start: SectionPoint; endMs: number };
  /** Outgoing side: where mixing out should begin and where the music ends. */
  outro: { start: SectionPoint; endMs: number };
  /** Mean energy (0..1) of the intro and outro steps: how busy each end of the song is. */
  introEnergy: number;
  outroEnergy: number;
  /** Key from the pitch-class histogram (src/dj/key.ts), when the song has enough pitched notes. */
  key?: KeyResult;
  /** What each channel plays (src/dj/roles.ts), null where the file does not say clearly. */
  roles?: (ChannelRole | null)[];
  /** Evidence strength per role, 0 for unknown and below 0.85 for tentative results. */
  roleConfidence?: number[];
  /** Beat grid measured from the audio (src/dj/audio-analysis.ts), for tracks without rows: BPM and beat positions. */
  beat?: import('./audio-analysis').BeatGrid;
}

/** Read access to a tracker module (see XmpEngine.patternSource). */
export interface PatternSource {
  length: number;
  channels: number;
  numPatterns: number;
  entryOrder: number;
  initialSpeed: number;
  initialBpm: number;
  orderPattern(order: number): number;
  patternRows(pattern: number): number;
  /**
   * Events of one channel of a pattern as libxmp stores them: 8 bytes per row (note 1..120 or 0, instrument, volume,
   * effect type, parameter, second effect type, parameter, flags). Rows beyond its length are empty.
   */
  track(pattern: number, channel: number): Uint8Array;
  /** Sounding pitch in semitones of a note on an instrument (sample transpose applied), or -1. Optional. */
  pitch?(instrument: number, note: number): number;
  /** Name of an instrument (1-based, as in the events). Optional. */
  instrumentName?(instrument: number): string;
}

// libxmp effect codes (src/effects.h)
const FX_JUMP = 0x0b;
const FX_BREAK = 0x0d;
const FX_SPEED = 0x0f;
const FX_IT_BPM = 0x87;
const FX_IT_BREAK = 0x8e;
const FX_S3M_SPEED = 0xa3;
const FX_S3M_BPM = 0xab;
const MARK_SKIP = 0xfe;
const EVENT_BYTES = 8;

export type RawStep = Omit<SongStep, 'energy'>;

/** Walks a tracker module in play order. */
export function analyzePatterns(src: PatternSource): TrackAnalysis {
  const steps: RawStep[] = [];
  const seen = new Map<string, number>();
  let order = Math.max(0, Math.min(src.entryOrder, src.length - 1));
  let row = 0;
  let speed = src.initialSpeed || 6;
  let bpm = src.initialBpm || 125;
  let ms = 0;
  let loopsTo = -1;
  const histogram = new PitchHistogram();
  const tally = new RoleTally(src.channels);
  const profiles = Array.from({ length: src.channels }, () => new NoteProfile());
  const nameRoles = new Map<number, ChannelRole | null>();
  const insRole = (ins: number) => {
    let r = nameRoles.get(ins);
    if (r === undefined) nameRoles.set(ins, r = src.instrumentName ? roleFromName(src.instrumentName(ins)) : null);
    return r;
  };
  const lastIns = new Array<number>(src.channels).fill(0);
  // Note sounding on each channel: instrument, pitch, and the global row where it started.
  const sounding: ({ ins: number; pitch: number; row: number } | null)[] = new Array(src.channels).fill(null);
  let globalRow = 0;
  const release = (ch: number) => {
    profiles[ch].release(ms);
    const n = sounding[ch];
    if (n) histogram.add(n.ins, n.pitch, Math.min(MAX_NOTE_ROWS, Math.max(1, globalRow - n.row)));
    sounding[ch] = null;
  };

  while (steps.length < MAX_STEPS) {
    // Skip "+++" markers and stop at the end of the order list.
    while (order < src.length && src.orderPattern(order) === MARK_SKIP) order++;
    if (order >= src.length) break;
    const pattern = src.orderPattern(order);
    if (pattern < 0 || pattern >= src.numPatterns) break;
    const key = `${order}:${row}`;
    const again = seen.get(key);
    if (again !== undefined) {
      loopsTo = again;
      break;
    }
    seen.set(key, steps.length);

    const rows = src.patternRows(pattern);
    const startRow = Math.min(row, Math.max(0, rows - 1));
    const startMs = ms;
    const rowMsAtStart = (speed * 2500) / bpm;
    let notes = 0;
    const active = new Set<number>();
    let firstSoundRow = -1;
    let lastSoundRow = -1;
    let nextOrder = order + 1;
    let nextRow = 0;
    let endRow = rows;
    const tracks = Array.from({ length: src.channels }, (_, ch) => src.track(pattern, ch));

    for (let r = startRow; r < rows; r++) {
      let jump = -1;
      let brk = -1;
      let rowHasNote = false;
      for (let ch = 0; ch < src.channels; ch++) {
        const t = tracks[ch];
        const e = r * EVENT_BYTES;
        if (e + EVENT_BYTES > t.length) continue;
        const note = t[e];
        const ins = t[e + 1];
        if (ins > 0) lastIns[ch] = ins;
        if (note > 120) release(ch); // key off, cut or fade
        if (note > 0 && note <= 120) {
          release(ch);
          if (src.pitch && lastIns[ch] > 0) {
            const pitch = src.pitch(lastIns[ch], note);
            if (pitch >= 0) {
              sounding[ch] = { ins: lastIns[ch], pitch, row: globalRow };
              profiles[ch].add(pitch, ms, lastIns[ch]);
            }
          }
          notes++;
          tally.note(ch, lastIns[ch] > 0 ? insRole(lastIns[ch]) : null);
          active.add(ch);
          rowHasNote = true;
        }
        for (let f = e + 3; f <= e + 5; f += 2) {
          const type = t[f];
          const p = t[f + 1];
          if (type === FX_SPEED && p > 0) {
            if (p < 0x20) speed = p;
            else bpm = p;
          } else if (type === FX_S3M_SPEED && p > 0) speed = p;
          else if ((type === FX_S3M_BPM || type === FX_IT_BPM) && p >= 0x20) bpm = p;
          else if (type === FX_JUMP) jump = p;
          else if (type === FX_BREAK) brk = (p >> 4) * 10 + (p & 0x0f);
          else if (type === FX_IT_BREAK) brk = p;
        }
      }
      if (rowHasNote) {
        if (firstSoundRow < 0) firstSoundRow = r;
        lastSoundRow = r;
      }
      ms += (speed * 2500) / bpm;
      globalRow++;
      if (jump >= 0 || brk >= 0) {
        nextOrder = jump >= 0 ? jump : order + 1;
        nextRow = brk >= 0 ? brk : 0;
        endRow = r + 1;
        break;
      }
    }

    steps.push({
      order, pattern, startRow, endRow, startMs, durationMs: ms - startMs, notes, activeChannels: active.size,
      firstSoundRow, lastSoundRow, rowMs: rowMsAtStart,
    });
    order = nextOrder;
    row = nextRow;
  }
  for (let ch = 0; ch < src.channels; ch++) release(ch);
  const analysis = finishAnalysis(steps, loopsTo, src.channels, src.pitch ? histogram.detect() : undefined);
  Object.assign(analysis, tally.classify(profiles));
  return analysis;
}

/** Builds the analysis from already measured steps (used by the MIDI engine too). */
export function finishAnalysis(raw: RawStep[], loopsTo: number, channels: number, key?: KeyResult): TrackAnalysis {
  const density = raw.map((s) => {
    const rows = Math.max(1, s.endRow - s.startRow);
    return (s.notes / rows) * 0.7 + (s.activeChannels / Math.max(1, channels)) * 0.3;
  });
  const peak = Math.max(1e-9, ...density);
  const steps: SongStep[] = raw.map((s, i) => ({ ...s, energy: density[i] / peak }));
  const durationMs = steps.length ? steps[steps.length - 1].startMs + steps[steps.length - 1].durationMs : 0;

  const sounding = steps.map((s, i) => (s.firstSoundRow >= 0 ? i : -1)).filter((i) => i >= 0);
  const firstIdx = sounding.length ? sounding[0] : 0;
  const lastIdx = sounding.length ? sounding[sounding.length - 1] : Math.max(0, steps.length - 1);
  const pointAt = (idx: number, rowIn: number): SectionPoint => {
    const s = steps[idx];
    if (!s) return { step: 0, row: 0, ms: 0 };
    return { step: idx, row: rowIn, ms: s.startMs + (rowIn - s.startRow) * s.rowMs };
  };
  const first = steps[firstIdx];
  const last = steps[lastIdx];
  // Start on the beat that contains the first note.
  const introRow = first && first.firstSoundRow >= 0 ? Math.max(first.startRow, first.firstSoundRow - (first.firstSoundRow % 4)) : 0;
  const firstSoundMs = first && first.firstSoundRow >= 0 ? pointAt(firstIdx, first.firstSoundRow).ms : 0;
  const lastSoundMs = last && last.lastSoundRow >= 0 ? pointAt(lastIdx, last.lastSoundRow + 1).ms : durationMs;

  const median = medianOf(steps.slice(firstIdx, lastIdx + 1).map((s) => s.energy));

  // Intro: from the first sound until the energy reaches 60% of the song's median, at most 4 steps.
  let introEndIdx = firstIdx;
  while (introEndIdx < lastIdx && introEndIdx - firstIdx < MAX_INTRO_STEPS && steps[introEndIdx].energy < median * INTRO_ENERGY) introEndIdx++;
  if (introEndIdx === firstIdx) introEndIdx = Math.min(lastIdx, firstIdx + 1);
  const introStart = pointAt(firstIdx, introRow);
  const introEndMs = introEndIdx > firstIdx ? steps[introEndIdx].startMs : (first ? first.startMs + first.durationMs : 0);

  // Outro: the quieter tail before the music ends (at most 4 steps); a song that stays dense until the end gets its last 2 steps.
  let outroStartIdx = lastIdx;
  while (outroStartIdx > firstIdx && lastIdx - outroStartIdx < MAX_OUTRO_STEPS - 1 && steps[outroStartIdx - 1].energy <= median * OUTRO_ENERGY) outroStartIdx--;
  if (outroStartIdx === lastIdx && steps[lastIdx]?.energy > median * OUTRO_ENERGY) {
    // (a one-step song keeps that step)
    outroStartIdx = Math.min(lastIdx, Math.max(firstIdx + 1, lastIdx - (DEFAULT_OUTRO_STEPS - 1)));
  }
  // At least about one typical step of music: a final bar holding a single closing note is not an outro on its own.
  const typicalMs = medianOf(steps.slice(firstIdx, lastIdx + 1).map((s) => s.durationMs));
  const floorIdx = Math.min(lastIdx, introEndIdx);
  const musicFrom = (idx: number) => {
    const st = steps[idx];
    return st.firstSoundRow >= 0 ? pointAt(idx, st.firstSoundRow).ms : st.startMs + st.durationMs;
  };
  while (outroStartIdx > floorIdx && lastSoundMs - musicFrom(outroStartIdx) < typicalMs * MIN_OUTRO_STEPS) outroStartIdx--;
  outroStartIdx = Math.max(Math.min(outroStartIdx, lastIdx), floorIdx);
  const outroStart = pointAt(outroStartIdx, steps[outroStartIdx]?.startRow ?? 0);

  const meanEnergy = (from: number, to: number) => {
    const slice = steps.slice(from, Math.max(from + 1, to));
    return slice.length ? slice.reduce((sum, st) => sum + st.energy, 0) / slice.length : 0;
  };
  return {
    key,
    introEnergy: meanEnergy(firstIdx, introEndIdx),
    outroEnergy: meanEnergy(outroStartIdx, lastIdx + 1),
    steps,
    loopsTo,
    durationMs,
    firstSoundMs,
    lastSoundMs,
    intro: { start: introStart, endMs: Math.max(introEndMs, introStart.ms) },
    // A looping song keeps playing to the loop point (notes ring on); a song that ends stops at its last note.
    outro: { start: outroStart, endMs: Math.max(loopsTo >= 0 && lastIdx === steps.length - 1 ? durationMs : lastSoundMs, outroStart.ms) },
  };
}

function medianOf(values: number[]): number {
  if (!values.length) return 0;
  const v = [...values].sort((a, b) => a - b);
  return v[Math.floor(v.length / 2)];
}

interface TransitionPlan {
  /** Crossfade length in seconds, at the tempo of the mix. */
  seconds: number;
  /** Order of the outgoing track to loop when its outro is shorter than the crossfade, or -1. */
  extendOrder: number;
}

/**
 * Mixxx-style transition: the crossfade lasts the shorter of A's outro and B's intro. When A's outro is the shorter one,
 * A's last musical pattern is looped once more so B's light opening can play out over it instead of over silence.
 * Factors are tick factors (>1 plays slower, so sections last longer).
 */
export function planTransition(a: TrackAnalysis, b: TrackAnalysis | undefined, factorA: number, factorB: number, minSeconds: number, maxSeconds: number): TransitionPlan {
  const outroSeconds = Math.max(0, (a.outro.endMs - a.outro.start.ms) / 1000) * factorA;
  const introSeconds = b ? Math.max(0, (b.intro.endMs - b.intro.start.ms) / 1000) * factorB : 0;
  const last = a.steps[lastMusicalStep(a)];
  const lastSeconds = last ? (last.durationMs / 1000) * factorA : 0;
  const wanted = introSeconds > outroSeconds ? Math.min(introSeconds, outroSeconds + lastSeconds) : introSeconds || outroSeconds;
  const seconds = wanted > 0 ? Math.min(maxSeconds, Math.max(minSeconds, wanted)) : maxSeconds;
  const extendOrder = seconds > outroSeconds + 0.05 && last ? last.order : -1;
  return { seconds, extendOrder };
}

/** Order of the last music in the track: repeating it keeps the track going, or -1 when the analysis is empty. */
export function lastMusicalOrder(a: TrackAnalysis): number {
  return a.steps[lastMusicalStep(a)]?.order ?? -1;
}

/** Index of the last step with notes (before trailing silence or the loop back). */
function lastMusicalStep(a: TrackAnalysis): number {
  for (let i = a.steps.length - 1; i >= 0; i--) if (a.steps[i].firstSoundRow >= 0) return i;
  return a.steps.length - 1;
}

/**
 * Whether the start of `order` should trigger the mix: from the step before the outro (the incoming deck then starts on
 * the next pattern boundary, the outro start), or for a cut from the last musical step. Later steps trigger too, in
 * case a trigger was missed.
 */
export function shouldTriggerMix(a: TrackAnalysis, order: number, cut = false): boolean {
  const from = cut ? lastMusicalStep(a) : Math.max(0, a.outro.start.step - 1);
  return a.steps.some((step, index) => index >= from && step.order === order);
}

/**
 * Where a cut on the beat lands: two beats after the beat of the last note, inside the last musical step (a full bar
 * left an audible gap after short final notes). Null when that is past the step's end; the cut then happens on the
 * step's boundary (shouldTriggerMix with cut).
 */
export function cutPoint(a: TrackAnalysis): { order: number; row: number } | null {
  const step = a.steps[lastMusicalStep(a)];
  if (!step || step.lastSoundRow < 0) return null;
  const row = step.lastSoundRow - (step.lastSoundRow % ROWS_PER_BEAT) + CUT_AFTER_BEATS * ROWS_PER_BEAT;
  return row < step.endRow ? { order: step.order, row } : null;
}
