/**
 * Position of a transition driven by hand (src/ui/dj-fader.ts): 0 plays only the outgoing track, 1 only the incoming
 * one. It never moves back. Positions change over a short glide, on the audio clock.
 */
export class ManualFade {
  /** The fader is under the user's finger. */
  held = true;
  /** Released before a cut: the switch waits for the next beat of the outgoing track. */
  cutOnBeat = false;
  /** The outgoing console track already repeats its ending. */
  looping = false;
  /** Channel swap step last sent to the decks. */
  swapStep = -1;
  private from: number;
  private to: number;
  private start = 0;
  private end = 0;

  constructor(position = 0) {
    this.from = this.to = position;
  }

  /** Where the running glide ends. */
  get target(): number {
    return this.to;
  }

  at(now: number): number {
    if (now >= this.end) return this.to;
    if (now <= this.start) return this.from;
    return this.from + (this.to - this.from) * (now - this.start) / (this.end - this.start);
  }

  glide(target: number, now: number, seconds: number): void {
    this.from = this.at(now);
    this.to = Math.max(this.from, Math.min(1, target));
    this.start = now;
    this.end = now + seconds;
  }
}
