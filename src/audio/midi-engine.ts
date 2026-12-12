import { BasicMIDI, IndexedByteArray, MIDIMessage, MIDITrack, SoundBankLoader, SpessaSynthProcessor, SpessaSynthSequencer, type BasicSoundBank } from 'spessasynth_core';
import type { EngineImage } from './engine-image';
import { GRID_CAPABILITIES, type DeckEngine, type EngineCapabilities } from './deck-engine';
import { midiHeaderOffset } from '../formats/registry';
import { AppError } from '../errors';
import { finishAnalysis, type RawStep, type TrackAnalysis } from '../dj/analysis';
import { RoleTally, roleFromProgram } from '../dj/roles';
import { PitchHistogram } from '../dj/key';
import type { FrameInfo, ModuleMeta } from './xmp-engine';
import { MAX_RENDER_FRAMES } from './xmp-engine';

const ROWS_PER_BAR = 16;
const ROWS_PER_BEAT = 4;
/** Virtual tracker speed: with speed 6 the tracker "bpm" field equals the musical BPM (see tempo.ts). */
const SPEED = 6;

interface TempoSegment {
  tick: number;
  seconds: number;
  /** Seconds per tick from this segment on. */
  spt: number;
  bpm: number;
}

/**
 * One synthesizer kept for a deck and given to each MIDI it plays. Building a synthesizer takes several
 * milliseconds, too long for the audio thread while the other deck plays; a reset one sounds the same as a new one
 * (tests/midi-load.test.ts).
 */
export class SynthSlot {
  private synth: SpessaSynthProcessor | null = null;
  private bank: BasicSoundBank | null = null;

  /** Builds the synthesizer ahead of the first song (call while nothing plays). */
  prepare(bank: BasicSoundBank, sampleRate: number): void {
    if (this.synth && this.bank === bank && this.synth.sampleRate === sampleRate) return;
    const synth = new SpessaSynthProcessor(sampleRate, { effectsEnabled: true, eventsEnabled: true });
    synth.soundBankManager.addSoundBank(bank, 'main');
    this.synth = synth;
    this.bank = bank;
  }

  /** The synthesizer, silent and back at its defaults. */
  take(bank: BasicSoundBank, sampleRate: number): SpessaSynthProcessor {
    const ready = this.synth && this.bank === bank && this.synth.sampleRate === sampleRate;
    this.prepare(bank, sampleRate);
    const synth = this.synth!;
    if (ready) {
      // Mutes are set through the API, not by MIDI: the reset leaves them, and skips part of a muted channel.
      for (const channel of synth.midiChannels) channel.setSystemParameter('isMuted', false);
      synth.stopAll(true);
      synth.reset();
      // The synthesizer keeps time in seconds since it was built; its envelopes round differently late in a long
      // session than at the start. With no voice left, the clock can go back to zero like a new synthesizer's.
      (synth as { currentTime: number }).currentTime = 0;
    }
    return synth;
  }
}

/** A song parsed in a Web Worker, being rebuilt here a piece per audio quantum. */
interface PendingSong {
  source: BasicMIDI;
  song: BasicMIDI | null;
  /** The deck's synthesizer, reset for this song (the step before the sequencer starts). */
  synth: SpessaSynthProcessor | null;
  sampleRate: number;
}

/** Events rebuilt per step: about a quarter of a millisecond of work on a desktop. */
const ADOPT_EVENTS_PER_STEP = 1024;

/**
 * MIDI deck: spessasynth_core synthesizer + sequencer running inside the AudioWorklet,
 * presented to the mixer like a tracker module (bars = orders, 16ths = rows, used MIDI channels = lanes).
 */
export class MidiEngine implements DeckEngine {
  readonly kind = 'midi' as const;
  readonly capabilities: EngineCapabilities = { ...GRID_CAPABILITIES, notesBetweenRows: true };
  readonly jumpBeforeBoundary = false;
  private synth: SpessaSynthProcessor | null = null;
  private seq: SpessaSynthSequencer | null = null;
  private midi: BasicMIDI | null = null;
  private left = new Float32Array(MAX_RENDER_FRAMES);
  private right = new Float32Array(MAX_RENDER_FRAMES);
  private readonly results = new Map<number, { left: Float32Array; right: Float32Array }>();
  private headView = new Int32Array(13);
  private segments: TempoSegment[] = [];
  private rowTicks = 120;
  private lengthBars = 1;
  private lanes: number[] = [];
  private laneOf = new Map<number, number>();
  private muted: boolean[] = [];
  private loops = 0;
  private notes: number[] = [];
  private level: number[] = [];
  private lastNote: number[] = [];

