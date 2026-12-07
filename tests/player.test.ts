import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeckId, DeckState, MixerCommand, MixerEvent } from '../src/audio/protocol';
import type { FrameInfo, ModuleMeta } from '../src/audio/xmp-engine';
import { Player, type MixerPort, type Track } from '../src/dj/player';

function info(over: Partial<FrameInfo> = {}): FrameInfo {
  return {
    pos: 0, pattern: 0, row: 0, numRows: 64, speed: 6, bpm: 125, timeMs: 0, totalMs: 120_000,
    loopCount: 0, channels: 4, length: 20, restart: 0, frame: 0, channel: [], ...over,
  };
}

const META: ModuleMeta = { title: 't', format: 'Protracker', channels: 4, length: 20, instruments: [], orderRows: [], durationMs: 120_000 };

class FakeMixer implements MixerPort {
  private wallStart = Date.now();
  private audioStart = 10;
  private frozen = false;
  ctx: MixerPort['ctx'];
  state: [DeckState, DeckState] = [this.empty(), this.empty()];
  meta: [ModuleMeta | null, ModuleMeta | null] = [null, null];
  sent: MixerCommand[] = [];
  fades: { from: DeckId; to: DeckId; start: number; seconds: number }[] = [];
  gains: [number, number] = [1, 0];
  bpmByLoad: number[] = [];
  private fn: ((ev: MixerEvent) => void) | null = null;

  constructor() {
    const clock = this;
    this.ctx = { get currentTime() {
      return clock.audioStart + (clock.frozen ? 0 : (Date.now() - clock.wallStart) / 1000);
    }, get state() { return clock.frozen ? 'suspended' : 'running'; } };
  }

  freezeClock() {
    this.audioStart = this.ctx.currentTime;
    this.frozen = true;
  }

  resumeClock() {
    this.wallStart = Date.now();
    this.frozen = false;
  }

  empty(): DeckState {
    return { playing: false, loaded: false, info: null, tempoFactor: 1, loopPattern: false, loopOrder: -1 };
  }
  on(fn: (ev: MixerEvent) => void) {
    this.fn = fn;
    return () => {};
  }
  emit(ev: MixerEvent) {
    if (ev.type === 'state') this.state[ev.deck] = ev.state;
    this.fn?.(ev);
  }
  send(cmd: MixerCommand) {
    this.sent.push(cmd);
    const s = this.state[cmd.deck];
    if (cmd.type === 'play' && cmd.syncTo === undefined) s.playing = true;
    if (cmd.type === 'pause') s.playing = false;
    if (cmd.type === 'tempo') s.tempoFactor = cmd.factor;
  }
  async load(deck: DeckId, _data: ArrayBuffer) {
    const bpm = this.bpmByLoad.shift() ?? 125;
    this.meta[deck] = META;
    this.state[deck] = { ...this.empty(), loaded: true, info: info({ bpm }) };
    return META;
  }
  setDeckGain(deck: DeckId, v: number) {
    this.gains[deck] = v;
  }
  crossfade(from: DeckId, to: DeckId, start: number, seconds: number) {
    this.fades.push({ from, to, start, seconds });
    return start + seconds;
  }
  last<T extends MixerCommand['type']>(type: T): Extract<MixerCommand, { type: T }> | undefined {
    return [...this.sent].reverse().find((c) => c.type === type) as Extract<MixerCommand, { type: T }> | undefined;
  }
}

const tracks: Track[] = ['a', 'b', 'c'].map((id) => ({
  id,
  name: id,
  source: 'set',
  ext: 'MOD',
  getData: async () => new ArrayBuffer(8),
}));

async function flush() {
  for (let i = 0; i < 5; i++) await Promise.resolve();
}

