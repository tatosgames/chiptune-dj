/**
 * The writing side of a deck's audio ring (src/audio/stream-ring.ts): runs a heavy console decoder in a Web Worker
 * and keeps the ring filled ahead of the audio thread. The mixer has it open the deck's tracks here (no memory image
 * to copy); jumps worked out in another worker arrive as images (src/audio/engine-image.ts) through the deck
 * (src/audio/stream-engine.ts), which also sends its commands. Every start, image or jump begins an epoch, and the
 * blocks written from then on carry it.
 *
 * The decoder and its output are the same as on the audio thread: the samples are identical, only rendered earlier.
 */
import { ConsoleEngine } from './console-engine';
import type { EngineImage } from './engine-image';
import type { OpenRequest } from './engine-open';
import type { ModuleMeta } from './xmp-engine';
import type { ErrorInfo } from '../errors';
import type { ConsoleEngineId } from '../formats/registry';
import {
  BLOCK, C_READ, C_RESTARTABLE, C_WAITING, C_WRITE, M_ENDED, M_EPOCH, M_HEAD, M_VOICES, META_INTS, RING_VOICES,
  filled, ringViews, slotOf, type RingViews,
} from './stream-ring';

/** Commands from the deck. `restart`: play the epoch again from its start with the new setting, as this new epoch. */
export type StreamCommand =
  /** Play the track the mixer had opened for load `id`. */
  | { type: 'start'; epoch: number; id: number }
  | { type: 'adopt'; epoch: number; id: number; image: EngineImage; keep: boolean }
  | { type: 'position'; epoch: number; order: number; row: number }
  | { type: 'mute'; voice: number; muted: boolean; restart?: number }
  | { type: 'tempo'; factor: number; restart?: number }
  /** Something of this epoch was played: it can no longer be played again from its start. */
  | { type: 'heard'; epoch: number }
  /** The deck plays something else: let the decoder's memory go (after a short wait, in case the next track needs it). */
  | { type: 'release' };

/** Reports to the deck. */
export type StreamReport = { type: 'error'; epoch: number; message: string };

/** From the mixer, on the worker's own channel. */
export type StreamOpen = {
  type: 'open';
  id: number;
  request: Pick<OpenRequest, 'data' | 'companions' | 'subsong' | 'rate'> & {
    decoder: ConsoleEngineId;
    module: WebAssembly.Module;
    format: string;
  };
};
export type StreamCancelOpen = { type: 'cancel-open'; id: number };
export type StreamOpened = { id: number; meta?: ModuleMeta; error?: ErrorInfo };

export interface PortLike {
  postMessage(message: StreamReport): void;
  onmessage: ((ev: { data: StreamCommand }) => void) | null;
  close?(): void;
}

/** Blocks rendered between two looks at the message queue. */
const BLOCKS_PER_TURN = 16;
/** Longest wait for the reader before checking again, in ms (the reader normally wakes the writer first). */
const WAIT_MS = 50;
/** A released decoder instance is kept this long for a following track of the same decoder. */
const KEEP_MS = 10_000;
/**
 * Audio kept ahead for tracks with mutes or tempo, in seconds: a change is heard after what is already rendered, so
 * these tracks keep less ahead than the ring holds. Others fill the ring.
 */
const SHORT_LEAD_SECONDS = 0.15;
/** GBA playback needs more headroom for scheduling stalls, at the cost of a slower audible mute response. */
const GBA_LEAD_SECONDS = 0.5;
/**
 * Decoders up to this size keep their epoch's starting point until it is heard (a deck waiting for a mix can wait
 * minutes). Larger ones (GBA, about 40 MB) do not: their mutes set before the start are heard after the lead.
 */
const START_IMAGE_MAX_BYTES = 8 * 1024 * 1024;

export class StreamProducer {
  private readonly ring: RingViews;
  private engine: ConsoleEngine | null = null;
  /** Stable across structured clone, unlike the WebAssembly.Module object itself. */
  private decoder: ConsoleEngineId | null = null;
  private loadId: number | null = null;
  /** Load opened by open() and not started yet. */
  private prepared = false;
  private epoch = 0;
  /** The epoch's starting point, to play it again with other mutes or tempo before any of it was heard. */
  private startImage: EngineImage | null = null;
  /** Epoch of a restart asked for and not made yet: several settings in a row restart once. */
  private restartTo = 0;
  /** Frames kept ahead for the track playing. */
  private lead: number;
  /** Nothing to render: no track, or its end was written. */
  private idle = true;
  private releaseTimer: ReturnType<typeof setTimeout> | undefined;
  private running = false;
  private stopped = false;
  private turnChannel?: MessageChannel;
  private endTurn?: () => void;

