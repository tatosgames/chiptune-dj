/**
 * Transition styles for the Auto DJ, after djay's Automix transitions.
 *
 * - fade:   equal-power crossfade.
 * - filter: the outgoing track is thinned out by a rising high-pass while the incoming one opens from a low-pass.
 * - echo:   the outgoing track is sent into a beat-synced echo and drops out; its tail rings over the incoming one.
 * - cut:    hard switch on the beat, at the end of the outgoing track's music (no overlap, so no key or tempo clash).
 * - swap:   both play at full level while the incoming channels enter one by one and the outgoing ones drop out.
 *
 * 'auto' picks one per mix from the energy at both ends, the tempo match and the key compatibility.
 */

import { crossfadeGains } from './tempo';

export type TransitionKind = 'fade' | 'filter' | 'echo' | 'cut' | 'swap';
export type TransitionMode = 'auto' | TransitionKind;

export const TRANSITION_MODES: readonly TransitionMode[] = ['auto', 'fade', 'filter', 'echo', 'cut', 'swap'];

export const TRANSITION_LABELS: Record<TransitionMode, string> = {
  auto: 'Automatic',
  fade: 'Fade',
  filter: 'Filter',
  echo: 'Echo out',
  cut: 'Cut on the beat',
  swap: 'Channel swap',
};

export interface TransitionContext {
  /** Mean energy 0..1 of the outgoing outro and of the incoming intro (src/dj/analysis.ts); undefined if unknown. */
  outroEnergy?: number;
  introEnergy?: number;
  /** The tempos were beat-matched. */
  matched: boolean;
  /** Key compatibility 0..1 (src/dj/key.ts); 0.5 when a key is unknown. */
  keyCompatibility: number;
  /** Both decks expose channels that can be muted one by one (tracker or MIDI). */
  channels: boolean;
  /** Time-based decks (console formats) and manual seeks only support a plain fade. */
  fadeOnly?: boolean;
}

const HIGH = 0.55;

/** The transition 'auto' plays for a pair of tracks. */
export function chooseTransition(c: TransitionContext): TransitionKind {
  if (c.fadeOnly) return 'fade';
  const out = c.outroEnergy ?? 0.5;
  const inn = c.introEnergy ?? 0.5;
  const hiOut = out >= HIGH;
  const hiIn = inn >= HIGH;
  const clash = c.keyCompatibility < 0.5;
  // Without beat matching any long overlap drifts: hide it in an echo tail, or cut when the next track starts strong.
  if (!c.matched) return hiIn ? 'cut' : 'echo';
  // Clashing keys: keep the overlap short and thin.
  if (clash) return hiOut && hiIn ? 'cut' : hiOut ? 'echo' : 'filter';
  if (hiOut && hiIn) return c.keyCompatibility >= 0.9 && c.channels ? 'swap' : 'cut';
  if (hiOut) return 'filter';
  if (hiIn && c.channels) return 'swap';
  return 'fade';
}

/** The kind actually played: a fixed choice falls back to a fade where it cannot work. */
export function resolveTransition(mode: TransitionMode, c: TransitionContext): TransitionKind {
  if (c.fadeOnly) return 'fade';
  if (mode === 'auto') return chooseTransition(c);
  if (mode === 'swap' && !c.channels) return 'fade';
  return mode;
}

/** What a transition does to both decks at one position of the manual fader. Same shapes as Mixer.crossfade. */
export interface TransitionLevels {
  outGain: number;
  inGain: number;
  /** High-pass on the outgoing deck and low-pass on the incoming one (filter). */
  highpass: number;
  highpassQ: number;
  lowpass: number;
  lowpassQ: number;
  /** Echo send of the outgoing deck (echo). */
  echoSend: number;
}

/** `open` is the low-pass frequency that lets everything through. */
export function transitionLevels(kind: TransitionKind, position: number, open: number): TransitionLevels {
  const t = Math.min(1, Math.max(0, position));
  const gains = crossfadeGains(t);
  const levels: TransitionLevels = {
    outGain: gains.out, inGain: gains.in, highpass: 10, highpassQ: 0.707, lowpass: open, lowpassQ: 0.707, echoSend: 0,
  };
  if (kind === 'filter') {
    levels.highpass = 30 * (2500 / 30) ** t;
    levels.highpassQ = 4;
    levels.lowpass = 220 * (open / 220) ** t;
    levels.lowpassQ = 2 + (0.707 - 2) * t;
  } else if (kind === 'echo') {
    levels.outGain = Math.min(1, Math.max(0, (0.75 - t) * 4));
    levels.echoSend = 0.9 * Math.min(1, t * 2, (1 - t) * 4);
  } else if (kind === 'cut') {
    // One switch, halfway along the fader.
    levels.outGain = t < 0.5 ? 1 : 0;
    levels.inGain = 1 - levels.outGain;
  } else if (kind === 'swap') {
    // The Player mutes the channels one by one; the outgoing deck closes once all of them are silent.
    levels.outGain = Math.min(1, (1 - t) * 40);
    levels.inGain = 1;
  }
  return levels;
}

/** Cut on the beat: a 30 ms switch, short enough to sound immediate without a click. */
export const CUT_SECONDS = 0.03;

/**
 * Order in which the incoming channels enter (and outgoing ones leave) during a swap: start from the middle
 * channels and alternate outwards, so the texture changes gradually instead of left to right.
 */
export function swapOrder(channels: number): number[] {
  const out: number[] = [];
  const mid = (channels - 1) / 2;
  const idx = Array.from({ length: channels }, (_, i) => i).sort((a, b) => Math.abs(a - mid) - Math.abs(b - mid) || a - b);
  for (const i of idx) out.push(i);
  return out;
}

/**
 * Swap schedule: mask k (0-based) applies at (k + 1)/steps of the transition. Incoming channels are unmuted a step ahead
 * of outgoing ones being muted; the last mask has every outgoing channel muted and every incoming one open.
 */
export function swapMasks(outChannels: number, inChannels: number, steps: number): { outMuted: boolean[]; inMuted: boolean[] }[] {
  const outOrder = swapOrder(outChannels);
  const inOrder = swapOrder(inChannels).reverse();
  const masks: { outMuted: boolean[]; inMuted: boolean[] }[] = [];
  for (let k = 1; k <= steps; k++) {
    // Incoming channels enter a little ahead of the outgoing ones leaving, so the texture never thins to a gap.
    const outCount = Math.floor((outChannels * k) / steps);
    const inCount = Math.ceil((inChannels * k) / steps);
    const outMuted = new Array(outChannels).fill(false);
    const inMuted = new Array(inChannels).fill(true);
    for (let i = 0; i < outCount; i++) outMuted[outOrder[i]] = true;
    for (let i = 0; i < inCount; i++) inMuted[inOrder[i]] = false;
    masks.push({ outMuted, inMuted });
  }
  return masks;
}