describe('Player with Auto DJ', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('advances to the next pattern on the next beat with loop disabled', async () => {
    const m = new FakeMixer();
    const p = new Player(m);
    p.setPlaylist(tracks);
    await p.playIndex(0);
    p.jumpBy(1);
    expect(m.last('jump')).toEqual({ type: 'jump', deck: 0, order: 1, quantize: 'beat' });
    expect(m.state[0].loopPattern).toBe(false);
  });

  it('seeks to a beat and crossfades for one bar without changing the song or its mutes', async () => {
    const m = new FakeMixer();
    const p = new Player(m);
    p.setPlaylist(tracks);
    await p.playIndex(0);
    p.toggleMute(2);
    await p.seek(3, 0.53);
    expect(m.last('jump')).toMatchObject({ deck: 1, order: 3, row: 32, quantize: 'now' });
    expect(m.last('play')).toMatchObject({ deck: 1, syncTo: 0, quantize: 'beat' });
    expect(m.last('muteMask')).toMatchObject({ deck: 1, muted: [false, false, true, false] });
    m.emit({ type: 'started', deck: 1, contextTime: m.ctx.currentTime });
    expect(m.fades[0].seconds).toBeCloseTo(1.92);
    vi.advanceTimersByTime(2300);
    expect(p.mix).toBeNull();
    expect(p.active).toBe(1);
    expect(p.track?.id).toBe('a');
    expect(p.muted[2]).toBe(true);
  });

  it('seeks a paused song without starting either deck', async () => {
    const m = new FakeMixer();
    const p = new Player(m);
    p.setPlaylist(tracks);
    await p.playIndex(0);
    p.togglePlay();
    await p.seek(3, 0.5);
    expect(m.last('jump')).toMatchObject({ deck: 0, order: 3, row: 32, quantize: 'now' });
    expect(p.playing).toBe(false);
    expect(p.mix).toBeNull();
    expect(m.fades).toEqual([]);
  });

  it('preloads the next track on the idle deck and mixes at the exit pattern with tempo match', async () => {
    const m = new FakeMixer();
    m.bpmByLoad = [125, 131, 125];
    const p = new Player(m);
    p.setPlaylist(tracks);
    p.setAutoDj(true);
    await p.playIndex(0);
    await flush();
    expect(p.active).toBe(0);
    expect(p.nextReady).toBe(true);
    expect(m.state[1].loaded).toBe(true);

    // Before the exit point nothing happens.
    m.emit({ type: 'pattern', deck: 0, pos: 10, contextTime: 20 });
    expect(p.mix).toBeNull();

    // Exit point (length 20 - 4 patterns): the incoming deck waits for deck 0's next pattern.
    m.emit({ type: 'pattern', deck: 0, pos: 16, contextTime: 30 });
    expect(p.mix?.phase).toBe('waiting');
    const play = m.last('play')!;
    expect(play).toMatchObject({ deck: 1, syncTo: 0, quantize: 'pattern' });
    const tempo = m.last('tempo')!;
    expect(tempo.deck).toBe(1);
    expect(tempo.factor).toBeCloseTo(131 / 125, 6);

    // Deck 1 starts on the boundary: crossfade over 2 patterns of deck 0 (2 x 7.68 s).
    m.emit({ type: 'started', deck: 1, contextTime: 37.68 });
    expect(m.fades).toHaveLength(1);
    expect(m.fades[0]).toMatchObject({ from: 0, to: 1, start: 37.68 });
    expect(m.fades[0].seconds).toBeCloseTo(15.36, 2);

    // After the fade the decks swap and the old one stops.
    vi.advanceTimersByTime((37.68 - 10 + 15.36) * 1000 + 200);
    expect(p.active).toBe(1);
    expect(p.index).toBe(1);
    expect(p.mix).toBeNull();
    expect(m.sent.some((c) => c.type === 'pause' && c.deck === 0)).toBe(true);

    // Tempo glides back to 1 over the settle time.
    vi.advanceTimersByTime(p.settings.settleSeconds * 1000 + 100);
    expect(m.last('tempo')).toMatchObject({ deck: 1, factor: 1 });
    await flush();
    expect(p.nextReady).toBe(true);
    expect(m.state[0].loaded).toBe(true);
  });

  it('only crossfades when tempos are too far apart', async () => {
    const m = new FakeMixer();
    m.bpmByLoad = [125, 160];
    const p = new Player(m);
    p.setPlaylist(tracks);
    p.setAutoDj(true);
    await p.playIndex(0);
    await flush();
    m.emit({ type: 'pattern', deck: 0, pos: 17, contextTime: 30 });
    expect(p.mix?.match.matched).toBe(false);
    expect(m.last('tempo')).toMatchObject({ deck: 1, factor: 1 });
  });

  it('without Auto DJ the end of a song cuts to the next track', async () => {
    const m = new FakeMixer();
    const p = new Player(m);
    p.setPlaylist(tracks);
    await p.playIndex(0);
    m.emit({ type: 'ended', deck: 0, contextTime: 50 });
    await flush();
    expect(p.index).toBe(1);
    expect(p.active).toBe(0);
    expect(m.fades).toHaveLength(0);
  });

  it('solo mutes every other channel and toggling it back restores previous mutes', async () => {
    const m = new FakeMixer();
    const p = new Player(m);
    p.setPlaylist(tracks);
    await p.playIndex(0);
    p.toggleMute(1);
    expect(m.last('muteMask')!.muted).toEqual([false, true, false, false]);
    p.toggleSolo(2);
    expect(m.last('muteMask')!.muted).toEqual([true, true, false, true]);
    p.toggleSolo(2);
    expect(m.last('muteMask')!.muted).toEqual([false, true, false, false]);
  });

  it('tapping a track during a mix cancels it and plays the track on the live deck', async () => {
    const m = new FakeMixer();
    const p = new Player(m);
    p.setPlaylist(tracks);
    p.setAutoDj(true);
    await p.playIndex(0);
    await flush();
    m.emit({ type: 'pattern', deck: 0, pos: 18, contextTime: 30 });
    expect(p.mix).not.toBeNull();
    await p.playIndex(2);
    expect(p.mix).toBeNull();
    expect(p.index).toBe(2);
    expect(m.gains).toEqual([1, 0]);
  });

  it('pins the active track when replacing upcoming songs and preloads the new successor', async () => {
    const m = new FakeMixer();
    const p = new Player(m);
    p.setPlaylist(tracks);
    p.setAutoDj(true);
    await p.playIndex(0);
    await flush();
    const replacement = { ...tracks[2], getData: vi.fn(async () => new ArrayBuffer(8)) };
    p.setPlaylist([replacement]);
    expect(p.playlist.map((track) => track.id)).toEqual(['a', 'c']);
    expect(p.track?.id).toBe('a');
    await flush();
    expect(replacement.getData).toHaveBeenCalledOnce();
    expect(p.nextReady).toBe(true);
  });

  it('seeks to a row using the target order length', async () => {
    const m = new FakeMixer();
    const p = new Player(m);
    p.setPlaylist(tracks);
    await p.playIndex(0);
    m.meta[0] = { ...META, orderRows: [64, 32] };
    await p.seek(1, 0.75);
    expect(m.last('jump')).toMatchObject({ deck: 1, order: 1, row: 24, quantize: 'now' });
  });

  it('keeps the incoming song and applies the latest queue after the mix', async () => {
    const m = new FakeMixer();
    const p = new Player(m);
    p.setPlaylist(tracks);
    p.setAutoDj(true);
    await p.playIndex(0);
    await flush();
    p.startMix();
    const duringMix = p.playlist;
    p.setPlaylist([]);
    m.emit({ type: 'started', deck: 1, contextTime: m.ctx.currentTime });
    p.setPlaylist([tracks[2]]);
    expect(p.playlist).toBe(duringMix);
    vi.advanceTimersByTime(16_000);
    expect(p.track?.id).toBe('b');
    expect(p.playlist.map((track) => track.id)).toEqual(['b', 'c']);
  });

  it('freezes crossfade completion and tempo return while the audio clock is suspended', async () => {
    const m = new FakeMixer();
    m.bpmByLoad = [125, 131, 125];
    const p = new Player(m);
    p.setPlaylist(tracks);
    p.setAutoDj(true);
    await p.playIndex(0);
    await flush();
    p.startMix();
    m.emit({ type: 'started', deck: 1, contextTime: m.ctx.currentTime });
    vi.advanceTimersByTime(6_000);
    m.freezeClock();
    vi.advanceTimersByTime(30_000);
    expect(p.mix?.phase).toBe('fading');
    expect(p.active).toBe(0);

    m.resumeClock();
    vi.advanceTimersByTime(10_000);
    expect(p.track?.id).toBe('b');
    m.freezeClock();
    const duringSettle = m.last('tempo');
    vi.advanceTimersByTime(30_000);
    expect(m.last('tempo')).toBe(duringSettle);
    m.resumeClock();
    vi.advanceTimersByTime(8_500);
    expect(m.last('tempo')).toMatchObject({ deck: 1, factor: 1 });
  });
});
