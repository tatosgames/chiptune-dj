/**
 * Auto DJ analysis for engines that only give audio (console decoders), built from a render of the track: the beat grid
 * (BPM and where the beats and bars fall), intro and outro from the loudness per bar, and the key and likely musical
 * roles from the notes the chip voices play (when the decoder reports them). The result has the same shape as
 * src/dj/analysis.ts, on the time timeline of console decks: one step per segment, rows in seconds.
 *
 * Pure and synchronous: feed it hop by hop (src/audio/console-analysis.ts renders the track off the audio thread).
 */
import { PitchHistogram } from './key';
import { NoteProfile } from './note-profile';
import type { SongStep, TrackAnalysis } from './analysis';
import type { ChannelRole } from './roles';

/** Where the beats fall: one beat every `periodMs`, beats at `firstMs + k * periodMs`, a bar starting at `downbeatMs`. */
export interface BeatGrid {
  bpm: number;
  periodMs: number;
  firstMs: number;
  downbeatMs: number;
  /** 0..1: how clearly the audio repeats at this period. */
  confidence: number;
}

/** Slowest and fastest tempo considered, and the tempo the search leans towards (most dance and game music). */
const MIN_BPM = 60;
const MAX_BPM = 200;
const PREFERRED_BPM = 125;
const MIN_CONFIDENCE = 0.12;
const BEATS_PER_BAR = 4;
const MAX_INTRO_BARS = 16;
const MAX_OUTRO_BARS = 16;
const DEFAULT_OUTRO_BARS = 8;
/** Sections an intro lasts when the track starts at full energy. */
const DEFAULT_INTRO_SECTIONS = 4;
const INTRO_ENERGY = 0.6;
const OUTRO_ENERGY = 0.7;
/** Quieter than the loudest second by this much counts as silence. */
const SILENCE_DB = 45;
/** Seconds per section when no beat grid is found. */
const FALLBACK_SECTION_S = 2;
/** A meter reports the instantaneous pitch, which can fluctuate during vibrato or pitch bends. */
const STABLE_PITCH_MS = 30;
const ADJACENT_PITCH_MS = 75;

interface MeterNotes {
  profile: NoteProfile;
  settled: number;
  candidate: number;
  sinceMs: number;
}

export class AudioAnalyzer {
  /** Frames per analysis hop. */
  readonly hop: number;
  private readonly energy: number[] = [];
  private readonly high: number[] = [];
  private readonly meterOnset: number[] = [];
  private acc = 0;
  private accHigh = 0;
  private count = 0;
  private last = 0;
  private hopMeter = 0;
  private prevLevel: number[] = [];
  private prevNote: number[] = [];
  private readonly histogram = new PitchHistogram();
  private metered = false;
  private meterFrames = 0;
  private readonly voiceNotes: MeterNotes[] = [];

  constructor(private readonly rate: number, private readonly knownRoles?: readonly (ChannelRole | null)[]) {
    this.hop = Math.max(64, Math.round(rate / 100));
  }

  get hopMs(): number {
    return (this.hop * 1000) / this.rate;
  }

  /** Stereo samples in -1..1. */
  addAudio(left: Float32Array, right: Float32Array, n: number): void {
    for (let i = 0; i < n; i++) {
      const s = (left[i] + right[i]) * 0.5;
      const d = s - this.last;
      this.last = s;
      this.acc += s * s;
      this.accHigh += d * d;
      if (++this.count === this.hop) {
        this.energy.push(this.acc / this.hop);
        this.high.push(this.accHigh / this.hop);
        this.meterOnset.push(this.hopMeter);
        this.hopMeter = 0;
        this.acc = this.accHigh = this.count = 0;
      }
    }
  }

  /**
   * Chip voice state after a render: level 0..64 and note (0-based semitones, -1 when unpitched). A voice that starts a
   * note or gets clearly louder is an onset; sounding notes feed the key histogram, weighted by level and time.
   */
  addMeters(channels: readonly { volume: number; note: number }[], frames: number): void {
    const seconds = frames / this.rate;
    const startMs = (this.meterFrames * 1000) / this.rate;
    this.meterFrames += frames;
    const endMs = (this.meterFrames * 1000) / this.rate;
    for (let ch = 0; ch < channels.length; ch++) {
      const { volume, note } = channels[ch];
      const before = this.prevLevel[ch] ?? 0;
      if (volume > 0 && (volume > before * 1.5 + 4 || (note >= 0 && note !== this.prevNote[ch]))) {
        this.hopMeter += volume / 64;
      }
      if (volume > 0 && note >= 0) {
        this.histogram.add(ch, note, volume * seconds);
        this.metered = true;
      }
      if (!this.knownRoles?.[ch]) {
        const pitch = volume > 0 && Number.isInteger(note) && note >= 0 ? note : -1;
        this.trackVoiceNote(ch, pitch, startMs, endMs);
      }
      this.prevLevel[ch] = volume;
      this.prevNote[ch] = volume > 0 ? note : -1;
    }
  }

