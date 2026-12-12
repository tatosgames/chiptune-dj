/**
 * Deck engine on the audio thread for decoders that render ahead in a Web Worker (src/audio/stream-producer.ts):
 * it plays the shared ring (src/audio/stream-ring.ts) and forwards everything else to the worker. To the worklet it
 * is a console engine like any other: adopt and stepAdoption load or jump, render gives audio, head and info the
 * position and voice levels heard right now.
 *
 * Jumps and new tracks start an epoch, and older audio still in the ring is skipped. Mutes and tempo set before
 * anything of the epoch was heard (a deck being prepared for a mix) play the epoch again from its start with the new
 * setting, so they are exact; while the deck plays they are heard after what is already rendered (0.15 s, see
 * SHORT_LEAD_SECONDS in stream-producer.ts).
 */
import { AppError } from '../errors';
import type { DeckEngine, EngineCapabilities } from './deck-engine';
import { GRID_CAPABILITIES } from './deck-engine';
import type { EngineImage } from './engine-image';
import type { StreamCommand, StreamReport } from './stream-producer';
import {
  BLOCK, C_READ, C_RESTARTABLE, C_WAITING, C_WRITE, HEAD_INTS, M_ENDED, M_EPOCH, M_HEAD, M_VOICES, META_INTS,
  filled, ringViews, slotOf, type RingViews,
} from './stream-ring';
import type { ChannelState, FrameInfo, ModuleMeta } from './xmp-engine';

/** Audio the worker renders before a load or a jump counts as done, in seconds. */
const PREFILL_SECONDS = 0.1;

export class StreamEngine implements DeckEngine {
  readonly kind = 'console' as const;
  capabilities: EngineCapabilities = { ...GRID_CAPABILITIES, grid: false };
  readonly jumpBeforeBoundary = false;
  ended = false;
  /** Frames the ring could not give since the last call to takeStarved (diagnostics). */
  private starved = 0;
  private readonly ring: RingViews;
  private readonly prefill: number;
  private epoch = 0;
  private pending = false;
  /** Something of the current epoch was played. */
  private consumed = false;
  private failure: string | null = null;
  private loadId: number | null = null;
  private readonly headData = new Int32Array(HEAD_INTS);
  private channels: ChannelState[] = [];
  private readonly left = new Float32Array(BLOCK);
  private readonly right = new Float32Array(BLOCK);
  private readonly results = new Map<number, { left: Float32Array; right: Float32Array }>();

  constructor(ring: SharedArrayBuffer, private readonly port: MessagePort, sampleRate: number) {
    this.ring = ringViews(ring);
    this.prefill = Math.min(this.ring.blocks * BLOCK / 2, Math.round(sampleRate * PREFILL_SECONDS));
    port.onmessage = (ev: MessageEvent<StreamReport>) => {
      if (ev.data.type === 'error' && ev.data.epoch === this.epoch) this.failure = ev.data.message;
    };
  }

  /** Initializes the display from the track's metadata while the worker fills its ring. */
  prepare(meta: ModuleMeta): void {
    this.capabilities = meta.capabilities ?? this.capabilities;
    this.channels = Array.from({ length: meta.channels }, () => ({ volume: 0, note: -1, instrument: 0, eventNote: 0, eventIns: 0 }));
    this.headData.fill(0);
    this.headData[7] = meta.durationMs ?? 0;
    this.headData[9] = meta.channels;
    this.headData[10] = meta.length;
  }

  /** Plays load `id`, which the mixer had the deck's worker open. Done when stepAdoption says so. */
  begin(id: number): void {
    this.loadId = id;
    this.send({ type: 'start', epoch: this.next(), id });
    this.pending = true;
  }

  load(): ModuleMeta {
    throw new AppError('ENGINE_INIT_FAILED', 'A streamed deck loads through adopt');
  }

  adopt(image: EngineImage, keep = false): void {
    if (this.loadId === null) throw new AppError('ENGINE_INIT_FAILED', 'No decoder for the streamed deck');
    this.send({ type: 'adopt', epoch: this.next(), id: this.loadId, image, keep }, [image.memory]);
    this.pending = true;
  }

  get adopting(): boolean { return this.pending; }

  /** Done once the worker has rendered PREFILL_SECONDS of the new epoch (or the whole track, if shorter). */
  stepAdoption(): boolean {
    this.check();
    if (!this.pending) return true;
    this.skipStale();
    const { control, meta, blocks } = this.ring;
    const available = filled(control);
    if (available <= 0) return false;
    const lastSlot = slotOf((Atomics.load(control, C_WRITE) - BLOCK) | 0, blocks);
    if (available < this.prefill && !meta[lastSlot * META_INTS + M_ENDED]) return false;
    this.pending = false;
    this.show(slotOf(Atomics.load(control, C_READ), blocks));
    return true;
  }

