import { describe, expect, it } from 'vitest';
import { TRANSITION_MODES, transitionLevels, type TransitionKind } from '../src/dj/transitions';

const OPEN = 20000;
const kinds = TRANSITION_MODES.filter((mode): mode is TransitionKind => mode !== 'auto');

describe('manual fader curves', () => {
  it.each(kinds)('%s: only the outgoing track at the start, only the incoming one at the end', (kind) => {
    const start = transitionLevels(kind, 0, OPEN);
    const end = transitionLevels(kind, 1, OPEN);
    expect(start.outGain).toBeCloseTo(1);
    // A channel swap opens the deck at once: its channels are still muted.
    expect(start.inGain).toBeCloseTo(kind === 'swap' ? 1 : 0);
    expect(end.outGain).toBeCloseTo(0);
    expect(end.inGain).toBeCloseTo(1);
    expect(end.lowpass).toBeCloseTo(OPEN);
    expect(end.lowpassQ).toBeCloseTo(0.707);
    expect(start.echoSend).toBe(0);
    expect(end.echoSend).toBe(0);
  });

  it('cut switches once, halfway', () => {
    expect(transitionLevels('cut', 0.49, OPEN)).toMatchObject({ outGain: 1, inGain: 0 });
    expect(transitionLevels('cut', 0.5, OPEN)).toMatchObject({ outGain: 0, inGain: 1 });
  });

  it('echo keeps the send open while the dry track leaves', () => {
    expect(transitionLevels('echo', 0.75, OPEN)).toMatchObject({ outGain: 0, echoSend: 0.9 });
  });
});
