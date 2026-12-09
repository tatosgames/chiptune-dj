/**
 * Ring of rendered audio shared between a Web Worker that runs a heavy decoder ahead of time
 * (src/audio/stream-producer.ts) and the deck on the audio thread that plays it (src/audio/stream-engine.ts).
 *
 * The audio thread only copies samples out, so a decoder that needs several milliseconds for some blocks (the N64
 * emulator does, in bursts) no longer makes the output drop: the ring holds a fraction of a second rendered ahead.
 *
 * One writer, one reader, no locks. Audio is written in blocks of BLOCK frames; each block carries what the deck
 * shows with it (position, end, voice levels), so the display follows what is heard, not what was rendered.
 * Counters only grow (frames, wrapping at 2^32); a block's slot is its counter modulo the block count, which is a
 * power of two so the wrap stays continuous.
 *
 * A jump or a new track starts an epoch: the reader skips every block of an older epoch, so audio rendered before the
 * jump is never heard.
 */

/** Frames per block: one decoder call, one render quantum. */
export const BLOCK = 128;
/** Voices whose level and note travel with each block. */
export const RING_VOICES = 32;
/** Engine head values (see DeckEngine.head). */
export const HEAD_INTS = 13;

/** Control words. */
export const C_WRITE = 0;
export const C_READ = 1;
/** Zero if the writer is running, otherwise the buffered frame count at which the reader wakes it. */
export const C_WAITING = 2;
export const C_BLOCKS = 3;
/**
 * The epoch the writer can play again from its start (it keeps its starting point), or 0. Set for small decoders with
 * mutes or tempo, until the reader says it heard something of the epoch.
 */
export const C_RESTARTABLE = 4;
const CONTROL_INTS = 5;

/** Per-block words: epoch, end flag (1 = the track ends in this block), head, then level and note per voice. */
export const M_EPOCH = 0;
export const M_ENDED = 1;
export const M_HEAD = 2;
export const M_VOICES = M_HEAD + HEAD_INTS;
export const META_INTS = M_VOICES + RING_VOICES * 2;

/** About this much audio rendered ahead (the block count rounds it up to a power of two). */
const RING_SECONDS = 0.6;

export interface RingViews {
  control: Int32Array;
  meta: Int32Array;
  /** Per block: BLOCK left samples, then BLOCK right samples. */
  audio: Float32Array;
  blocks: number;
}

/** Blocks for a ring at this sample rate: a power of two holding at least RING_SECONDS. */
export function ringBlocks(sampleRate: number): number {
  const needed = Math.ceil((sampleRate * RING_SECONDS) / BLOCK);
  let blocks = 1;
  while (blocks < needed) blocks *= 2;
  return blocks;
}

export function createRing(sampleRate: number): SharedArrayBuffer {
  const blocks = ringBlocks(sampleRate);
  const ring = new SharedArrayBuffer((CONTROL_INTS + blocks * META_INTS + blocks * BLOCK * 2) * 4);
  new Int32Array(ring, 0, CONTROL_INTS)[C_BLOCKS] = blocks;
  return ring;
}

export function ringViews(ring: SharedArrayBuffer): RingViews {
  const control = new Int32Array(ring, 0, CONTROL_INTS);
  const blocks = control[C_BLOCKS];
  const meta = new Int32Array(ring, CONTROL_INTS * 4, blocks * META_INTS);
  const audio = new Float32Array(ring, (CONTROL_INTS + blocks * META_INTS) * 4, blocks * BLOCK * 2);
  return { control, meta, audio, blocks };
}

/** Slot of the block that holds this frame. */
export function slotOf(frame: number, blocks: number): number {
  return Math.floor((frame >>> 0) / BLOCK) & (blocks - 1);
}

/** Frames written and not read yet (the counters wrap together). */
export function filled(control: Int32Array): number {
  return (Atomics.load(control, C_WRITE) - Atomics.load(control, C_READ)) | 0;
}

/** Whether shared memory between threads works here (it needs cross-origin isolation: public/_headers). */
export function streamingAvailable(): boolean {
  return typeof SharedArrayBuffer === 'function' && typeof Atomics === 'object' &&
    (globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated === true && typeof Worker === 'function';
}
