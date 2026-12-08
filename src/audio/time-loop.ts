/**
 * Loop for tracks without patterns (console formats): the first pass is recorded from the engine and then replayed
 * from memory, so it is sample exact on every format and costs nothing while it repeats. The engine stays where the
 * first pass ended; releasing the loop continues from there.
 *
 * Seams: the recording runs SEAM frames past the loop end, and that tail is crossfaded into the head, so the last
 * frame of the loop flows into the first. Releasing crossfades from the loop back to the engine over SEAM frames.
 */
export const LOOP_SEAM_FRAMES = 256;

/** Longest loop kept in memory (about 6 MB at 48 kHz). */
export const LOOP_MAX_SECONDS = 16;

type Phase = 'recording' | 'tail' | 'playing' | 'releasing' | 'done';

export class TimeLoop {
  readonly length: number;
  private readonly left: Float32Array;
  private readonly right: Float32Array;
  private phase: Phase = 'recording';
  /** Frames written while recording, then the playback index. */
  private pos = 0;
  private released = 0;

  constructor(lengthFrames: number) {
    this.length = Math.max(LOOP_SEAM_FRAMES * 2, Math.floor(lengthFrames));
    this.left = new Float32Array(this.length + LOOP_SEAM_FRAMES);
    this.right = new Float32Array(this.length + LOOP_SEAM_FRAMES);
  }

  /** True while the output needs fresh engine audio (recording the first pass, or blending back to it). */
  get needsEngine(): boolean { return this.phase !== 'playing'; }
  get done(): boolean { return this.phase === 'done'; }
  /** True once the loop repeats (the engine no longer advances). */
  get repeating(): boolean { return this.phase === 'playing' || this.phase === 'releasing'; }

  /** Stops repeating: the next frames blend back to the engine, then the loop is done. */
  release(): void {
    if (this.phase === 'playing') {
      this.phase = 'releasing';
      this.released = 0;
    } else if (this.phase !== 'releasing') {
      this.phase = 'done';
    }
  }

  /**
   * Produces n frames into outL/outR. `engineL/engineR` hold n frames of engine audio when `needsEngine` was true
   * before the call; otherwise they are ignored and may be empty.
   */
  process(engineL: Float32Array, engineR: Float32Array, outL: Float32Array, outR: Float32Array, n: number): void {
    const { left, right, length } = this;
    for (let i = 0; i < n; i++) {
      switch (this.phase) {
        case 'recording':
          left[this.pos] = outL[i] = engineL[i];
          right[this.pos] = outR[i] = engineR[i];
          if (++this.pos === length) this.phase = 'tail';
          break;
        case 'tail': {
          // Tail frame k follows the loop end; blend it into head frame k so the wrap is continuous.
          const k = this.pos - length;
          const g = k / LOOP_SEAM_FRAMES;
          left[k] = outL[i] = engineL[i] * (1 - g) + left[k] * g;
          right[k] = outR[i] = engineR[i] * (1 - g) + right[k] * g;
          if (++this.pos === length + LOOP_SEAM_FRAMES) {
            this.phase = 'playing';
            this.pos = LOOP_SEAM_FRAMES;
          }
          break;
        }
        case 'playing':
          outL[i] = left[this.pos];
          outR[i] = right[this.pos];
          if (++this.pos === length) this.pos = 0;
          break;
        case 'releasing': {
          const g = this.released / LOOP_SEAM_FRAMES;
          outL[i] = left[this.pos] * (1 - g) + engineL[i] * g;
          outR[i] = right[this.pos] * (1 - g) + engineR[i] * g;
          if (++this.pos === length) this.pos = 0;
          if (++this.released === LOOP_SEAM_FRAMES) this.phase = 'done';
          break;
        }
        case 'done':
          outL[i] = engineL[i];
          outR[i] = engineR[i];
          break;
      }
    }
  }
}

/** Energy envelope of recent output, for a beat estimate when the track has no known BPM. */
export class BeatTracker {
  static readonly HOP = 512;
  private readonly env: Float32Array;
  private write = 0;
  private filled = 0;
  private acc = 0;
  private count = 0;

  constructor(private readonly rate: number, seconds = 12) {
    this.env = new Float32Array(Math.ceil((seconds * rate) / BeatTracker.HOP));
  }

  reset(): void {
    this.write = this.filled = this.acc = this.count = 0;
  }

  add(left: Float32Array, right: Float32Array, n: number): void {
    for (let i = 0; i < n; i++) {
      const s = left[i] * left[i] + right[i] * right[i];
      this.acc += s;
      if (++this.count === BeatTracker.HOP) {
        this.env[this.write] = Math.log10(1e-9 + this.acc / BeatTracker.HOP);
        this.write = (this.write + 1) % this.env.length;
        this.filled = Math.min(this.env.length, this.filled + 1);
        this.acc = this.count = 0;
      }
    }
  }

  /** Seconds per beat from the autocorrelation of onsets between 70 and 160 BPM, or 0 when unclear. */
  beatSeconds(): number {
    const hopS = BeatTracker.HOP / this.rate;
    if (this.filled * hopS < 4) return 0;
    const size = this.env.length;
    const start = (this.write - this.filled + size) % size;
    const onset = new Float32Array(this.filled - 1);
    let mean = 0;
    for (let t = 1; t < this.filled; t++) {
      const d = this.env[(start + t) % size] - this.env[(start + t - 1) % size];
      onset[t - 1] = d > 0 ? d : 0;
      mean += onset[t - 1];
    }
    mean /= onset.length;
    for (let t = 0; t < onset.length; t++) onset[t] -= mean;
    let zero = 0;
    for (let t = 0; t < onset.length; t++) zero += onset[t] * onset[t];
    if (zero <= 0) return 0;
    const minLag = Math.floor(60 / 160 / hopS);
    const maxLag = Math.ceil(60 / 70 / hopS);
    let best = 0, bestLag = 0;
    for (let lag = minLag; lag <= maxLag && lag < onset.length / 2; lag++) {
      let sum = 0;
      for (let t = lag; t < onset.length; t++) sum += onset[t] * onset[t - lag];
      const r = sum / (onset.length - lag);
      if (r > best) { best = r; bestLag = lag; }
    }
    if (!bestLag || best / (zero / onset.length) < 0.1) return 0;
    // Parabolic refinement of the peak lag.
    const r = (lag: number) => {
      let sum = 0;
      for (let t = lag; t < onset.length; t++) sum += onset[t] * onset[t - lag];
      return sum / (onset.length - lag);
    };
    const a = r(bestLag - 1), c = r(bestLag + 1);
    const denom = a - 2 * best + c;
    const shift = denom < 0 ? Math.max(-0.5, Math.min(0.5, (a - c) / (2 * denom))) : 0;
    return (bestLag + shift) * hopS;
  }
}

/** Loop length: two bars of 4/4, or one bar when two would be longer than LOOP_MAX_SECONDS. */
export function loopSeconds(beatSeconds: number): number {
  if (!(beatSeconds > 0)) return 4;
  for (const beats of [8, 4, 2, 1]) {
    if (beats * beatSeconds <= LOOP_MAX_SECONDS) return beats * beatSeconds;
  }
  return LOOP_MAX_SECONDS;
}
