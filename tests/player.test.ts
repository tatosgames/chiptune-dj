import { GRID_CAPABILITIES } from '../src/audio/deck-engine';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TransitionMove } from '../src/audio/mixer';
import type { DeckId, DeckState, MixerCommand, MixerEvent } from '../src/audio/protocol';
import type { FrameInfo, ModuleMeta } from '../src/audio/xmp-engine';
import { finishAnalysis, type RawStep, type TrackAnalysis } from '../src/dj/analysis';
import { Player, type MixerPort, type Track } from '../src/dj/player';
import { AppError, toErrorInfo } from '../src/errors';
import { onError } from '../src/error-center';

function info(over: Partial<FrameInfo> = {}): FrameInfo {
  return {
    pos: 0, pattern: 0, row: 0, numRows: 64, speed: 6, bpm: 125, timeMs: 0, totalMs: 120_000,
    loopCount: 0, channels: 4, length: 20, restart: 0, frame: 0, channel: [], ...over,
  };
}

const META: ModuleMeta = { title: 't', format: 'Protracker', channels: 4, length: 20, instruments: [], orderRows: [], durationMs: 120_000, capabilities: GRID_CAPABILITIES };

class FakeMixer implements MixerPort {
  private wallStart = Date.now();
  private audioStart = 10;
  private frozen = false;
  ctx: MixerPort['ctx'];
  state: [DeckState, DeckState] = [this.empty(), this.empty()];
  meta: [ModuleMeta | null, ModuleMeta | null] = [null, null];
  sent: MixerCommand[] = [];
  fades: { from: DeckId; to: DeckId; start: number; seconds: number; kind?: string }[] = [];
  transportFades: { target: 0 | 1; seconds: number }[] = [];
  gains: [number, number] = [1, 0];
  trims: [number, number] = [1, 1];
  loads: { deck: DeckId; measure?: boolean; subsong?: number }[] = [];
  bpmByLoad: number[] = [];
  analysisByLoad: (TrackAnalysis | undefined)[] = [];
  metaByLoad: (ModuleMeta | undefined)[] = [];
  recoverProcessor = vi.fn(async () => {});
  restorePosition = vi.fn(async (_deck: DeckId, _position: FrameInfo) => true);
  unlock = vi.fn(async () => { this.resumeClock(); });
  private fn: ((ev: MixerEvent) => void) | null = null;
  private fault: ((ev: Extract<MixerEvent, { type: 'error' }>) => void) | null = null;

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
  onPlaybackFault(fn: (ev: Extract<MixerEvent, { type: 'error' }>) => void) {
    this.fault = fn;
  }
  failPlayback(deck: DeckId, where: string) {
    this.fault?.({ type: 'error', deck, error: toErrorInfo(new AppError('AUDIO_PROCESSOR_CRASHED', 'Audio engine fault'), where) });
    this.state[deck].playing = false;
  }
  emit(ev: MixerEvent) {
    if (ev.type === 'state') this.state[ev.deck] = ev.state;
    if (ev.type === 'started') this.state[ev.deck].playing = true;
    this.fn?.(ev);
  }
  send(cmd: MixerCommand) {
    this.sent.push(cmd);
    const s = this.state[cmd.deck];
    if (cmd.type === 'play' && cmd.syncTo === undefined) s.playing = true;
    if (cmd.type === 'pause') s.playing = false;
    if (cmd.type === 'unload') {
      this.state[cmd.deck] = this.empty();
      this.meta[cmd.deck] = null;
    }
    if (cmd.type === 'loopPattern') s.loopPattern = cmd.enabled;
    if (cmd.type === 'tempo') s.tempoFactor = cmd.factor;
  }
  async load(deck: DeckId, _data: ArrayBuffer, _name?: string, options?: { measure?: boolean; subsong?: number }) {
    this.loads.push({ deck, measure: options?.measure, subsong: options?.subsong });
    const bpm = this.bpmByLoad.shift() ?? 125;
    const analysis = this.analysisByLoad.shift();
    const meta = this.metaByLoad.shift() ?? (analysis ? { ...META, analysis } : META);
    this.meta[deck] = meta;
    this.state[deck] = { ...this.empty(), loaded: true, info: info({ bpm }) };
    return meta;
  }
  setDeckTrim(deck: DeckId, gain: number) {
    this.trims[deck] = gain;
  }
  setDeckGain(deck: DeckId, v: number) {
    this.gains[deck] = v;
  }

