type ClockSlot = 'pause' | 'fade' | 'settle' | 'swap';

export class PlayerClock {
  private readonly timers: Record<ClockSlot, ReturnType<typeof setTimeout> | null> = {
    pause: null, fade: null, settle: null, swap: null,
  };

  constructor(private readonly context: Pick<BaseAudioContext, 'state' | 'currentTime'>) {}

  pending(slot: ClockSlot): boolean {
    return this.timers[slot] !== null;
  }

  /**
   * Runs the step with audio time. Return the next audio time, or null to stop.
   * A suspended context delays the step even when wall time advances.
   */
  run(slot: ClockSlot, step: (now: number) => number | null): void {
    this.cancel(slot);
    const run = () => {
      this.timers[slot] = null;
      if (this.context.state !== 'running') {
        this.timers[slot] = setTimeout(run, 80);
        return;
      }
      const at = step(this.context.currentTime);
      if (at !== null) {
        const delay = Math.max(4, Math.min((at - this.context.currentTime) * 1000, 80));
        this.timers[slot] = setTimeout(run, delay);
      }
    };
    run();
  }

  cancel(slot: ClockSlot): void {
    const timer = this.timers[slot];
    if (timer) clearTimeout(timer);
    this.timers[slot] = null;
  }
}