  private trackVoiceNote(ch: number, pitch: number, startMs: number, endMs: number): void {
    let voice = this.voiceNotes[ch];
    if (!voice) {
      if (pitch < 0) return;
      this.voiceNotes[ch] = voice = { profile: new NoteProfile(), settled: -1, candidate: pitch, sinceMs: startMs };
    } else if (voice.candidate !== pitch) {
      voice.candidate = pitch;
      voice.sinceMs = startMs;
    }
    if (pitch === voice.settled) return;
    const adjacent = pitch >= 0 && voice.settled >= 0 && Math.abs(voice.settled - pitch) === 1;
    if (endMs - voice.sinceMs < (adjacent ? ADJACENT_PITCH_MS : STABLE_PITCH_MS)) return;
    voice.settled = pitch;
    if (pitch >= 0) voice.profile.add(pitch, voice.sinceMs);
    else voice.profile.release(voice.sinceMs);
  }

  /** The analysis of everything added so far. `segmentSeconds` is the console timeline's step length. */
  finish(durationMs: number, segmentSeconds: number): TrackAnalysis {
    const hopMs = this.hopMs;
    const hops = this.energy.length;
    const db = this.energy.map((e) => 10 * Math.log10(1e-12 + e));
    const peakDb = 10 * Math.log10(1e-12 + Math.max(0, ...secondMeans(this.energy, Math.round(1000 / hopMs))));
    const loud = (h: number) => db[h] > peakDb - SILENCE_DB;
    let first = 0;
    while (first < hops && !loud(first)) first++;
    let last = hops - 1;
    while (last > first && !loud(last)) last--;
    const firstSoundMs = first < hops ? first * hopMs : 0;
    const lastSoundMs = first < hops ? Math.min(durationMs, (last + 1) * hopMs) : durationMs;

    const beat = this.beatGrid(onsetStrength(this.energy, this.high, this.meterOnset), hopMs);
    // Sections: bars on the beat grid, or fixed windows without one.
    const sectionMs = beat ? beat.periodMs * BEATS_PER_BAR : FALLBACK_SECTION_S * 1000;
    const origin = beat ? beat.downbeatMs - Math.ceil(beat.downbeatMs / sectionMs) * sectionMs : 0;
    const sections: { startMs: number; energy: number }[] = [];
    for (let start = origin; start < durationMs; start += sectionMs) {
      const from = Math.max(0, Math.floor(start / hopMs));
      const to = Math.min(hops, Math.floor((start + sectionMs) / hopMs));
      let sum = 0;
      for (let h = from; h < to; h++) sum += this.energy[h];
      sections.push({ startMs: Math.max(0, start), energy: to > from ? Math.sqrt(sum / (to - from)) : 0 });
    }
    const loudest = Math.max(1e-9, ...sections.map((s) => s.energy));
    for (const s of sections) s.energy /= loudest;
    const firstIdx = Math.max(0, sections.findIndex((s) => s.startMs + sectionMs > firstSoundMs));
    let lastIdx = sections.length - 1;
    while (lastIdx > firstIdx && sections[lastIdx].startMs >= lastSoundMs) lastIdx--;
    const music = sections.slice(firstIdx, lastIdx + 1).map((s) => s.energy);
    const median = medianOf(music);

    // Intro: from the bar of the first sound until the energy reaches 60% of the median, at most 16 bars.
    const introStartMs = beat ? Math.max(0, snapDown(firstSoundMs + 1, beat.firstMs, beat.periodMs)) : firstSoundMs;
    let introEnd = firstIdx;
    while (introEnd < lastIdx && introEnd - firstIdx < MAX_INTRO_BARS && sections[introEnd].energy < median * INTRO_ENERGY) introEnd++;
    if (introEnd === firstIdx) introEnd = Math.min(lastIdx, firstIdx + DEFAULT_INTRO_SECTIONS);
    const introEndMs = Math.max(introStartMs, sections[introEnd]?.startMs ?? introStartMs);

    // Outro: the quieter tail before the music ends, at most 16 bars; a track that stays busy gets its last 8 bars.
    let outroStart = lastIdx;
    while (outroStart > introEnd && lastIdx - outroStart < MAX_OUTRO_BARS - 1 && sections[outroStart - 1].energy <= median * OUTRO_ENERGY) outroStart--;
    if (outroStart === lastIdx) outroStart = Math.max(introEnd, lastIdx - (DEFAULT_OUTRO_BARS - 1));
    const outroStartMs = sections[outroStart]?.startMs ?? Math.max(0, lastSoundMs - 8000);

    const segmentMs = segmentSeconds * 1000;
    const point = (ms: number) => {
      const step = Math.max(0, Math.floor(ms / segmentMs));
      return { step, row: (ms - step * segmentMs) / 1000, ms };
    };
    const steps: SongStep[] = [];
    for (let start = 0, i = 0; start < durationMs; start += segmentMs, i++) {
      const end = Math.min(durationMs, start + segmentMs);
      const inside = sections.filter((s) => s.startMs >= start && s.startMs < end);
      const energy = inside.length ? inside.reduce((sum, s) => sum + s.energy, 0) / inside.length : 0;
      const sounding = end > firstSoundMs && start < lastSoundMs;
      steps.push({
        order: i, pattern: i, startRow: 0, endRow: Math.ceil((end - start) / 1000), startMs: start, durationMs: end - start,
        notes: 0, activeChannels: 0, energy,
        firstSoundRow: sounding ? Math.max(0, Math.floor((firstSoundMs - start) / 1000)) : -1,
        lastSoundRow: sounding ? Math.min(Math.ceil((end - start) / 1000) - 1, Math.floor((lastSoundMs - start) / 1000)) : -1,
        rowMs: 1000,
      });
    }
    const mean = (from: number, to: number) => {
      const slice = sections.slice(from, Math.max(from + 1, to));
      return slice.length ? slice.reduce((sum, s) => sum + s.energy, 0) / slice.length : 0;
    };
    const key = this.metered ? this.histogram.detect() : undefined;
    const estimates = this.prevLevel.map((_, ch) => {
      const profile = this.voiceNotes[ch]?.profile;
      profile?.release((this.meterFrames * 1000) / this.rate);
      return profile?.estimate();
    });
    return {
      steps,
      loopsTo: -1,
      durationMs,
      firstSoundMs,
      lastSoundMs,
      intro: { start: point(introStartMs), endMs: introEndMs },
      outro: { start: point(outroStartMs), endMs: Math.max(outroStartMs, lastSoundMs) },
      introEnergy: mean(firstIdx, introEnd),
      outroEnergy: mean(outroStart, lastIdx + 1),
      roles: estimates.map((estimate) => estimate?.role ?? null),
      roleConfidence: estimates.map((estimate) => estimate?.confidence ?? 0),
      ...(key ? { key } : {}),
      ...(beat ? { beat } : {}),
    };
  }