  private pending: PendingSong | null = null;

  constructor(private bank: () => BasicSoundBank, private slot?: SynthSlot) {}

  static parseBank(data: ArrayBuffer): BasicSoundBank {
    try {
      return SoundBankLoader.fromArrayBuffer(data);
    } catch (err) {
      throw new AppError('SOUNDFONT_INVALID', 'The SoundFont could not be read', { cause: err, details: { sizeBytes: data.byteLength } });
    }
  }

  /**
   * Reads a MIDI file without a synthesizer, in a Web Worker: the parsed song for a deck to take over (adopt), what
   * the deck reports about it, and its Auto DJ analysis.
   */
  static open(data: Uint8Array): { image: EngineImage; meta: ModuleMeta } {
    const engine = new MidiEngine(() => { throw new AppError('SOUNDFONT_MISSING', 'No SoundFont in a worker'); });
    const midi = engine.parse(data);
    const meta = engine.describe(midi);
    meta.analysis = engine.analyze();
    return { image: { memory: new ArrayBuffer(0), state: { midi } }, meta };
  }

  /**
   * Takes over a song parsed in a Web Worker. It arrives as plain data (its classes do not cross threads) and is
   * rebuilt a slice per call of stepAdoption, so the audio thread never stops for a whole file.
   */
  adopt(image: EngineImage, _keep?: boolean, rate = 48000): void {
    this.synth = null;
    this.seq = null;
    this.midi = null;
    this.pending = { source: image.state.midi as BasicMIDI, song: null, synth: null, sampleRate: rate };
  }

  get adopting(): boolean { return this.pending !== null; }

  stepAdoption(): boolean {
    const pending = this.pending;
    if (!pending) return true;
    const { source } = pending;
    if (!pending.song) {
      // The song's own fields. Its event index is plain data and already this thread's own copy.
      const song = BasicMIDI.copyFrom({ ...source, tracks: [], timeline: [] } as unknown as BasicMIDI);
      (song as { timeline: BasicMIDI['timeline'] }).timeline = source.timeline;
      pending.song = song;
      return false;
    }
    // Tracks in order, each a slice of events at a time (the copy MIDITrack.copyFrom makes in one go).
    const tracks = pending.song.tracks;
    const from = source.tracks[tracks.length - 1];
    const events = tracks[tracks.length - 1]?.events as MIDIMessage[] | undefined;
    if (events && events.length < from.events.length) {
      const end = Math.min(from.events.length, events.length + ADOPT_EVENTS_PER_STEP);
      for (let i = events.length; i < end; i++) {
        const e = from.events[i];
        events.push(new MIDIMessage(e.ticks, e.statusByte, new IndexedByteArray(e.data)));
      }
      return false;
    }
    if (tracks.length < source.tracks.length) {
      tracks.push(MIDITrack.copyFrom({ ...source.tracks[tracks.length], events: [] } as unknown as MIDITrack));
      return false;
    }
    if (!pending.synth) {
      pending.synth = this.takeSynth(pending.sampleRate);
      return false;
    }
    this.pending = null;
    this.midi = pending.song;
    this.buildTempoMap(pending.song);
    this.buildLanes(pending.song);
    this.start(pending.song, pending.synth);
    return true;
  }

