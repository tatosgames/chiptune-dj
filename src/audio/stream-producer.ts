/**
 * The writing side of a deck's audio ring (src/audio/stream-ring.ts): runs a heavy console decoder in a Web Worker
 * and keeps the ring filled ahead of the audio thread. The deck (src/audio/stream-engine.ts) sends it the track to
 * play as a memory image (src/audio/engine-image.ts) and its commands; every image or jump starts an epoch, and
 * the blocks written from then on carry it.
 *
 * The decoder and its output are the same as on the audio thread: the samples are identical, only rendered earlier.
 */
import { ConsoleEngine } from './console-engine';
import type { EngineImage } from './engine-image';
import {
  BLOCK, C_READ, C_WAITING, C_WRITE, M_ENDED, M_EPOCH, M_HEAD, M_VOICES, META_INTS, RING_VOICES,
  filled, ringViews, slotOf, type RingViews,
} from './stream-ring';

/** Commands from the deck. */
export type StreamCommand =
  | { type: 'adopt'; epoch: number; image: EngineImage; module: WebAssembly.Module; format: string; keep: boolean }
  | { type: 'position'; epoch: number; order: number; row: number }
  | { type: 'mute'; voice: number; muted: boolean }
  | { type: 'tempo'; factor: number }
  /** The deck plays something else: let the decoder's memory go (after a short wait, in case the next track needs it). */
  | { type: 'release' };

/** Reports to the deck. */
export type StreamReport = { type: 'error'; epoch: number; message: string };

export interface PortLike {
  postMessage(message: StreamReport): void;
  onmessage: ((ev: { data: StreamCommand }) => void) | null;
}

/** Blocks rendered between two looks at the message queue. */
const BLOCKS_PER_TURN = 16;
/** Longest wait for the reader before checking again, in ms (the reader normally wakes the writer first). */
const WAIT_MS = 50;
/** A released decoder instance is kept this long for a following track of the same decoder. */
const KEEP_MS = 10_000;

/** Lets queued messages run without a timer (timers can be throttled while the screen is off). */
function yieldTurn(): Promise<void> {
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => { channel.port1.close(); resolve(); };
    channel.port2.postMessage(null);
  });
}

export class StreamProducer {
  private readonly ring: RingViews;
  private engine: ConsoleEngine | null = null;
  private module: WebAssembly.Module | null = null;
  private epoch = 0;
  /** Nothing to render: no track, or its end was written. */
  private idle = true;
  private releaseTimer: ReturnType<typeof setTimeout> | undefined;
  private running = false;
  private stopped = false;

  constructor(ring: SharedArrayBuffer, private readonly port: PortLike) {
    this.ring = ringViews(ring);
    port.onmessage = (ev) => this.command(ev.data);
  }

  /** Stops the loop (tests). */
  stop(): void {
    this.stopped = true;
  }

  private command(cmd: StreamCommand): void {
    try {
      switch (cmd.type) {
        case 'adopt': {
          clearTimeout(this.releaseTimer);
          if (!this.engine || this.module !== cmd.module) {
            this.engine?.dispose();
            this.engine = new ConsoleEngine(cmd.module, cmd.format);
            this.module = cmd.module;
          }
          this.engine.adopt(cmd.image, cmd.keep);
          this.engine.stepAdoption(Infinity);
          this.epoch = cmd.epoch;
          this.idle = false;
          break;
        }
        case 'position':
          if (!this.engine) break;
          this.engine.setPosition(cmd.order, cmd.row);
          this.engine.ended = false;
          this.epoch = cmd.epoch;
          this.idle = false;
          break;
        case 'mute':
          this.engine?.setMute(cmd.voice, cmd.muted);
          break;
        case 'tempo':
          this.engine?.setTempoRelative(cmd.factor);
          break;
        case 'release':
          this.idle = true;
          clearTimeout(this.releaseTimer);
          this.releaseTimer = setTimeout(() => {
            this.engine?.dispose();
            this.engine = null;
            this.module = null;
          }, KEEP_MS);
          break;
      }
    } catch (err) {
      this.fail(err);
    }
    void this.pump();
  }

  private fail(err: unknown): void {
    this.idle = true;
    this.engine = null;
    this.module = null;
    this.port.postMessage({ type: 'error', epoch: this.epoch, message: err instanceof Error ? err.message : String(err) });
  }

  /** Renders until the ring is full or there is nothing to render, then waits for the reader. One loop at a time. */
  private async pump(): Promise<void> {
    if (this.running) return;
    this.running = true;
    const { control, blocks } = this.ring;
    const capacity = blocks * BLOCK;
    try {
      while (!this.stopped && !this.idle && this.engine) {
        let rendered = 0;
        while (rendered < BLOCKS_PER_TURN && !this.idle && filled(control) <= capacity - BLOCK) {
          this.writeBlock();
          rendered++;
        }
        if (this.idle) break;
        if (rendered === 0) await this.waitForSpace();
        else await yieldTurn();
      }
    } catch (err) {
      this.fail(err);
    } finally {
      this.running = false;
    }
  }

  private writeBlock(): void {
    const { control, meta, audio, blocks } = this.ring;
    const engine = this.engine!;
    const write = Atomics.load(control, C_WRITE);
    const slot = slotOf(write, blocks);
    const { left, right } = engine.render(BLOCK);
    const base = slot * BLOCK * 2;
    audio.set(left, base);
    audio.set(right, base + BLOCK);
    if (left.length < BLOCK) {
      audio.fill(0, base + left.length, base + BLOCK);
      audio.fill(0, base + BLOCK + left.length, base + BLOCK * 2);
    }
    const m = slot * META_INTS;
    meta[m + M_EPOCH] = this.epoch;
    meta[m + M_ENDED] = Number(engine.ended);
    meta.set(engine.head(), m + M_HEAD);
    const channels = engine.info().channel;
    for (let v = 0; v < RING_VOICES; v++) {
      meta[m + M_VOICES + v * 2] = channels[v]?.volume ?? 0;
      meta[m + M_VOICES + v * 2 + 1] = channels[v]?.note ?? -1;
    }
    // Publishing the counter makes the block visible to the reader (Atomics orders the writes above before it).
    Atomics.store(control, C_WRITE, (write + BLOCK) | 0);
    if (engine.ended) this.idle = true;
  }

  /** Sleeps until the reader has freed space (it wakes the writer) or WAIT_MS pass; messages are handled meanwhile. */
  private async waitForSpace(): Promise<void> {
    const { control } = this.ring;
    const read = Atomics.load(control, C_READ);
    Atomics.store(control, C_WAITING, 1);
    const waitAsync = (Atomics as { waitAsync?: (a: Int32Array, i: number, v: number, t: number) => { async: boolean; value: Promise<string> | string } }).waitAsync;
    if (waitAsync) {
      const result = waitAsync(control, C_READ, read, WAIT_MS);
      if (result.async) await result.value;
      else await yieldTurn();
    } else {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    Atomics.store(control, C_WAITING, 0);
  }
}