  /**
   * Tempo from the autocorrelation of the onset strength, leaning towards PREFERRED_BPM, then period and beat phase
   * refined together and the bar phase, from comb sums over the whole track.
   */
  private beatGrid(onset: Float32Array, hopMs: number): BeatGrid | undefined {
    const n = onset.length;
    const minLag = Math.floor(60000 / MAX_BPM / hopMs);
    const maxLag = Math.ceil(60000 / MIN_BPM / hopMs);
    if (n < maxLag * 8) return undefined;
    let zero = 0;
    for (let t = 0; t < n; t++) zero += onset[t] * onset[t];
    if (zero <= 0) return undefined;
    const acf = new Float32Array(maxLag * 3 + 2);
    for (let lag = Math.floor(minLag / 2) - 1; lag < acf.length && lag < n; lag++) {
      if (lag < 1) continue;
      let sum = 0;
      for (let t = lag; t < n; t++) sum += onset[t] * onset[t - lag];
      acf[lag] = sum / (n - lag) / (zero / n);
    }
    const at = (x: number) => {
      const i = Math.floor(x);
      const f = x - i;
      return (acf[i] ?? 0) * (1 - f) + (acf[i + 1] ?? 0) * f;
    };
    let best = -Infinity;
    let bestLag = 0;
    for (let lag = minLag; lag <= maxLag; lag++) {
      const bpm = 60000 / (lag * hopMs);
      const prior = Math.exp(-0.5 * (Math.log2(bpm / PREFERRED_BPM) / 0.8) ** 2);
      // A beat also repeats at two beats and splits into eighths; a lag whose triple correlates is more likely a
      // dotted value (2/3 or 3/2 of the beat), the usual mistake on swung and shuffled chip music. Weights tuned on
      // the catalog tracks with a reference tempo (NOTES.md).
      const score = (acf[lag] + 0.5 * at(lag * 2) + 0.25 * at(lag / 2) - 0.5 * at(lag * 3)) * prior;
      if (score > best) { best = score; bestLag = lag; }
    }
    if (!bestLag) return undefined;
    const a = acf[bestLag - 1], b = acf[bestLag], c = acf[bestLag + 1];
    const denom = a - 2 * b + c;
    const shift = denom < 0 ? Math.max(-0.5, Math.min(0.5, (a - c) / (2 * denom))) : 0;
    const coarse = bestLag + shift;
    const confidence = Math.max(0, Math.min(1, b));
    if (confidence < MIN_CONFIDENCE) return undefined;

    // Period and beat phase together: the comb of beats that collects the most onset strength. Searching the period
    // finely around the autocorrelation peak keeps the beats in phase across the whole track (0.1% of drift is a
    // tenth of a beat after a hundred beats).
    let period = coarse;
    let bestPhase = 0;
    let bestSum = -Infinity;
    for (let p = coarse * 0.99; p <= coarse * 1.01; p += coarse * 0.0005) {
      const steps = Math.max(1, Math.round(p * 2));
      for (let k = 0; k < steps; k++) {
        const phase = (k / steps) * p;
        let sum = 0;
        for (let t = phase; t < n; t += p) sum += onset[Math.round(t)] ?? 0;
        if (sum > bestSum) { bestSum = sum; bestPhase = phase; period = p; }
      }
    }
    // Bar phase: of the four beats, the one whose bar comb is strongest (accents and chord changes land on the one).
    let downbeat = bestPhase;
    let barSum = -Infinity;
    for (let j = 0; j < BEATS_PER_BAR; j++) {
      const phase = bestPhase + j * period;
      let sum = 0;
      for (let t = phase; t < n; t += period * BEATS_PER_BAR) sum += onset[Math.round(t)] ?? 0;
      if (sum > barSum) { barSum = sum; downbeat = phase; }
    }
    const periodMs = period * hopMs;
    return {
      bpm: Math.round((60000 / periodMs) * 100) / 100, periodMs, firstMs: bestPhase * hopMs, downbeatMs: downbeat * hopMs, confidence,
    };
  }
}