  fadeTransport(target: 0 | 1, seconds: number) {
    this.transportFades.push({ target, seconds });
    return this.ctx.currentTime + seconds;
  }
  crossfade(from: DeckId, to: DeckId, start: number, seconds: number, fx?: { kind: string }) {
    this.fades.push({ from, to, start, seconds, kind: fx?.kind });
    return start + seconds;
  }
  moves: TransitionMove[] = [];
  moveTransition(_from: DeckId, _to: DeckId, move: TransitionMove) {
    this.moves.push(move);
    return this.ctx.currentTime + move.seconds;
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

/** 20 orders of 64 rows at 125 BPM / speed 6 (7.68 s each), with `notes[i]` notes per row in order i on 4 channels. */
function analysisOf(notes: number[]): TrackAnalysis {
  const PAT_MS = 7680;
  const steps: RawStep[] = notes.map((n, i) => ({
    order: i, pattern: i, startRow: 0, endRow: 64, startMs: i * PAT_MS, durationMs: PAT_MS, notes: n * 64, activeChannels: n,
    firstSoundRow: n ? 0 : -1, lastSoundRow: n ? 63 : -1, rowMs: PAT_MS / 64,
  }));
  return finishAnalysis(steps, -1, 4);
}

async function flush() {
  for (let i = 0; i < 5; i++) await Promise.resolve();
}

function deferredTrack() {
  let resolve!: (bytes: ArrayBuffer) => void;
  const promise = new Promise<ArrayBuffer>((done) => { resolve = done; });
  return { promise, resolve };
}

describe('Player with Auto DJ', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('resolves bundled paths without rewriting imported names, custom titles or track IDs', () => {
    const file = 'it/TRK - Power Lines.it';
    const player = new Player(new FakeMixer(), false, new Map([[file, 'powerln']]));
    player.setPlaylist([
      { ...tracks[0], name: file },
      { ...tracks[1], name: file, source: 'local' },
      { ...tracks[2], name: 'AC/DC' },
    ]);
    expect(player.playlist.map(({ id, name }) => [id, name])).toEqual([
      ['a', 'powerln'], ['b', file], ['c', 'AC/DC'],
    ]);
  });

  it('can stop a pending load and start a fresh track afterwards', async () => {
    const mixer = new FakeMixer();
    const player = new Player(mixer);
    const pending = deferredTrack();
    player.setPlaylist([{ ...tracks[0], getData: () => pending.promise }, tracks[1]]);

    const first = player.playIndex(0);
    player.stop();
    pending.resolve(new ArrayBuffer(8));
    await first;

    expect(mixer.loads).toHaveLength(0);
    expect(mixer.sent.filter(({ type }) => type === 'play')).toHaveLength(0);
    await player.playIndex(1);
    expect(player.track?.id).toBe('b');
    expect(player.playing).toBe(true);
  });

  it('reports the duration of single-song files from the decoder without another load', async () => {
    const mixer = new FakeMixer();
    const player = new Player(mixer);
    const onDuration = vi.fn();
    mixer.metaByLoad = [
      { ...META, durationMs: 19_500 },
      { ...META, durationMs: 25_250, subsongs: 1 },
      { ...META, durationMs: 9_000, subsongs: 3 },
    ];
    player.setPlaylist(tracks.map((track) => ({ ...track, onDuration })));

    await player.playIndex(0);
    await player.playIndex(1);
    await player.playIndex(2);

    expect(onDuration.mock.calls).toEqual([[19_500], [25_250]]);
    expect(mixer.loads).toHaveLength(3);
    expect(player.playing).toBe(true);
  });

  it('does not skip a queued download that is still loading at a repeated loop boundary', async () => {
    const mixer = new FakeMixer();
    const player = new Player(mixer);
    const pending = deferredTrack();
    player.setPlaylist([tracks[0], { ...tracks[1], waitAtEnd: true, getData: () => pending.promise },
      { ...tracks[2], waitAtEnd: true }]);
    player.setAutoDj(true);
    await player.playIndex(0);
    mixer.emit({ type: 'ended', deck: player.active, contextTime: 50 });
    mixer.emit({ type: 'ended', deck: player.active, contextTime: 55 });
    pending.resolve(new ArrayBuffer(8));
    await flush();
    expect(player.track?.id).toBe('b');
  });

  it('waits for a queued download at the track boundary and stops at the end of the queue', async () => {
    const mixer = new FakeMixer();
    const player = new Player(mixer);
    const pending = deferredTrack();
    player.setPlaylist([tracks[0], { ...tracks[1], waitAtEnd: true, getData: () => pending.promise }]);
    player.setAutoDj(true);
    await player.playIndex(0);
    expect(player.nextReady).toBe(false);
    mixer.emit({ type: 'ended', deck: player.active, contextTime: 50 });
    pending.resolve(new ArrayBuffer(8));
    await flush();
    expect(player.track?.id).toBe('b');
    expect(mixer.state[player.active].playing).toBe(true);

    mixer.emit({ type: 'ended', deck: player.active, contextTime: 75 });
    expect(mixer.state[player.active].playing).toBe(false);
  });

  it('queues the actual prepared track when a permanently invalid successor is skipped', async () => {
    const mixer = new FakeMixer();
    const player = new Player(mixer);
    const getInvalidData = vi.fn(async () => { throw new AppError('CORRUPT_FILE', 'Invalid track'); });
    player.setPlaylist([tracks[0], { ...tracks[1], getData: getInvalidData }, tracks[2]]);
    player.setAutoDj(true);
    await player.playIndex(0);
    await flush();
    await flush();

    expect(getInvalidData).toHaveBeenCalledTimes(1);
    expect(player.nextReady).toBe(true);
    player.startMix('now');
    mixer.emit({ type: 'started', deck: 1, contextTime: mixer.ctx.currentTime });
    vi.advanceTimersByTime(35_000);

    expect(player.track?.id).toBe('c');
    expect(player.playlist.map(({ id }) => id)).toEqual(['a', 'b', 'c']);
  });

  it('uses the first verified offline successor and leaves prior entries in the queue', async () => {
    const network = { onLine: false };
    vi.stubGlobal('navigator', network);
    try {
      const mixer = new FakeMixer();
      const player = new Player(mixer);
      const remote = { ...tracks[1], source: 'online' as const, getData: vi.fn(tracks[1].getData) };
      const available = { ...tracks[2], availableOffline: async () => true };
      player.setPlaylist([tracks[0], remote, available]);
      player.setAutoDj(true);
      await player.playIndex(0);
      await flush();
      await flush();
      expect(player.nextReady).toBe(true);
      player.startMix('now');
      mixer.emit({ type: 'started', deck: 1, contextTime: mixer.ctx.currentTime });
      vi.advanceTimersByTime(35_000);

      expect(remote.getData).not.toHaveBeenCalled();
      expect(player.track?.id).toBe('c');
      expect(player.playlist[1].id).toBe('b');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([false, true])('resumes its offline wait on reconnect only if not stopped (stopped: %s)', async (stopped) => {
    const network = { onLine: false };
    vi.stubGlobal('navigator', network);
    try {
      const mixer = new FakeMixer();
      const player = new Player(mixer);
      const remote = { ...tracks[1], source: 'online' as const, getData: vi.fn(tracks[1].getData) };
      player.setPlaylist([tracks[0], remote]);
      player.setAutoDj(true);
      await player.playIndex(0);
      mixer.emit({ type: 'ended', deck: 0, contextTime: 50 });
      expect(player.playing).toBe(false);
      if (stopped) player.stop();

      network.onLine = true;
      player.networkChanged();
      await flush();
      await flush();
      expect(remote.getData).toHaveBeenCalledTimes(stopped ? 0 : 1);
      expect(player.track?.id).toBe(stopped ? 'a' : 'b');
      expect(player.playing).toBe(!stopped);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('tries a transient successor failure once and logs the successful retry', async () => {
    const mixer = new FakeMixer();
    const player = new Player(mixer);
    const download = vi.fn(tracks[1].getData)
      .mockRejectedValueOnce(new AppError('NETWORK_FAILED', 'Busy', { details: { status: 503 } }));
    player.setPlaylist([tracks[0], { ...tracks[1], getData: download }, tracks[2]]);
    player.setAutoDj(true);
    const errors = vi.fn();
    const unsubscribe = onError(errors);
    try {
      await player.playIndex(0);
      await flush();
      await flush();
    } finally {
      unsubscribe();
    }

    expect(download).toHaveBeenCalledTimes(2);
    expect(errors).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ where: 'player.preloadNext', outcome: 'recovered' }));
    expect(player.nextReady).toBe(true);
    player.startMix('now');
    expect(player.mix?.trackId).toBe('b');
  });

  it('rebuilds the worklet after a playback fault and restores deck position once', async () => {
    const mixer = new FakeMixer();
    const player = new Player(mixer);
    player.setPlaylist(tracks);
    await player.playIndex(0);
    const position = info({ row: 33, pos: 4, timeMs: 33_200 });
    mixer.state[0].info = position;
    mixer.failPlayback(0, 'mixer.processor');
    await flush();
    await flush();

    expect(mixer.recoverProcessor).toHaveBeenCalledTimes(1);
    expect(mixer.restorePosition).toHaveBeenCalledExactlyOnceWith(0, position);
    expect(player.track?.id).toBe('a');
    expect(player.playing).toBe(true);
    mixer.failPlayback(0, 'mixer.processor');
    await flush();
    expect(mixer.recoverProcessor).toHaveBeenCalledTimes(1);
    expect(player.error).toBe('Audio engine fault');
    player.togglePlay();
    await flush();
    await flush();
    expect(mixer.recoverProcessor).toHaveBeenCalledTimes(2);
    expect(player.playing).toBe(true);
  });

  it('preserves a manual selection when the old active deck crashes during download', async () => {
    const mixer = new FakeMixer();
    const player = new Player(mixer);
    const selected = deferredTrack();
    const download = vi.fn(() => selected.promise);
    player.setPlaylist([tracks[0], tracks[1], { ...tracks[2], getData: download }]);
    await player.playIndex(0);
    const selection = player.playIndex(2);
    mixer.failPlayback(0, 'worklet.process');
    selected.resolve(new ArrayBuffer(8));
    await selection;

    expect(download).toHaveBeenCalledTimes(1);
    expect(mixer.restorePosition).not.toHaveBeenCalled();
    expect(player.track?.id).toBe('c');
    expect(player.playing).toBe(true);
  });

  it('cancels a stale transition when the active deck fails during its crossfade', async () => {
    const mixer = new FakeMixer();
    const player = new Player(mixer);
    player.setPlaylist(tracks);
    player.setAutoDj(true);
    await player.playIndex(0);
    await flush();
    player.startMix('now');
    mixer.emit({ type: 'started', deck: 1, contextTime: mixer.ctx.currentTime });
    expect(player.mix?.phase).toBe('fading');

    mixer.failPlayback(0, 'worklet.process');
    await flush();
    await flush();
    vi.advanceTimersByTime(35_000);

    expect(player.mix).toBeNull();
    expect(player.active).toBe(0);
    expect(player.track?.id).toBe('a');
    expect(player.playing).toBe(true);
    expect(mixer.restorePosition).toHaveBeenCalledTimes(1);
    expect(player.playlist.map(({ id }) => id)).toEqual(['a', 'b', 'c']);
  });

  it('does not resume playback late if transport is stopped during recovery', async () => {
    const mixer = new FakeMixer();
    const player = new Player(mixer);
    const restoring = deferredTrack();
    mixer.recoverProcessor.mockImplementationOnce(async () => { await restoring.promise; });
    player.setPlaylist(tracks);
    await player.playIndex(0);
    mixer.failPlayback(0, 'mixer.processor');
    player.stop();
    restoring.resolve(new ArrayBuffer(8));
    await flush();

    expect(mixer.restorePosition).not.toHaveBeenCalled();
    expect(player.playing).toBe(false);
  });

  it('waits for Resume after recovery if the audio context is suspended', async () => {
    const mixer = new FakeMixer();
    const player = new Player(mixer);
    player.setPlaylist(tracks);
    await player.playIndex(0);
    mixer.freezeClock();
    mixer.failPlayback(0, 'worklet.process');
    await flush();
    await flush();

    expect(player.view().needsResume).toBe(true);
    expect(player.playing).toBe(false);
    player.togglePlay();
    await flush();
    expect(mixer.unlock).toHaveBeenCalledTimes(1);
    expect(player.view().needsResume).toBe(false);
    expect(player.playing).toBe(true);
  });

  it('only warms the next queued file while playing and reuses an in-flight preload for manual Next', async () => {
    const mixer = new FakeMixer();
    const player = new Player(mixer);
    const next = deferredTrack();
    const files = tracks.map((track) => ({ ...track, getData: vi.fn(track.getData) }));
    files[1].getData.mockReturnValue(next.promise);
    player.setPlaylist(files);
    expect(files.every((track) => track.getData.mock.calls.length === 0)).toBe(true);

    await player.playIndex(0);
    expect(files[0].getData).toHaveBeenCalledWith('high');
    expect(files[1].getData).toHaveBeenCalledExactlyOnceWith('low');
    expect(files[2].getData).not.toHaveBeenCalled();
    expect(mixer.state[1].loaded).toBe(false);

    player.next();
    expect(files[1].getData).toHaveBeenCalledTimes(1);
    expect(files[2].getData).not.toHaveBeenCalled();
    next.resolve(new ArrayBuffer(8));
    await flush();
    expect(files[1].getData).toHaveBeenCalledTimes(1);
    expect(mixer.loads.map((load) => load.deck)).toEqual([0, 0]);
    expect(files[2].getData).toHaveBeenCalledExactlyOnceWith('low');
  });

  it('gives a manually selected track priority and drops a stale Auto DJ preparation', async () => {
    const mixer = new FakeMixer();
    const player = new Player(mixer);
    const next = deferredTrack();
    const files = tracks.map((track) => ({ ...track, getData: vi.fn(track.getData) }));
    files[1].getData.mockReturnValue(next.promise);
    player.setPlaylist(files);
    player.setAutoDj(true);
    await player.playIndex(0);
    expect(files[1].getData).toHaveBeenCalledExactlyOnceWith('high');
    await player.playIndex(2);
    next.resolve(new ArrayBuffer(8));
    await flush();
    expect(files[2].getData).toHaveBeenCalledExactlyOnceWith('high');
    expect(mixer.loads.map((load) => load.deck)).toEqual([0, 0]);
    expect(player.nextReady).toBe(false);
  });

  it('waits for resume before warming a new successor selected while paused', async () => {
    const mixer = new FakeMixer();
    const player = new Player(mixer);
    const files = tracks.map((track) => ({ ...track, getData: vi.fn(track.getData) }));
    player.setPlaylist(files);
    await player.playIndex(0);
    player.togglePlay();
    vi.advanceTimersByTime(1100);
    player.setPlaylist([files[0], files[2]]);
    expect(files[2].getData).not.toHaveBeenCalled();
    player.togglePlay();
    expect(files[2].getData).toHaveBeenCalledExactlyOnceWith('low');
  });

  it('fades initial play, pause and resume over two beats at the track tempo', async () => {
    const m = new FakeMixer();
    const p = new Player(m);
    p.setPlaylist(tracks);
    await p.playIndex(0);
    expect(m.transportFades).toEqual([{ target: 0, seconds: 0 }]);
    m.emit({ type: 'started', deck: 0, contextTime: m.ctx.currentTime });
    expect(m.transportFades.at(-1)).toEqual({ target: 1, seconds: 0.96 });
    p.togglePlay();
    expect(m.transportFades.at(-1)).toEqual({ target: 0, seconds: 0.96 });
    vi.advanceTimersByTime(900);
    expect(p.playing).toBe(true);
    vi.advanceTimersByTime(100);
    expect(p.playing).toBe(false);
    p.togglePlay();
    expect(m.transportFades.at(-1)).toEqual({ target: 1, seconds: 0.96 });
    expect(p.playing).toBe(true);
  });

  it('reverses a fade-out when Play/Pause is pressed again and keeps the deck running', async () => {
    const m = new FakeMixer();
    const p = new Player(m);
    p.setPlaylist(tracks);
    await p.playIndex(0);
    m.emit({ type: 'started', deck: 0, contextTime: m.ctx.currentTime });
    p.togglePlay();
    vi.advanceTimersByTime(350);
    p.togglePlay();
    vi.advanceTimersByTime(1100);
    expect(m.transportFades.slice(-2)).toEqual([
      { target: 0, seconds: 0.96 }, { target: 1, seconds: 0.96 },
    ]);
    expect(p.playing).toBe(true);
  });

  it('pauses both decks only after the transport fade during a mix', async () => {
    const m = new FakeMixer();
    const p = new Player(m);
    p.setPlaylist(tracks);
    p.setAutoDj(true);
    await p.playIndex(0);
    m.emit({ type: 'started', deck: 0, contextTime: m.ctx.currentTime });
    await flush();
    p.startMix();
    m.state[1].playing = true;
    m.emit({ type: 'started', deck: 1, contextTime: m.ctx.currentTime });
    p.togglePlay();
    vi.advanceTimersByTime(900);
    expect(m.state.map((deck) => deck.playing)).toEqual([true, true]);
    vi.advanceTimersByTime(100);
    expect(m.state.map((deck) => deck.playing)).toEqual([false, false]);
    p.togglePlay();
    expect(m.state.map((deck) => deck.playing)).toEqual([true, true]);
  });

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
    vi.advanceTimersByTime(1930);
    expect(m.last('unload')).toBeUndefined();
    vi.advanceTimersByTime(370);
    expect(p.mix).toBeNull();
    expect(p.active).toBe(1);
    expect(p.track?.id).toBe('a');
    expect(p.muted[2]).toBe(true);
    expect(m.last('unload')).toEqual({ type: 'unload', deck: 0 });
    expect(m.state[1].playing).toBe(true);
  });

  it('seeks a paused song without starting either deck', async () => {
    const m = new FakeMixer();
    const p = new Player(m);
    p.setPlaylist(tracks);
    await p.playIndex(0);
    p.togglePlay();
    vi.advanceTimersByTime(1000);
    await p.seek(3, 0.5);
    expect(m.last('jump')).toMatchObject({ deck: 0, order: 3, row: 32, quantize: 'now' });
    expect(p.playing).toBe(false);
    expect(p.mix).toBeNull();
    expect(m.fades).toEqual([]);
  });

  it('uses the time remaining to mix a console track without beat matching', async () => {
    const mixer = new FakeMixer();
    const player = new Player(mixer);
    player.setPlaylist(tracks);
    player.setAutoDj(true);
    await player.playIndex(0);
    await flush();
    mixer.meta[0] = { ...META, format: 'SPC', capabilities: { ...GRID_CAPABILITIES, grid: false } };
    const deck = { ...mixer.state[0], info: info({ bpm: 0, timeMs: 117_000 }) };
    mixer.emit({ type: 'state', deck: 0, state: deck });
    expect(mixer.last('play')).toMatchObject({ deck: 1, syncTo: 0, quantize: 'now' });
    expect(player.mix?.match).toEqual({ factor: 1, matched: false, ratio: 1 });
    mixer.emit({ type: 'started', deck: 1, contextTime: mixer.ctx.currentTime });
    expect(mixer.fades[0].seconds).toBe(3);
  });

  it('beat-matches two console tracks from their audio analysis and mixes at the measured outro', async () => {
    const mixer = new FakeMixer();
    const player = new Player(mixer);
    player.setPlaylist(tracks);
    player.setAutoDj(true);
    await player.playIndex(0);
    await flush();
    const consoleMeta = (bpm: number): ModuleMeta => {
      const periodMs = 60000 / bpm;
      const steps = Array.from({ length: 12 }, (_, i) => ({
        order: i, pattern: i, startRow: 0, endRow: 10, startMs: i * 10000, durationMs: 10000, notes: 0, activeChannels: 0,
        energy: 0.5, firstSoundRow: 0, lastSoundRow: 9, rowMs: 1000,
      }));
      return {
        ...META, format: 'SPC', durationMs: 120_000, capabilities: { ...GRID_CAPABILITIES, grid: false },
        analysis: {
          steps, loopsTo: -1, durationMs: 120_000, firstSoundMs: 500, lastSoundMs: 118_000,
          intro: { start: { step: 0, row: 0.5, ms: 500 }, endMs: 15_000 },
          outro: { start: { step: 10, row: 0, ms: 100_000 }, endMs: 118_000 },
          introEnergy: 0.3, outroEnergy: 0.3,
          beat: { bpm, periodMs, firstMs: 500, downbeatMs: 500, confidence: 0.8 },
        },
      };
    };
    mixer.meta[0] = consoleMeta(132);
    mixer.meta[1] = consoleMeta(128);
    const bar = (60000 / 132) * 4;
    // Before the bar that leads into the outro: nothing happens.
    mixer.emit({ type: 'state', deck: 0, state: { ...mixer.state[0], info: info({ bpm: 0, timeMs: 100_000 - bar - 50 }) } });
    expect(player.mix).toBeNull();
    mixer.emit({ type: 'state', deck: 0, state: { ...mixer.state[0], info: info({ bpm: 0, timeMs: 100_000 - bar + 10 }) } });
    expect(player.mix?.match.matched).toBe(true);
    expect(player.mix?.match.factor).toBeCloseTo(128 / 132, 4);
    expect(mixer.sent).toContainEqual({ type: 'jump', deck: 1, order: 0, row: 0.5, quantize: 'now' });
    expect(mixer.last('play')).toMatchObject({ deck: 1, syncTo: 0, quantize: 'beat', grid: { periodMs: bar, phaseMs: 500 } });
    mixer.emit({ type: 'started', deck: 1, contextTime: mixer.ctx.currentTime });
    // The crossfade lasts B's intro (14.5 s of song at B's sped-up tempo), shorter than A's 18 s outro.
    expect(mixer.fades[0].seconds).toBeCloseTo(14.5 * (128 / 132), 2);
  });

  it('plays another song of a multi-song file and remembers it', async () => {
    const stored = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => stored.get(k) ?? null, setItem: (k: string, v: string) => void stored.set(k, v),
    });
    const mixer = new FakeMixer();
    const player = new Player(mixer);
    player.setPlaylist(tracks);
    await player.playIndex(0);
    expect(mixer.loads.at(-1)).toMatchObject({ deck: 0, subsong: undefined });
    mixer.meta[0] = { ...META, format: 'NSF', subsongs: 12, subsong: 0, capabilities: { ...GRID_CAPABILITIES, grid: false } };
    expect(player.subsong).toEqual({ index: 0, count: 12 });
    player.setSubsong(12);
    expect(mixer.loads.at(-1)?.subsong).toBeUndefined();
    player.setSubsong(4);
    await flush();
    expect(mixer.loads.at(-1)).toMatchObject({ deck: player.active, subsong: 4 });
    // A new session keeps the choice for that file.
    const again = new FakeMixer();
    const other = new Player(again);
    other.setPlaylist(tracks);
    await other.playIndex(0);
    expect(again.loads.at(-1)?.subsong).toBe(4);
    vi.unstubAllGlobals();
  });

  it('skips a silent opening at the mix for free jumps, and ahead of it for decoders that jump through the worker', async () => {
    const steps = [{ order: 0, pattern: 0, startRow: 0, endRow: 10, startMs: 0, durationMs: 10000, notes: 0, activeChannels: 0,
      energy: 0.5, firstSoundRow: 0, lastSoundRow: 9, rowMs: 1000 }];
    const analysis: TrackAnalysis = {
      steps, loopsTo: -1, durationMs: 10000, firstSoundMs: 5000, lastSoundMs: 9000,
      intro: { start: { step: 0, row: 5, ms: 5000 }, endMs: 6000 },
      outro: { start: { step: 0, row: 8, ms: 8000 }, endMs: 9000 }, introEnergy: 0.3, outroEnergy: 0.3,
    };
    const run = async (instantSeek: boolean) => {
      const mixer = new FakeMixer();
      mixer.metaByLoad = [undefined, { ...META, format: 'X', analysis, capabilities: { ...GRID_CAPABILITIES, grid: false, instantSeek } }];
      const player = new Player(mixer);
      player.setPlaylist(tracks);
      player.setAutoDj(true);
      await player.playIndex(0);
      await flush();
      // A cue made ahead is only for a deck that still waits when it is ready.
      const jumps = () => mixer.sent.filter((c) => c.type === 'jump' && c.deck === 1 && !!c.whileIdle === !instantSeek).length;
      const cued = jumps();
      player.startMix('pattern');
      return { cued, atMix: jumps() - cued };
    };
    expect(await run(true)).toEqual({ cued: 0, atMix: 1 });
    expect(await run(false)).toEqual({ cued: 1, atMix: 0 });
  });

  it('only crossfades into a console track that cannot change speed', async () => {
    const mixer = new FakeMixer();
    const player = new Player(mixer);
    player.setPlaylist(tracks);
    player.setAutoDj(true);
    await player.playIndex(0);
    await flush();
    mixer.meta[1] = { ...META, format: 'MINIUSF', capabilities: { ...GRID_CAPABILITIES, grid: false, tempo: false } };
    player.startMix('pattern');
    expect(player.mix?.match).toEqual({ factor: 1, matched: false, ratio: 1 });
    expect(player.mix?.kind).toBe('fade');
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

    // After the fade the decks swap and the old one's decoder unloads.
    vi.advanceTimersByTime((37.68 - 10 + 15.36) * 1000 + 200);
    expect(p.active).toBe(1);
    expect(p.index).toBe(1);
    expect(p.mix).toBeNull();
    expect(m.last('unload')).toEqual({ type: 'unload', deck: 0 });
    expect(m.state[0].loaded).toBe(false);

    // Tempo glides back to 1 over the settle time.
    vi.advanceTimersByTime(p.settings.settleSeconds * 1000 + 100);
    expect(m.last('tempo')).toMatchObject({ deck: 1, factor: 1 });
    await flush();
    expect(p.nextReady).toBe(true);
    expect(m.state[0].loaded).toBe(true);
  });

  it('unloads the outgoing decoder after the last echo transition and keeps the active deck resumable', async () => {
    const m = new FakeMixer();
    const p = new Player(m);
    p.setPlaylist(tracks.slice(0, 2));
    p.setAutoDj(true);
    p.setTransition('echo');
    await p.playIndex(0);
    await flush();
    p.startMix();
    m.emit({ type: 'started', deck: 1, contextTime: m.ctx.currentTime });
    expect(m.fades[0]).toMatchObject({ kind: 'echo' });
    const fadeMs = Math.round(m.fades[0].seconds * 1000);
    const gains = vi.spyOn(m, 'setDeckGain');
    vi.advanceTimersByTime(fadeMs);
    expect(m.state[0].playing).toBe(true);
    expect(m.last('unload')).toBeUndefined();
    vi.advanceTimersByTime(200);
    expect(m.last('unload')).toEqual({ type: 'unload', deck: 0 });
    expect(gains).not.toHaveBeenCalledWith(0, expect.any(Number));
    expect(m.state[0].loaded).toBe(false);
    expect(p.track?.id).toBe('b');

    p.togglePlay();
    vi.advanceTimersByTime(1000);
    expect(p.playing).toBe(false);
    expect(m.state[1].loaded).toBe(true);
    p.togglePlay();
    expect(p.playing).toBe(true);
    expect(m.loads).toHaveLength(2);
  });

  it('mixes on the analysed outro, starts the next song at its intro and loops a short outro', async () => {
    const m = new FakeMixer();
    // A: dense until order 16, a lighter order 17, then silence. B: silent order 0, light intro (1-2), dense from 3.
    m.analysisByLoad = [
      analysisOf([...Array(17).fill(4), 1, 0, 0]),
      analysisOf([0, 1, 1, ...Array(17).fill(4)]),
    ];
    const p = new Player(m);
    p.setPlaylist(tracks);
    p.setAutoDj(true);
    await p.playIndex(0);
    await flush();
    expect(p.nextReady).toBe(true);

    // The fixed rule would mix at order 16 of 20; the analysed outro starts at 17, so the trigger is order 16.
    m.emit({ type: 'pattern', deck: 0, pos: 15, contextTime: 20 });
    expect(p.mix).toBeNull();
    m.emit({ type: 'pattern', deck: 0, pos: 16, contextTime: 30 });
    expect(p.mix?.phase).toBe('waiting');
    // B skips its silent opening.
    expect(m.sent.find((c) => c.type === 'jump' && c.deck === 1)).toMatchObject({ order: 1, row: 0, quantize: 'now' });

    // Crossfade: B's 2-pattern intro, longer than A's 1-pattern outro, so A's last musical pattern repeats once.
    m.emit({ type: 'started', deck: 1, contextTime: 37.68 });
    expect(m.fades[0].seconds).toBeCloseTo(15.36, 2);
    expect(p.mix?.extendOrder).toBe(17);
    m.emit({ type: 'pattern', deck: 0, pos: 17, contextTime: 37.68 });
    expect(m.last('loopPattern')).toMatchObject({ deck: 0, enabled: true, order: 17 });

    vi.advanceTimersByTime((37.68 - 10 + 15.36) * 1000 + 200);
    expect(p.active).toBe(1);
    expect(m.last('unload')).toEqual({ type: 'unload', deck: 0 });
    expect(m.state[0].loopPattern).toBe(false);
  });

  it('a cut waits for the end of the music and switches on the beat without overlap', async () => {
    const m = new FakeMixer();
    m.analysisByLoad = [analysisOf([...Array(17).fill(4), 1, 0, 0]), analysisOf([0, 1, 1, ...Array(17).fill(4)])];
    const p = new Player(m);
    p.setPlaylist(tracks);
    p.setAutoDj(true);
    p.setTransition('cut');
    await p.playIndex(0);
    await flush();
    m.emit({ type: 'pattern', deck: 0, pos: 16, contextTime: 30 });
    expect(p.mix).toBeNull(); // a fade would start here; a cut waits for the last musical pattern
    m.emit({ type: 'pattern', deck: 0, pos: 17, contextTime: 37.68 });
    expect(p.mix?.kind).toBe('cut');
    m.emit({ type: 'started', deck: 1, contextTime: 45.36 });
    expect(m.fades[0]).toMatchObject({ kind: 'cut' });
    expect(m.fades[0].seconds).toBeLessThan(0.1);
    expect(p.mix?.extendOrder).toBe(-1);
  });

  it('a cut lands on the beat two beats after the last note when the last pattern is mostly silent', async () => {
    const m = new FakeMixer();
    const a = analysisOf([...Array(17).fill(4), 1, 0, 0]);
    a.steps[17].lastSoundRow = 10; // last note on row 10: cut on row 16 (beat of row 8, plus two beats)
    m.analysisByLoad = [a, analysisOf([0, 1, 1, ...Array(17).fill(4)])];
    const p = new Player(m);
    p.setPlaylist(tracks);
    p.setAutoDj(true);
    p.setTransition('cut');
    await p.playIndex(0);
    await flush();
    m.emit({ type: 'pattern', deck: 0, pos: 17, contextTime: 37.68 });
    expect(p.mix).toBeNull(); // not on the pattern boundary: the row events decide
    const row = (r: number) => m.emit({ type: 'row', deck: 0, pos: 17, row: r, numRows: 64, length: 20, bpm: 125, speed: 6,
      tempoFactor: 1, channels: 4, newRow: true, notes: [], contextTime: 38 });
    row(8);
    expect(p.mix).toBeNull();
    row(12);
    expect(p.mix?.kind).toBe('cut');
    expect(m.last('play')).toMatchObject({ deck: 1, syncTo: 0, quantize: 'beat' });
  });

  it('a channel swap brings the incoming channels in one by one and unloads the outgoing deck', async () => {
    const m = new FakeMixer();
    m.analysisByLoad = [analysisOf([...Array(17).fill(4), 1, 0, 0]), analysisOf([0, 1, 1, ...Array(17).fill(4)])];
    const p = new Player(m);
    p.setPlaylist(tracks);
    p.setAutoDj(true);
    p.setTransition('swap');
    await p.playIndex(0);
    await flush();
    m.emit({ type: 'pattern', deck: 0, pos: 16, contextTime: 30 });
    expect(p.mix?.kind).toBe('swap');
    const masks = () => m.sent.filter((c): c is Extract<MixerCommand, { type: 'muteMask' }> => c.type === 'muteMask');
    expect(masks().at(-1)).toMatchObject({ deck: 1, muted: [true, true, true, true] });
    m.emit({ type: 'started', deck: 1, contextTime: 37.68 });
    expect(m.fades[0]).toMatchObject({ kind: 'swap' });
    vi.advanceTimersByTime((37.68 - 10 + m.fades[0].seconds / 2) * 1000);
    const midway = masks().filter((c) => c.deck === 1).at(-1)!;
    expect(midway.muted.filter(Boolean).length).toBeGreaterThan(0);
    expect(midway.muted.filter(Boolean).length).toBeLessThan(4);
    vi.advanceTimersByTime(m.fades[0].seconds * 1000);
    expect(p.active).toBe(1);
    expect(masks().at(-1)).toEqual({ type: 'muteMask', deck: 1, muted: [false, false, false, false] });
    expect(m.last('unload')).toEqual({ type: 'unload', deck: 0 });
  });

  it('matches volume: measures unknown tracks, applies and remembers the loudness, and can be switched off', async () => {
    const m = new FakeMixer();
    const p = new Player(m);
    p.setPlaylist(tracks);
    p.setAutoDj(true);
    await p.playIndex(0);
    await flush();
    expect(m.loads.map((l) => l.measure)).toEqual([true, true]); // track a live, track b ahead on the idle deck
    expect(m.trims).toEqual([1, 1]);
    m.emit({ type: 'loudness', deck: 1, id: 2, db: -28 }); // b is quiet: boosted by 6 dB
    expect(m.trims[1]).toBeCloseTo(10 ** (6 / 20), 6);
    m.emit({ type: 'loudness', deck: 0, id: 1, db: -16 }); // a is loud: cut by 6 dB
    expect(m.trims[0]).toBeCloseTo(10 ** (-6 / 20), 6);
    p.setNormalize(false);
    expect(m.trims).toEqual([1, 1]);
    p.setNormalize(true);
    await p.playIndex(0); // a again: already measured, applied at once
    await flush();
    expect(m.loads.at(-2)).toMatchObject({ deck: 0, measure: false });
    expect(m.trims[0]).toBeCloseTo(10 ** (-6 / 20), 6);
  });

  it.each([
    { format: 'MIDI', bpm: 150, matched: true },
    { format: 'MIDI', bpm: 151, matched: false },
    { format: 'Protracker', bpm: 144, matched: true },
    { format: 'Protracker', bpm: 145, matched: false },
    { format: 'SPC', bpm: 100.8, matched: true },
    { format: 'SPC', bpm: 141, matched: false },
    { format: 'SPC', bpm: 126, matched: false, tempo: false },
  ])('applies the incoming tempo limit for $format at $bpm BPM (matched: $matched)', async ({ format, bpm, matched, tempo = true }) => {
    const m = new FakeMixer();
    m.bpmByLoad = [120, bpm];
    const grid = format !== 'SPC';
    const analysis = grid ? undefined : {
      ...analysisOf([1]),
      beat: { bpm, periodMs: 60_000 / bpm, firstMs: 0, downbeatMs: 0, confidence: 0.8 },
    };
    m.metaByLoad = [META, { ...META, format, capabilities: { ...GRID_CAPABILITIES, grid, tempo }, analysis }];
    const p = new Player(m);
    p.setPlaylist(tracks);
    p.setAutoDj(true);
    await p.playIndex(0);
    await flush();
    m.emit({ type: 'pattern', deck: 0, pos: 17, contextTime: 30 });
    expect(p.mix?.match.matched).toBe(matched);
    expect(m.last('tempo')?.deck).toBe(1);
    expect(m.last('tempo')?.factor).toBeCloseTo(matched ? bpm / 120 : 1);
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

  it('plays all soloed channels together and restores previous mutes after the last solo', async () => {
    const m = new FakeMixer();
    const p = new Player(m);
    p.setPlaylist(tracks);
    await p.playIndex(0);
    p.toggleMute(1);
    expect(m.last('muteMask')!.muted).toEqual([false, true, false, false]);
    p.toggleSolo(2);
    expect(m.last('muteMask')!.muted).toEqual([true, true, false, true]);
    p.setSolo(1, true);
    expect(m.last('muteMask')!.muted).toEqual([true, false, false, true]);
    p.toggleSolo(2);
    expect(m.last('muteMask')!.muted).toEqual([true, false, true, true]);
    p.setSolo(1, false);
    expect(m.last('muteMask')!.muted).toEqual([false, true, false, false]);
  });

  it('leaves solo when applying mute and changes only the requested saved mutes', async () => {
    const m = new FakeMixer();
    const p = new Player(m);
    p.setPlaylist(tracks);
    await p.playIndex(0);
    p.toggleMute(1);
    p.toggleSolo(0);
    p.toggleSolo(3);
    p.setMute(2, true);
    p.setMute(3, true);
    p.setMute(2, false);
    expect(p.solo).toEqual([false, false, false, false]);
    expect(m.last('muteMask')!.muted).toEqual([false, true, false, true]);
  });

  it('unmutes every channel and clears the active solos together', async () => {
    const m = new FakeMixer();
    const p = new Player(m);
    p.setPlaylist(tracks);
    await p.playIndex(0);
    p.toggleMute(1);
    p.toggleSolo(0);
    p.toggleSolo(2);
    p.unmuteAll();
    expect(p.solo).toEqual([false, false, false, false]);
    expect(p.muted).toEqual([false, false, false, false]);
    expect(m.last('muteMask')!.muted).toEqual([false, false, false, false]);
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

  it('pins the active track only until playback switches to its replacement', async () => {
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
    await p.playIndex(1);
    expect(p.track?.id).toBe('c');
    expect(p.playlist.map((track) => track.id)).toEqual(['c']);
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

  it('changes BPM linearly on the audio clock and retargets from the current rate', async () => {
    const m = new FakeMixer();
    const p = new Player(m);
    p.setPlaylist(tracks);
    expect(p.canAdjustTempo).toBe(false);
    await p.playIndex(0);
    expect(p.canAdjustTempo).toBe(true);

    p.setTempoRate(2);
    expect(p.tempoRate).toBe(1.2);
    vi.advanceTimersByTime(90);
    const middle = 1 / m.state[0].tempoFactor;
    expect(middle).toBeCloseTo(1.1, 2);

    m.freezeClock();
    p.setTempoRate(0.5);
    expect(p.tempoRate).toBe(0.8);
    vi.advanceTimersByTime(600);
    expect(1 / m.state[0].tempoFactor).toBe(middle);
    m.resumeClock();
    vi.advanceTimersByTime(300);
    expect(1 / m.state[0].tempoFactor).toBe(0.8);
  });

  it('sets the displayed BPM, follows the native tempo, and resets immediately', async () => {
    const m = new FakeMixer();
    const p = new Player(m);
    p.setPlaylist(tracks);
    expect(p.tempoControl()).toMatchObject({ enabled: false, bpm: 0 });
    await p.playIndex(0);
    expect(p.tempoControl()).toMatchObject({ enabled: true, reason: '' });
    expect(p.tempoControl().original).toBeCloseTo(125);
    expect(p.tempoControl().bpm).toBeCloseTo(125);

    p.setBpm(128);
    expect(p.tempoControl().bpm).toBeCloseTo(128);
    vi.advanceTimersByTime(200);
    expect(m.state[0].tempoFactor).toBeCloseTo(125 / 128);

    p.togglePlay();
    vi.advanceTimersByTime(2000);
    expect(p.playing).toBe(false);
    p.togglePlay();
    expect(p.playing).toBe(true);
    expect(m.state[0].tempoFactor).toBeCloseTo(125 / 128);

    m.state[0].info = info({ bpm: 150 });
    expect(p.tempoControl().original).toBeCloseTo(150);
    expect(p.tempoControl().bpm).toBeCloseTo(153.6);

    p.setBpm(1000);
    expect(p.tempoControl().bpm).toBeCloseTo(180);
    p.resetTempo();
    expect(p.tempoControl().bpm).toBeCloseTo(150);
    expect(m.state[0].tempoFactor).toBe(1);
    vi.advanceTimersByTime(300);
    expect(m.state[0].tempoFactor).toBe(1);
  });

  it('requires a measured console BPM and disables adjustments during a console loop', async () => {
    const m = new FakeMixer();
    const consoleMeta = { ...META, format: 'VGM', capabilities: { ...GRID_CAPABILITIES, grid: false } };
    m.metaByLoad = [consoleMeta];
    const p = new Player(m);
    p.setPlaylist(tracks);
    await p.playIndex(0);
    expect(p.tempoControl()).toMatchObject({ enabled: false, reason: 'The original BPM is not available yet.' });
    p.setBpm(108);
    expect(m.last('tempo')).toBeUndefined();

    const beat = { bpm: 100, periodMs: 600, firstMs: 0, downbeatMs: 0, confidence: 0.8 };
    m.meta[0] = { ...consoleMeta, analysis: { ...analysisOf([]), beat } };
    expect(p.tempoControl()).toMatchObject({ enabled: true, original: 100 });
    p.toggleLoop();
    expect(p.tempoControl()).toMatchObject({ enabled: false, reason: 'Turn off the loop to adjust the tempo.' });
    p.setBpm(108);
    p.resetTempo();
    vi.advanceTimersByTime(200);
    expect(m.last('tempo')).toBeUndefined();

    p.toggleLoop();
    p.setBpm(108);
    vi.advanceTimersByTime(200);
    expect(m.state[0].tempoFactor).toBeCloseTo(100 / 108);
  });

  it('keeps the manual rate through a seek and releases it on the next song', async () => {
    const m = new FakeMixer();
    const p = new Player(m);
    p.setPlaylist(tracks);
    await p.playIndex(0);
    p.setTempoRate(1.15);
    await p.seek(3, 0);
    expect(p.canAdjustTempo).toBe(false);
    expect(m.last('play')).toMatchObject({ deck: 1, matchTempo: false });
    expect(m.state[1].tempoFactor).toBeCloseTo(1 / 1.15);

    m.emit({ type: 'started', deck: 1, contextTime: m.ctx.currentTime });
    vi.advanceTimersByTime(10_000);
    expect(p.active).toBe(1);
    expect(p.tempoRate).toBe(1.15);
    expect(m.state[1].tempoFactor).toBeCloseTo(1 / 1.15);
    await p.playIndex(1);
    expect(p.tempoRate).toBe(1);
    expect(m.state[1].tempoFactor).toBe(1);
  });

  it('does not send manual tempo commands to unsupported decoders', async () => {
    const m = new FakeMixer();
    m.metaByLoad = [{ ...META, capabilities: { ...GRID_CAPABILITIES, tempo: false } }];
    const p = new Player(m);
    p.setPlaylist(tracks);
    await p.playIndex(0);
    expect(p.canAdjustTempo).toBe(false);
    expect(p.tempoControl()).toMatchObject({ enabled: false, reason: 'This format does not support tempo adjustment.' });
    p.setTempoRate(1.1);
    vi.advanceTimersByTime(300);
    expect(m.last('tempo')).toBeUndefined();
  });

  it('uses the audible manual tempo for Auto DJ, then settles the next track to its original rate', async () => {
    const m = new FakeMixer();
    const p = new Player(m);
    p.setPlaylist(tracks);
    p.setAutoDj(true);
    await p.playIndex(0);
    await flush();
    p.setTempoRate(1.2);
    vi.advanceTimersByTime(90);
    const audibleFactor = m.state[0].tempoFactor;

    p.startMix();
    expect(p.mix?.match.factor).toBeCloseTo(audibleFactor);
    expect(p.canAdjustTempo).toBe(false);
    m.emit({ type: 'started', deck: 1, contextTime: m.ctx.currentTime });
    vi.advanceTimersByTime(300);
    expect(m.state[0].tempoFactor).toBe(audibleFactor);
    vi.advanceTimersByTime(30_000);
    expect(p.track?.id).toBe('b');
    expect(p.tempoRate).toBe(1);
    expect(m.state[1].tempoFactor).toBe(1);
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
    await flush();
    p.startMix();
    m.emit({ type: 'started', deck: 0, contextTime: m.ctx.currentTime });
    vi.advanceTimersByTime(16_000);
    expect(p.track?.id).toBe('c');
    expect(p.playlist.map((track) => track.id)).toEqual(['c']);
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
    expect(m.last('unload')).toBeUndefined();

    m.resumeClock();
    vi.advanceTimersByTime(10_000);
    expect(p.track?.id).toBe('b');
    expect(m.last('unload')).toEqual({ type: 'unload', deck: 0 });
    m.freezeClock();
    const duringSettle = m.last('tempo');
    vi.advanceTimersByTime(30_000);
    expect(m.last('tempo')).toBe(duringSettle);
    m.resumeClock();
    vi.advanceTimersByTime(8_500);
    expect(m.last('tempo')).toMatchObject({ deck: 1, factor: 1 });
  });
});

describe('Manual fader', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  async function setup({ autoDj = false, bpm = [125, 130, 125], analysis = undefined as TrackAnalysis | undefined } = {}) {
    const mixer = new FakeMixer();
    mixer.bpmByLoad = [...bpm];
    mixer.analysisByLoad = [analysis];
    const player = new Player(mixer);
    player.settings = { ...player.settings, transition: 'fade' };
    player.setPlaylist(tracks);
    if (autoDj) player.setAutoDj(true);
    await player.playIndex(0);
    await flush();
    await flush();
    return { mixer, player };
  }

  /** Takes the fader, moves it and lets the incoming deck start. */
  async function drag(mixer: FakeMixer, player: Player, position: number) {
    player.grabFader();
    await flush();
    await flush();
    player.moveFader(position);
    mixer.emit({ type: 'started', deck: 1, contextTime: mixer.ctx.currentTime });
    vi.advanceTimersByTime(100);
  }

  it('leaves playback alone until it is moved', async () => {
    const { mixer, player } = await setup();
    expect(player.fader()).toEqual({ enabled: true, active: false, waiting: false, position: 0 });
    player.grabFader();
    await flush();
    await flush();
    player.releaseFader();
    vi.advanceTimersByTime(5000);
    expect(player.mix).toBeNull();
    expect(player.fader().active).toBe(false);
    expect(mixer.moves).toHaveLength(0);
    expect(player.track?.id).toBe('a');
  });

  it('starts the next track on the beat at the live BPM and never moves back', async () => {
    const { mixer, player } = await setup();
    await drag(mixer, player, 0.4);
    expect(mixer.last('play')).toMatchObject({ deck: 1, syncTo: 0, quantize: 'beat' });
    expect(mixer.state[1].tempoFactor).toBeCloseTo(130 / 125);
    player.moveFader(0.2);
    expect(mixer.moves).toHaveLength(1);
    expect(mixer.moves[0]).toMatchObject({ kind: 'fade', position: 0, target: 0.4 });
    player.moveFader(0.6);
    expect(mixer.moves.at(-1)).toMatchObject({ position: 0.4, target: 0.6 });
  });

  it('starts at once at its own BPM with sync off, without changing Auto DJ mixes', async () => {
    const { mixer, player } = await setup();
    player.setFaderSync(false);
    await drag(mixer, player, 0.4);
    expect(mixer.last('play')).toMatchObject({ deck: 1, quantize: 'now' });
    expect(mixer.state[1].tempoFactor).toBe(1);

    const auto = await setup({ autoDj: true });
    auto.player.setFaderSync(false);
    auto.player.startMix('beat');
    expect(auto.mixer.state[1].tempoFactor).toBeCloseTo(130 / 125);
  });

  it('rests where it is released while Auto DJ is off, and completes once it is turned on', async () => {
    const { mixer, player } = await setup();
    await drag(mixer, player, 0.4);
    player.releaseFader();
    vi.advanceTimersByTime(60_000);
    expect(player.mix).not.toBeNull();
    expect(player.fader().position).toBeCloseTo(0.4);
    player.setAutoDj(true);
    expect(mixer.moves.at(-1)?.target).toBe(1);
    vi.advanceTimersByTime(60_000);
    await flush();
    expect(player.track?.id).toBe('b');
    expect(player.mix).toBeNull();
  });

  it('completes after the release with Auto DJ on, and can be taken again on the way', async () => {
    const { mixer, player } = await setup({ autoDj: true });
    await drag(mixer, player, 0.5);
    player.releaseFader();
    const { seconds, target } = mixer.moves.at(-1)!;
    expect(target).toBe(1);
    vi.advanceTimersByTime(seconds * 500);
    player.grabFader();
    vi.advanceTimersByTime(60_000);
    expect(player.fader().position).toBeGreaterThan(0.7);
    expect(player.fader().position).toBeLessThan(0.8);
    expect(player.track?.id).toBe('a');
  });

  it('hands over to the next track at the end and settles to its own BPM', async () => {
    const { mixer, player } = await setup();
    await drag(mixer, player, 0.5);
    player.moveFader(1);
    vi.advanceTimersByTime(300);
    expect(player.track?.id).toBe('b');
    expect(player.active).toBe(1);
    expect(player.fader()).toMatchObject({ active: false, position: 0 });
    player.moveFader(1);
    player.releaseFader();
    expect(player.mix).toBeNull();
    vi.advanceTimersByTime(10_000);
    expect(mixer.state[1].tempoFactor).toBe(1);
  });

  it('keeps the position while the next track is still loading', async () => {
    const { mixer, player } = await setup();
    const pending = deferredTrack();
    player.setPlaylist([tracks[0], { ...tracks[1], id: 'slow', getData: () => pending.promise }]);
    player.grabFader();
    player.moveFader(0.3);
    expect(player.fader()).toMatchObject({ active: true, waiting: true, position: 0.3 });
    expect(player.mix).toBeNull();
    pending.resolve(new ArrayBuffer(8));
    await flush();
    await flush();
    await flush();
    expect(player.mix?.trackId).toBe('slow');
    mixer.emit({ type: 'started', deck: 1, contextTime: mixer.ctx.currentTime });
    expect(mixer.moves[0]).toMatchObject({ position: 0, target: 0.3 });
  });

  it('takes over a running Auto DJ transition from its current point', async () => {
    const { mixer, player } = await setup({ autoDj: true });
    player.startMix('beat');
    mixer.emit({ type: 'started', deck: 1, contextTime: mixer.ctx.currentTime });
    const { seconds } = mixer.fades[0];
    vi.advanceTimersByTime(seconds * 250);
    player.grabFader();
    vi.advanceTimersByTime(60_000);
    expect(player.fader().position).toBeCloseTo(0.25, 1);
    expect(player.track?.id).toBe('a');
    player.releaseFader();
    vi.advanceTimersByTime(60_000);
    expect(player.track?.id).toBe('b');
  });

  it('repeats the last musical pattern of the outgoing track while the fader rests', async () => {
    const { mixer, player } = await setup({ analysis: analysisOf([4, 4, 4, 4, 4, 0]) });
    await drag(mixer, player, 0.4);
    player.releaseFader();
    mixer.emit({ type: 'pattern', deck: 0, pos: 4, contextTime: mixer.ctx.currentTime });
    expect(mixer.last('loopPattern')).toMatchObject({ deck: 0, enabled: true, order: 4 });
  });

  it('loops the ending of a console track and still completes with a full-length fade', async () => {
    const mixer = new FakeMixer();
    mixer.metaByLoad = [{ ...META, format: 'SPC', capabilities: { ...GRID_CAPABILITIES, grid: false } }];
    const player = new Player(mixer);
    player.setTransition('fade');
    player.setPlaylist(tracks);
    await player.playIndex(0);
    await drag(mixer, player, 0.5);
    player.releaseFader();
    const state = { ...mixer.state[0], info: info({ timeMs: 118_000 }) };
    mixer.emit({ type: 'state', deck: 0, state });
    mixer.emit({ type: 'state', deck: 0, state: { ...state, loopPattern: true } });
    expect(mixer.sent.filter(({ type }) => type === 'loopPattern')).toEqual([
      expect.objectContaining({ deck: 0, enabled: true, seconds: 4 }),
    ]);
    player.setAutoDj(true);
    expect(mixer.moves.at(-1)).toMatchObject({ target: 1, seconds: 2 });
  });

  it('completes by itself when the outgoing track ends without a loop', async () => {
    const { mixer, player } = await setup();
    await drag(mixer, player, 0.4);
    player.releaseFader();
    mixer.emit({ type: 'ended', deck: 0, contextTime: mixer.ctx.currentTime });
    vi.advanceTimersByTime(1000);
    expect(player.track?.id).toBe('b');
  });

  it('moves the channels with the fader in a channel swap and respects user mutes', async () => {
    const { mixer, player } = await setup();
    player.setTransition('swap');
    await drag(mixer, player, 0.5);
    const masks = () => ([0, 1] as const).map((deck) =>
      mixer.sent.filter((c) => c.type === 'muteMask' && c.deck === deck).at(-1) as Extract<MixerCommand, { type: 'muteMask' }>);
    expect(masks().map(({ muted }) => muted.filter(Boolean).length)).toEqual([2, 2]);
    const open = masks()[0].muted.indexOf(false);
    player.toggleMute(open);
    expect(masks()[0].muted.filter(Boolean)).toHaveLength(3);
  });

  it('cuts on the next beat when released early with Auto DJ on', async () => {
    const { mixer, player } = await setup({ autoDj: true });
    player.setTransition('cut');
    await drag(mixer, player, 0.2);
    player.releaseFader();
    const row = (n: number) => mixer.emit({ type: 'row', deck: 0, pos: 0, row: n, numRows: 64, length: 20, bpm: 125, speed: 6,
      tempoFactor: 1, channels: 4, newRow: true, notes: [], contextTime: mixer.ctx.currentTime });
    row(3);
    vi.advanceTimersByTime(300);
    expect(player.track?.id).toBe('a');
    row(4);
    vi.advanceTimersByTime(300);
    expect(player.track?.id).toBe('b');
  });

  it('stops moving while paused and continues after resuming', async () => {
    const { mixer, player } = await setup({ autoDj: true });
    await drag(mixer, player, 0.3);
    player.releaseFader();
    player.togglePlay();
    vi.advanceTimersByTime(60_000);
    expect(player.track?.id).toBe('a');
    expect(player.fader().enabled).toBe(false);
    player.togglePlay();
    expect(mixer.moves.at(-1)?.target).toBe(1);
  });

  it('is cancelled by choosing a track', async () => {
    const { mixer, player } = await setup();
    await drag(mixer, player, 0.4);
    await player.playIndex(2);
    expect(player.mix).toBeNull();
    expect(player.track?.id).toBe('c');
    expect(mixer.gains).toEqual([1, 0]);
  });
});
