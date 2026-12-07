/**
 * Track loudness for volume matching between songs (like ReplayGain or Apple's Sound Check, measured on the fly).
 *
 * The meter takes the mono mix through a gentle high-pass (bass carries a lot of energy but sounds less loud), cuts it
 * into ~21 ms blocks and averages the mean square of the blocks that are not near-silent, so pauses and fade-outs do
 * not make a song look quiet. The result is in dB relative to full scale (0 dB = a full-scale square wave).
 */

/** Blocks quieter than this are pauses and are left out of the average. */
const GATE_DB = -50;
const HIGHPASS_HZ = 150;
const BLOCK_SECONDS = 0.02133;

/** Loudness every track is brought to: the median of the bundled collection's whole songs (-21.8 dB). */
export const TARGET_DB = -22;
/** The correction stays within these bounds: a very quiet track is not pushed into the limiter. */
const MAX_BOOST_DB = 9;
const MAX_CUT_DB = 12;

export class LoudnessMeter {
  private readonly a: number;
  private readonly blockFrames: number;
  private prevIn = 0;
  private prevOut = 0;
  private blockSum = 0;
  private blockCount = 0;
  private gatedSum = 0;
  private gatedBlocks = 0;
  /** Frames seen, silent or not. */
  frames = 0;

  constructor(readonly sampleRate: number) {
    const rc = 1 / (2 * Math.PI * HIGHPASS_HZ);
    this.a = rc / (rc + 1 / sampleRate);
    this.blockFrames = Math.max(1, Math.round(sampleRate * BLOCK_SECONDS));
  }

  add(left: Float32Array, right: Float32Array, n = left.length): void {
    for (let i = 0; i < n; i++) {
      const x = (left[i] + right[i]) * 0.5;
      const y = this.a * (this.prevOut + x - this.prevIn);
      this.prevIn = x;
      this.prevOut = y;
      this.blockSum += y * y;
      if (++this.blockCount === this.blockFrames) {
        const ms = this.blockSum / this.blockCount;
        if (ms > 10 ** (GATE_DB / 10)) {
          this.gatedSum += ms;
          this.gatedBlocks++;
        }
        this.blockSum = 0;
        this.blockCount = 0;
      }
    }
    this.frames += n;
  }

  /** Seconds of non-silent audio measured so far. */
  get loudSeconds(): number {
    return (this.gatedBlocks * this.blockFrames) / this.sampleRate;
  }

  /** Loudness in dB, or null before any non-silent audio. */
  get db(): number | null {
    return this.gatedBlocks ? 10 * Math.log10(this.gatedSum / this.gatedBlocks) : null;
  }
}

/** Linear gain that brings a track measured at `db` to the target loudness. */
export function trimGain(db: number): number {
  const correction = Math.max(-MAX_CUT_DB, Math.min(MAX_BOOST_DB, TARGET_DB - db));
  return 10 ** (correction / 20);
}