  /** Parses the file and maps its tempo and channels onto bars and lanes. */
  private parse(data: Uint8Array): BasicMIDI {
    // Skip wrapper bytes before "MThd" (MacBinary and similar); RMID files are parsed whole.
    const isRmid = data[0] === 0x52 && data[1] === 0x49 && data[2] === 0x46 && data[3] === 0x46;
    const start = isRmid ? 0 : Math.max(0, midiHeaderOffset(data));
    const buf = data.buffer.slice(data.byteOffset + start, data.byteOffset + data.byteLength) as ArrayBuffer;
    let midi: BasicMIDI;
    try {
      midi = BasicMIDI.fromArrayBuffer(buf);
    } catch (err) {
      throw new AppError('CORRUPT_FILE', 'This MIDI file is damaged or uses an unsupported variant', {
        cause: err,
        details: { engine: 'spessasynth_core', midiHeaderOffset: start },
      });
    }
    this.midi = midi;
    this.buildTempoMap(midi);
    this.buildLanes(midi);
    return midi;
  }

  load(data: Uint8Array, sampleRate: number): ModuleMeta {
    const midi = this.parse(data);
    this.start(midi, this.takeSynth(sampleRate));
    return this.describe(midi);
  }

  private takeSynth(sampleRate: number): SpessaSynthProcessor {
    if (this.slot) return this.slot.take(this.bank(), sampleRate);
    const synth = new SpessaSynthProcessor(sampleRate, { effectsEnabled: true, eventsEnabled: true });
    synth.soundBankManager.addSoundBank(this.bank(), 'main');
    return synth;
  }

  private start(midi: BasicMIDI, synth: SpessaSynthProcessor): void {
    const seq = new SpessaSynthSequencer(synth);
    seq.loopCount = 0;
    seq.skipToFirstNoteOn = true;
    // No preloading: it built every voice of the song in one go (tens of milliseconds on the audio thread).
    // Without it each voice is built at its first note, a few microseconds each, with the same sound.
    seq.preload = false;
    seq.loadNewSongList([midi]);
    seq.pause();
    this.synth = synth;
    this.seq = seq;
    this.loops = 0;
    this.notes = [];
    synth.onEventCall = (ev) => {
      if (ev.type !== 'noteOn') return;
      const lane = this.laneOf.get(ev.data.channel);
      if (lane === undefined || ev.data.velocity === 0) return;
      const program = this.synth!.midiChannels[ev.data.channel]?.patch?.program ?? 0;
      const vol = Math.round(ev.data.velocity / 2);
      this.notes.push(lane, ev.data.midiNote, program + 1, vol);
      this.level[lane] = Math.max(this.level[lane] ?? 0, vol);
      this.lastNote[lane] = ev.data.midiNote;
    };
    seq.play();
  }

  private describe(midi: BasicMIDI): ModuleMeta {
    return {
      title: '',
      format: 'MIDI',
      channels: this.lanes.length,
      length: this.lengthBars,
      instruments: [],
      orderRows: new Array(this.lengthBars).fill(ROWS_PER_BAR),
      durationMs: Math.round(midi.duration * 1000),
      capabilities: this.capabilities,
    };
  }

  private buildTempoMap(midi: BasicMIDI) {
    const ppq = midi.timeDivision || 480;
    this.rowTicks = ppq / ROWS_PER_BEAT;
    // SpessaSynth resolves the first matching entry in its descending tempo map.
    // Reversing keeps that priority when rebuilding the map in chronological order.
    const changes = [...midi.tempoChanges].reverse();
    if (!changes.length || changes[0].ticks > 0) changes.unshift({ ticks: 0, tempo: 120 });
    this.segments = [];
    let seconds = 0;
    for (let i = 0; i < changes.length; i++) {
      const c = changes[i];
      if (i > 0) {
        const prev = this.segments[this.segments.length - 1];
        seconds = prev.seconds + (c.ticks - prev.tick) * prev.spt;
      }
      this.segments.push({ tick: c.ticks, seconds, spt: 60 / c.tempo / ppq, bpm: c.tempo });
    }
    const endTick = Math.max(midi.lastVoiceEventTick, 1);
    this.lengthBars = Math.max(1, Math.ceil(endTick / (this.rowTicks * ROWS_PER_BAR)));
  }

  private buildLanes(midi: BasicMIDI) {
    const used = new Set<number>();
    for (const t of midi.tracks) {
      const offset = midi.portChannelOffsetMap[t.port] ?? 0;
      for (const ch of t.channels) used.add(ch + offset);
    }
    this.lanes = [...used].sort((a, b) => a - b);
    if (!this.lanes.length) this.lanes = [0];
    this.laneOf = new Map(this.lanes.map((ch, lane) => [ch, lane]));
    this.muted = new Array(this.lanes.length).fill(false);
    this.level = new Array(this.lanes.length).fill(0);
    this.lastNote = new Array(this.lanes.length).fill(-1);
  }