/** Onset strength per hop: rises in loudness and in high-frequency energy (noise drums), plus chip note starts. */
function onsetStrength(energy: number[], high: number[], meter: number[]): Float32Array {
  const n = energy.length;
  const out = new Float32Array(n);
  const flux = (values: number[]) => {
    const f = new Float32Array(n);
    let sum = 0;
    for (let t = 1; t < n; t++) {
      const d = Math.log10(1e-9 + values[t]) - Math.log10(1e-9 + values[t - 1]);
      f[t] = d > 0 ? d : 0;
      sum += f[t];
    }
    return { f, mean: sum / Math.max(1, n) };
  };
  const loud = flux(energy);
  const hf = flux(high);
  let meterMean = 0;
  for (const m of meter) meterMean += m;
  meterMean /= Math.max(1, n);
  for (let t = 0; t < n; t++) {
    out[t] = loud.f[t] / (loud.mean || 1) + hf.f[t] / (hf.mean || 1) + (meterMean > 0 ? (0.5 * meter[t]) / meterMean : 0);
  }
  let mean = 0;
  for (let t = 0; t < n; t++) mean += out[t];
  mean /= Math.max(1, n);
  for (let t = 0; t < n; t++) out[t] -= mean;
  return out;
}

/** Mean energy of each whole second. */
function secondMeans(energy: number[], perSecond: number): number[] {
  const out: number[] = [];
  for (let i = 0; i + perSecond <= energy.length; i += perSecond) {
    let sum = 0;
    for (let j = i; j < i + perSecond; j++) sum += energy[j];
    out.push(sum / perSecond);
  }
  return out.length ? out : [Math.max(0, ...energy)];
}

function snapDown(ms: number, gridMs: number, periodMs: number): number {
  return gridMs + Math.floor((ms - gridMs) / periodMs) * periodMs;
}

function medianOf(values: number[]): number {
  if (!values.length) return 0;
  const v = [...values].sort((a, b) => a - b);
  return v[Math.floor(v.length / 2)];
}