  constructor(ring: SharedArrayBuffer, private readonly port: PortLike, private readonly sampleRate: number) {
    this.ring = ringViews(ring);
    this.lead = this.ring.blocks * BLOCK;
    port.onmessage = (ev) => this.command(ev.data);
  }

  /** Stops the producer and releases the resources it owns. */
  stop(): void {
    this.stopped = true;
    this.idle = true;
    clearTimeout(this.releaseTimer);
    this.releaseTimer = undefined;
    this.port.onmessage = null;
    this.port.close?.();
    this.turnChannel?.port1.close();
    this.turnChannel?.port2.close();
    this.turnChannel = undefined;
    this.finishTurn();
    this.keepStart(null);
    this.forgetDecoder();
  }

  /**
   * Opens load `id` on this worker's decoder instance, ready for the deck's `start`. What the deck played before
   * stops: the load replaces it.
   */
  open(id: number, request: StreamOpen['request']): ModuleMeta {
    clearTimeout(this.releaseTimer);
    this.idle = true;
    this.loadId = null;
    this.prepared = false;
    this.restartTo = 0;
    this.keepStart(null);
    try {
      if (this.decoder !== request.decoder) this.forgetDecoder();
      const { decoder, module, format, companions, subsong } = request;
      let engine = this.engine;
      if (engine) engine.retarget(format, '', companions, subsong);
      else engine = new ConsoleEngine(module, format, '', companions, subsong);
      this.engine = engine;
      this.decoder = decoder;
      const meta = engine.load(new Uint8Array(request.data), request.rate);
      this.loadId = id;
      this.prepared = true;
      return meta;
    } catch (err) {
      // A decoder that failed may be inconsistent: the next track gets a new one.
      this.forgetDecoder();
      throw err;
    }
  }

  cancelOpen(id: number): void {
    if (!this.prepared || this.loadId !== id) return;
    this.prepared = false;
    this.loadId = null;
    this.forgetDecoder();
  }

  private forgetDecoder(): void {
    this.engine?.dispose();
    this.engine = null;
    this.decoder = null;
  }

  private command(cmd: StreamCommand): void {
    const epoch = 'epoch' in cmd ? cmd.epoch : 'restart' in cmd ? cmd.restart ?? this.epoch : this.epoch;
    try {
      const engine = this.engine;
      switch (cmd.type) {
        case 'start':
          if (!engine || !this.prepared || this.loadId !== cmd.id) {
            this.reportFailure(cmd.epoch, 'The requested decoder load is no longer ready');
            break;
          }
          this.prepared = false;
          this.begin(cmd.epoch, this.restartable() && engine.memoryBytes <= START_IMAGE_MAX_BYTES ? engine.image() : null);
          break;
        case 'adopt': {
          if (!engine || this.prepared || this.loadId !== cmd.id) {
            this.reportFailure(cmd.epoch, 'This seek belongs to a replaced decoder load');
            break;
          }
          engine.adopt(cmd.image, cmd.keep);
          engine.stepAdoption(Infinity);
          this.begin(cmd.epoch, this.restartable() ? cmd.image : null);
          break;
        }
        case 'position':
          if (!engine || this.prepared || this.loadId === null) {
            this.reportFailure(cmd.epoch, 'This seek has no active decoder load');
            break;
          }
          engine.setPosition(cmd.order, cmd.row);
          engine.ended = false;
          this.begin(cmd.epoch, null);
          break;
        case 'mute':
          engine?.setMute(cmd.voice, cmd.muted);
          if (cmd.restart !== undefined) this.restart(cmd.restart);
          break;
        case 'tempo':
          engine?.setTempoRelative(cmd.factor);
          if (cmd.restart !== undefined) this.restart(cmd.restart);
          break;
        case 'heard':
          if (cmd.epoch === this.epoch) this.keepStart(null);
          break;
        case 'release':
          // The mixer may already have opened the deck's next track here (its channel is not this one): keep that.
          if (this.prepared) break;
          this.idle = true;
          this.loadId = null;
          this.restartTo = 0;
          this.keepStart(null);
          clearTimeout(this.releaseTimer);
          this.releaseTimer = setTimeout(() => {
            if (!this.idle || this.prepared) return;
            this.forgetDecoder();
          }, KEEP_MS);
          break;
      }
    } catch (err) {
      this.fail(err, epoch);
    }
    void this.pump();
  }

  /** Mutes or tempo can change what is heard: those tracks can retain their epoch's starting point. */
  private restartable(): boolean {
    const caps = this.engine?.capabilities;
    return !!caps && (caps.mute || caps.tempo);
  }