  private segmentAtSeconds(s: number): TempoSegment {
    let seg = this.segments[0];
    for (const x of this.segments) {
      if (x.seconds <= s) seg = x;
      else break;
    }
    return seg;
  }

  private ticksAt(seconds: number): number {
    const seg = this.segmentAtSeconds(seconds);
    return seg.tick + (seconds - seg.seconds) / seg.spt;
  }

  private secondsAtTick(tick: number): number {
    let seg = this.segments[0];
    for (const x of this.segments) {
      if (x.tick <= tick) seg = x;
      else break;
    }
    return seg.seconds + (tick - seg.tick) * seg.spt;
  }

  render(frames: number) {
    const n = Math.min(frames, MAX_RENDER_FRAMES);
    // One result per call size, made once: no garbage of our own on the audio thread.
    let result = this.results.get(n);
    if (!result) this.results.set(n, result = { left: this.left.subarray(0, n), right: this.right.subarray(0, n) });
    const { left, right } = result;
    left.fill(0);
    right.fill(0);
    const seq = this.seq;
    const synth = this.synth;
    if (!seq || !synth) return result;
    seq.processTick();
    if (seq.isFinished) {
      // Behave like a tracker module: wrap to the start and count the loop (Auto DJ uses it as "song ended").
      this.loops++;
      // spessasynth only clears isFinished when a new sequence is loaded; left set, every later render would
      // restart the song and retrigger its first notes every 32 frames (a loud buzz and an endless 'ended' flood).
      seq.isFinished = false;
      seq.currentTime = 0;
      seq.play();
    }
    synth.process(left, right, 0, n);
    // Strip meters: note velocity decaying like a tracker channel volume (about -6 dB every 100 ms).
    const k = Math.pow(0.5, n / (synth.sampleRate * 0.1));
    for (let i = 0; i < this.level.length; i++) this.level[i] *= k;
    return result;
  }

  head(): Int32Array {
    const h = this.headView;
    const seq = this.seq;
    if (!seq) return h;
    const t = seq.currentTime;
    const tick = Math.max(0, this.ticksAt(t));
    const rowFloat = tick / this.rowTicks;
    const rowAbs = Math.floor(rowFloat);
    const pos = Math.min(this.lengthBars - 1, Math.floor(rowAbs / ROWS_PER_BAR));
    const seg = this.segmentAtSeconds(t);
    h[0] = pos;
    h[1] = pos;
    h[2] = rowAbs % ROWS_PER_BAR;
    h[3] = ROWS_PER_BAR;
    h[4] = SPEED;
    h[5] = Math.round(seg.bpm);
    h[6] = Math.round(t * 1000);
    h[7] = Math.round((this.midi?.duration ?? 0) * 1000);
    h[8] = this.loops;
    h[9] = this.lanes.length;
    h[10] = this.lengthBars;
    h[11] = 0;
    h[12] = Math.min(SPEED - 1, Math.floor((rowFloat - rowAbs) * SPEED));
    return h;
  }

  info(): FrameInfo {
    const h = this.head();
    const channel = this.lanes.map((ch, lane) => {
      const c = this.synth?.midiChannels[ch];
      const volume = this.muted[lane] ? 0 : Math.round(this.level[lane] ?? 0);
      return { volume, note: this.lastNote[lane] ?? -1, instrument: c?.patch?.program ?? 0, eventNote: 0, eventIns: 0 };
    });
    return {
      pos: h[0], pattern: h[1], row: h[2], numRows: h[3], speed: h[4], bpm: h[5], timeMs: h[6], totalMs: h[7],
      loopCount: h[8], channels: h[9], length: h[10], restart: h[11], frame: h[12], channel,
    };
  }

  rowNotes(): number[] {
    const out = this.notes;
    this.notes = [];
    return out;
  }