  render(frames: number): { left: Float32Array; right: Float32Array } {
    this.check();
    frames = Math.min(frames, BLOCK);
    let result = this.results.get(frames);
    if (!result) this.results.set(frames, result = { left: this.left.subarray(0, frames), right: this.right.subarray(0, frames) });
    const { left, right } = result;
    let done = 0;
    if (!this.ended && !this.pending) {
      const { control, meta, audio, blocks } = this.ring;
      const start = Atomics.load(control, C_READ);
      let read = start;
      let shown = -1;
      while (done < frames) {
        const available = (Atomics.load(control, C_WRITE) - read) | 0;
        if (available <= 0) break;
        const slot = slotOf(read, blocks);
        const offset = (read >>> 0) % BLOCK;
        const m = slot * META_INTS;
        if (meta[m + M_EPOCH] < this.epoch) {
          read = (read + BLOCK - offset) | 0;
          continue;
        }
        const take = Math.min(frames - done, BLOCK - offset, available);
        const base = slot * BLOCK * 2 + offset;
        // Plain loops: subarray views would leave garbage on the audio thread.
        for (let i = 0; i < take; i++) {
          left[done + i] = audio[base + i];
          right[done + i] = audio[base + BLOCK + i];
        }
        done += take;
        read = (read + take) | 0;
        shown = slot;
        if (offset + take === BLOCK && meta[m + M_ENDED]) {
          this.ended = true;
          break;
        }
      }
      // Copy the last played block's metadata while the reader still owns the slot.
      if (shown >= 0) this.show(shown);
      if (read !== start) Atomics.store(control, C_READ, read);
      if (done > 0 && !this.consumed) {
        this.consumed = true;
        // Lets the worker drop the epoch's starting point (one message per epoch).
        if (Atomics.load(control, C_RESTARTABLE) === this.epoch) this.send({ type: 'heard', epoch: this.epoch });
      }
      // Waiting for the worker: silence, and the song stays where it is (like a dropout, never a skip).
      if (done < frames && !this.ended) this.starved += frames - done;
      this.wake();
    }
    if (done < frames) {
      left.fill(0, done);
      right.fill(0, done);
    }
    return result;
  }

  /** Frames of silence the ring caused since the last call. */
  takeStarved(): number {
    const starved = this.starved;
    this.starved = 0;
    return starved;
  }

  head(): Int32Array { return this.headData; }

  info(): FrameInfo {
    const h = this.headData;
    return {
      pos: h[0], pattern: h[1], row: h[2], numRows: h[3], speed: h[4], bpm: 0,
      timeMs: h[6], totalMs: h[7], loopCount: h[8], channels: h[9], length: h[10], restart: 0,
      frame: 0, channel: this.channels,
    };
  }

  rowNotes(): number[] { return []; }

  setMute(channel: number, muted: boolean): void {
    this.send({ type: 'mute', voice: channel, muted, restart: this.restartNow() });
  }

  setPosition(order: number, row = 0): void {
    this.pending = true;
    this.send({ type: 'position', epoch: this.next(), order, row });
  }

  setTempoRelative(factor: number): void {
    this.send({ type: 'tempo', factor, restart: this.restartNow() });
  }

  /** The deck plays something else: whatever is still in the ring is skipped from now on. */
  dispose(): void {
    this.next();
    this.pending = false;
    this.loadId = null;
    this.send({ type: 'release' });
  }

  /** The worker has ended. Unlike dispose(), this ring cannot be reused. */
  close(): void {
    this.port.onmessage = null;
    this.port.close();
  }

  /** Starts an epoch on this side; the worker tags its blocks with it once it gets the command. */
  private next(): number {
    this.epoch++;
    this.consumed = false;
    this.ended = false;
    this.failure = null;
    return this.epoch;
  }

  /**
   * A new epoch for a setting changed before anything of this one was heard: the worker plays it again from its start.
   * The deck counts as loading until the ring has audio again, so a synced start waits for the next boundary.
   */
  private restartNow(): number | undefined {
    // The worker says which epoch it can play again (small decoders with mutes or tempo, until heard).
    if (this.consumed || this.ended || Atomics.load(this.ring.control, C_RESTARTABLE) !== this.epoch) return undefined;
    this.pending = true;
    return this.next();
  }

  private send(cmd: StreamCommand, transfer: Transferable[] = []): void {
    this.port.postMessage(cmd, transfer);
  }

  private check(): void {
    if (this.failure) {
      const message = this.failure;
      this.failure = null;
      this.pending = false;
      throw new AppError('CORRUPT_FILE', 'The console decoder stopped during playback', { details: { message } });
    }
  }

  /** Drops blocks of older epochs at the front of the ring. */
  private skipStale(): void {
    const { control, meta, blocks } = this.ring;
    let skipped = false;
    while (filled(control) > 0) {
      const read = Atomics.load(control, C_READ);
      if (meta[slotOf(read, blocks) * META_INTS + M_EPOCH] >= this.epoch) break;
      Atomics.store(control, C_READ, (read + BLOCK - ((read >>> 0) % BLOCK)) | 0);
      skipped = true;
    }
    if (skipped) this.wake();
  }

  /** Wakes the worker at its refill threshold, which depends on the active lead. */
  private wake(): void {
    const { control } = this.ring;
    const threshold = Atomics.load(control, C_WAITING);
    if (threshold > 0 && filled(control) <= threshold &&
      Atomics.compareExchange(control, C_WAITING, threshold, 0) === threshold) {
      Atomics.notify(control, C_READ, 1);
    }
  }

  /** Position and voice levels of the block being heard. */
  private show(slot: number): void {
    const { meta } = this.ring;
    const m = slot * META_INTS;
    for (let i = 0; i < HEAD_INTS; i++) this.headData[i] = meta[m + M_HEAD + i];
    for (let v = 0; v < this.channels.length; v++) {
      this.channels[v].volume = meta[m + M_VOICES + v * 2];
      this.channels[v].note = meta[m + M_VOICES + v * 2 + 1];
    }
  }
}