  private begin(epoch: number, startImage: EngineImage | null): void {
    this.restartTo = 0;
    this.epoch = epoch;
    this.keepStart(startImage && startImage.memory.byteLength <= START_IMAGE_MAX_BYTES ? startImage : null);
    this.idle = false;
    const seconds = this.decoder === 'gsf' ? GBA_LEAD_SECONDS : SHORT_LEAD_SECONDS;
    this.lead = this.restartable()
      ? Math.max(BLOCK * 2, Math.min(this.ring.blocks * BLOCK, Math.round(this.sampleRate * seconds)))
      : this.ring.blocks * BLOCK;
  }

  private keepStart(image: EngineImage | null): void {
    this.startImage = image;
    Atomics.store(this.ring.control, C_RESTARTABLE, image ? this.epoch : 0);
  }

  /** Plays the current epoch again from its start, keeping the mutes and tempo just set (made by the loop). */
  private restart(epoch: number): void {
    if (!this.engine || !this.startImage) {
      this.reportFailure(epoch, 'The decoder can no longer restart this position');
      return;
    }
    this.restartTo = epoch;
    this.idle = false;
  }

  private applyRestart(): void {
    const epoch = this.restartTo;
    this.restartTo = 0;
    const engine = this.engine;
    if (!engine || !this.startImage) return;
    try {
      engine.adopt(this.startImage, true);
      engine.stepAdoption(Infinity);
      this.begin(epoch, this.startImage);
    } catch (err) {
      this.fail(err, epoch);
    }
  }

  private fail(err: unknown, epoch = this.epoch): void {
    this.idle = true;
    this.loadId = null;
    this.prepared = false;
    this.restartTo = 0;
    this.forgetDecoder();
    this.keepStart(null);
    this.reportFailure(epoch, err instanceof Error ? err.message : String(err));
  }

  private reportFailure(epoch: number, message: string): void {
    this.port.postMessage({ type: 'error', epoch, message });
  }

  /** Renders until the lead is reached or there is nothing to render, then waits for the reader. One loop at a time. */
  private async pump(): Promise<void> {
    if (this.running) return;
    this.running = true;
    const { control } = this.ring;
    try {
      while (!this.stopped && !this.idle && this.engine) {
        if (this.restartTo) this.applyRestart();
        let rendered = 0;
        while (rendered < BLOCKS_PER_TURN && !this.idle && !this.restartTo && filled(control) <= this.lead - BLOCK) {
          this.writeBlock();
          rendered++;
        }
        if (this.idle) break;
        if (this.restartTo) continue;
        if (rendered === 0) await this.waitForSpace();
        else await this.yieldTurn();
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
    const channels = engine.channelStates();
    for (let v = 0; v < RING_VOICES; v++) {
      meta[m + M_VOICES + v * 2] = channels[v]?.volume ?? 0;
      meta[m + M_VOICES + v * 2 + 1] = channels[v]?.note ?? -1;
    }
    // Publishing the counter makes the block visible to the reader (Atomics orders the writes above before it).
    Atomics.store(control, C_WRITE, (write + BLOCK) | 0);
    if (engine.ended) this.idle = true;
  }

  /** Lets the message queue run without a timer, which can be throttled while the screen is off. */
  private yieldTurn(): Promise<void> {
    if (!this.turnChannel) {
      this.turnChannel = new MessageChannel();
      this.turnChannel.port1.onmessage = () => this.finishTurn();
    }
    const channel = this.turnChannel;
    return new Promise((resolve) => {
      this.endTurn = resolve;
      channel.port2.postMessage(null);
    });
  }

  private finishTurn(): void {
    const resume = this.endTurn;
    this.endTurn = undefined;
    resume?.();
  }

  /** Sleeps until the reader has freed space (it wakes the writer) or WAIT_MS pass; messages are handled meanwhile. */
  private async waitForSpace(): Promise<void> {
    const { control } = this.ring;
    const read = Atomics.load(control, C_READ);
    // Let the reader consume about a quarter of the active lead before requesting another batch.
    // The full ring can hold much more than the lead used for mute and tempo changes.
    Atomics.store(control, C_WAITING, Math.floor(this.lead * 3 / 4));
    const waitAsync = (Atomics as { waitAsync?: (a: Int32Array, i: number, v: number, t: number) => { async: boolean; value: Promise<string> | string } }).waitAsync;
    if (waitAsync) {
      const result = waitAsync(control, C_READ, read, WAIT_MS);
      if (result.async) await result.value;
      else await this.yieldTurn();
    } else {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    Atomics.store(control, C_WAITING, 0);
  }
}