  /** Bars as steps: note count, active lanes and first/last sounding 16th of each bar (src/dj/analysis.ts). */
  analyze(): TrackAnalysis {
    const midi = this.midi;
    const barTicks = this.rowTicks * ROWS_PER_BAR;
    const bars = Array.from({ length: this.lengthBars }, () => ({ notes: 0, lanes: new Set<number>(), first: -1, last: -1 }));
    // Key: every pitched note weighted by its length (note-on to note-off, at most a bar); channel 10 is drums.
    const histogram = new PitchHistogram();
    // Roles: channel 10 is drums; otherwise the General MIDI program in force at each note, or a low note range.
    const tally = new RoleTally(this.lanes.length);
    const program = new Map<number, number>();
    if (midi) {
      for (const track of midi.tracks) {
        const offset = midi.portChannelOffsetMap[track.port] ?? 0;
        const held = new Map<number, number>();
        for (const ev of track.events) {
          const status = ev.statusByte as number;
          const kind = status & 0xf0;
          const channel = status & 0x0f;
          if (kind === 0xc0 && ev.data) program.set(channel + offset, ev.data[0]);
          if ((kind === 0x80 || kind === 0x90) && ev.data && channel !== 9) {
            const id = channel * 128 + ev.data[0];
            const on = held.get(id);
            if (on !== undefined) {
              histogram.add(channel + offset, ev.data[0], Math.min(barTicks, Math.max(1, ev.ticks - on)));
              held.delete(id);
            }
            if (kind === 0x90 && ev.data[1] > 0) held.set(id, ev.ticks);
          }
          if (kind !== 0x90 || !ev.data || ev.data[1] === 0) continue;
          const lane = this.laneOf.get((status & 0x0f) + offset);
          const bar = Math.floor(ev.ticks / barTicks);
          if (lane === undefined || bar < 0 || bar >= bars.length) continue;
          if (channel === 9) tally.note(lane, 'drums');
          else tally.note(lane, roleFromProgram(program.get(channel + offset) ?? 0), ev.data[0]);
          const b = bars[bar];
          const row = Math.floor((ev.ticks - bar * barTicks) / this.rowTicks);
          b.notes++;
          b.lanes.add(lane);
          if (b.first < 0 || row < b.first) b.first = row;
          if (row > b.last) b.last = row;
        }
      }
    }
    const steps: RawStep[] = bars.map((b, i) => {
      const startMs = this.secondsAtTick(i * barTicks) * 1000;
      const endMs = this.secondsAtTick((i + 1) * barTicks) * 1000;
      return {
        order: i, pattern: i, startRow: 0, endRow: ROWS_PER_BAR, startMs, durationMs: endMs - startMs,
        notes: b.notes, activeChannels: b.lanes.size, firstSoundRow: b.first, lastSoundRow: b.last,
        rowMs: (endMs - startMs) / ROWS_PER_BAR,
      };
    });
    const analysis = finishAnalysis(steps, -1, this.lanes.length, histogram.detect());
    Object.assign(analysis, tally.classify());
    return analysis;
  }

  setMute(lane: number, muted: boolean): void {
    const ch = this.lanes[lane];
    if (ch === undefined || !this.synth) return;
    this.muted[lane] = muted;
    const channel = this.synth.midiChannels[ch];
    channel?.setSystemParameter('isMuted', muted);
    // Cut sounding notes too, like a tracker channel mute (otherwise held notes ring out).
    if (muted) channel?.stopAllNotes(true);
  }

  setPosition(order: number, row = 0): void {
    if (!this.seq) return;
    const bar = Math.max(0, Math.min(this.lengthBars - 1, order));
    const targetRow = Math.max(0, Math.min(ROWS_PER_BAR - 1, row));
    const targetSeconds = this.secondsAtTick((bar * ROWS_PER_BAR + targetRow) * this.rowTicks);
    // The final bar can be partial.
    this.seq.currentTime = Math.min(targetSeconds, Math.max(0, (this.midi?.duration ?? 0) - 0.001));
  }

  restart(): void {
    this.loops = 0;
    if (this.seq) this.seq.isFinished = false;
    this.setPosition(0);
    this.synth?.stopAll(true);
  }

  setTempoRelative(factor: number): void {
    if (this.seq && factor > 0) this.seq.playbackRate = 1 / factor;
  }
}
