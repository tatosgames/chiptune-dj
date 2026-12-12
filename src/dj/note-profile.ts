import type { ChannelRole } from './roles';

export interface RoleEstimate {
  role: ChannelRole;
  /** Heuristic strength, not a calibrated probability. Note-only evidence stays below 0.85. */
  confidence: number;
}

/** One monophonic lane. Keep counts, never the full event stream. Both engines use C-0 = 0. */
export class NoteProfile {
  private readonly pitches = new Uint32Array(128);
  private readonly gaps = new Map<number, number>();
  private readonly instruments = new Map<number, number>();
  private count = 0;
  private distinct = 0;
  private low = 0;
  private high = 0;
  private steps = 0;
  private repeats = 0;
  private held = 0;
  private lastPitch = -1;
  private lastTime = -1;
  private sounding = false;

  add(pitch: number, timeMs: number, instrument?: number): void {
    if (!Number.isInteger(pitch) || pitch < 0 || pitch >= this.pitches.length) return;
    this.release(timeMs);
    if (this.lastTime >= 0) {
      const interval = Math.abs(pitch - this.lastPitch);
      if (!interval) this.repeats++;
      else if (interval <= 5) this.steps++;
      // Group nearby inter-onset intervals. Ignore long rests and very fast pitch slides.
      const gap = Math.round((timeMs - this.lastTime) / 25);
      if (gap >= 3 && gap <= 40) this.gaps.set(gap, (this.gaps.get(gap) ?? 0) + 1);
    }
    if (instrument !== undefined) this.instruments.set(instrument, (this.instruments.get(instrument) ?? 0) + 1);
    if (!this.pitches[pitch]++) this.distinct++;
    if (pitch < 36) this.low++;
    if (pitch >= 48) this.high++;
    this.count++;
    this.lastTime = timeMs;
    this.lastPitch = pitch;
    this.sounding = true;
  }

  release(timeMs: number): void {
    if (this.sounding && timeMs - this.lastTime >= 700) this.held++;
    this.sounding = false;
  }

  estimate(total = this.count): RoleEstimate | null {
    const n = this.count;
    if (n < 16 || n < total * 0.8) return null;
    const regular = Math.max(0, ...this.gaps.values()) / (n - 1);
    const repeated = this.repeats / (n - 1);
    const steps = this.steps / (n - 1);
    const dominant = Math.max(0, ...this.instruments.values()) / n;
    // A regularly retriggered tracker sample is a percussion candidate. Meter pitch
    // alone cannot tell a chip ostinato from a drum, so require a sample identity.
    if (dominant >= 0.8 && repeated >= 0.85 && regular >= 0.55 && this.held < n * 0.1) {
      return { role: 'percussion', confidence: 0.6 + 0.15 * regular };
    }
    if (this.instruments.size && dominant < 0.7) return null;
    if (this.distinct < 4 || repeated > 0.75) return null;
    // Sample tuning can shift an entire tracker part. Require both register and movement.
    if (this.low >= n * 0.8 && steps >= 0.25 && this.held < n * 0.5) {
      return { role: 'bass', confidence: 0.6 + 0.2 * this.low / n };
    }
    if (this.held >= n * 0.65 && steps >= 0.35 && this.low < n * 0.25) {
      return { role: 'pad', confidence: 0.6 + 0.15 * this.held / n };
    }
    if (this.distinct >= 7 && this.high >= n * 0.65 && steps >= 0.55 && regular < 0.85) {
      return { role: 'lead', confidence: 0.6 + 0.2 * steps };
    }
    return null;
  }
}
