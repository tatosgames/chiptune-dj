import { GRID_CAPABILITIES } from '../src/audio/deck-engine';
import { describe, expect, it, vi } from 'vitest';
import { LibraryPreview } from '../src/audio/library-preview';
import type { MixerEvent } from '../src/audio/protocol';
import type { ModuleMeta } from '../src/audio/xmp-engine';
import type { Track } from '../src/dj/player';
import { AppError, toErrorInfo } from '../src/errors';

const meta: ModuleMeta = { title: 'Preview', format: 'MOD', channels: 4, length: 1, instruments: [], orderRows: [], durationMs: 2000, capabilities: GRID_CAPABILITIES };

function track(id: string, getData: Track['getData'] = async () => new ArrayBuffer(8)): Track {
  return { id, name: id, ext: 'MOD', source: 'set', getData };
}

function previewMixer() {
  let state: AudioContextState = 'suspended';
  let listener: ((event: MixerEvent) => void) | undefined;
  const mixer = {
    ctx: {
      get state() { return state; },
      suspend: vi.fn(async () => { state = 'suspended'; }),
      close: vi.fn(async () => { state = 'closed'; }),
    },
    close: vi.fn(async () => { state = 'closed'; listener = undefined; }),
    unlock: vi.fn(async () => { state = 'running'; }),
    init: vi.fn(async () => {}),
    on: (fn: (event: MixerEvent) => void) => { listener = fn; return () => { listener = undefined; }; },
    send: vi.fn(),
    load: vi.fn(async () => meta),
    emit: (event: MixerEvent) => listener?.(event),
  };
  return mixer;
}

function setup() {
  const mixer = previewMixer();
  const mixers = [mixer];
  const createMixer = vi.fn(() => {
    const next = previewMixer();
    mixers.push(next);
    return next;
  }).mockReturnValueOnce(mixer);
  const main = { suspendForPreview: vi.fn(async () => {}), resumeFromPreview: vi.fn(async () => {}) };
  const onError = vi.fn();
  const onMeasured = vi.fn();
  return {
    preview: new LibraryPreview(main, vi.fn(), onError, createMixer, onMeasured),
    mixer, mixers, main, onError, onMeasured,
    emit: (event: MixerEvent) => mixers.at(-1)?.emit(event),
  };
}

describe('isolated library preview', () => {
  it('closes the preview context and ignores in-flight audio after disposal', async () => {
    const { preview, mixer, main } = setup();
    let finish!: (data: ArrayBuffer) => void;
    const pending = preview.play(track('loading', () => new Promise((resolve) => { finish = resolve; })));
    await preview.dispose();
    finish(new ArrayBuffer(8));
    await pending;
    await preview.dispose();
    await preview.play(track('later'));
    expect(mixer.load).not.toHaveBeenCalled();
    expect(mixer.close).toHaveBeenCalledOnce();
    expect(main.resumeFromPreview).toHaveBeenCalledOnce();
    expect(preview.busy).toBe(false);
  });

  it('reports a decoded duration only for the current single-song preview', async () => {
    const { preview, mixer } = setup();
    const onDuration = vi.fn();
    let finish!: (data: ModuleMeta) => void;
    mixer.load.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const pending = preview.play({ ...track('slow'), onDuration });
    await vi.waitFor(() => expect(mixer.load).toHaveBeenCalledOnce());

    await preview.play({ ...track('fast'), onDuration });
    finish({ ...meta, durationMs: 5_000 });
    await pending;
    mixer.load.mockResolvedValueOnce({ ...meta, subsongs: 4 });
    await preview.play({ ...track('soundtrack'), onDuration });

    expect(onDuration.mock.calls).toEqual([[meta.durationMs]]);
    expect(mixer.load).toHaveBeenCalledTimes(3);
  });

  it('reports the tempo of a previewed tracker from its first state, and measures a console track', async () => {
    const { preview, mixer, main, onMeasured, emit } = setup();
    await preview.play(track('mod'));
    const info = { pos: 0, pattern: 0, row: 0, numRows: 64, speed: 6, bpm: 125, timeMs: 0, totalMs: 2000, loopCount: 0, channels: 4,
      length: 1, restart: 0, frame: 0, channel: [] };
    emit({ type: 'state', deck: 0, state: { playing: true, loaded: true, info, tempoFactor: 1, loopPattern: false, loopOrder: -1 } });
    expect(onMeasured).toHaveBeenCalledWith('mod', { bpm: 125, key: undefined });

    const beat = { bpm: 138.8, periodMs: 432, firstMs: 0, downbeatMs: 0, confidence: 0.5 };
    const analyzeAudio = vi.fn(async () => ({ beat, key: { key: 3, confidence: 1 } }) as never);
    Object.assign(main, { analyzeAudio });
    mixer.load.mockResolvedValueOnce({ ...meta, format: 'SPC', capabilities: { ...GRID_CAPABILITIES, grid: false } });
    await preview.play(track('spc'));
    await vi.waitFor(() => expect(onMeasured).toHaveBeenCalledWith('spc', { bpm: 138.8, key: 3 }));
    expect(analyzeAudio).toHaveBeenCalledOnce();
  });


  it('unlocks on tap and resumes the main context after the preview has stopped', async () => {
    const { preview, mixer, main } = setup();
    const playing = preview.play(track('a'));
    expect(mixer.unlock).toHaveBeenCalledOnce();
    expect(main.suspendForPreview).toHaveBeenCalledOnce();
    await playing;
    expect(preview.id).toBe('a');
    expect(preview.loading).toBe(false);
    expect(mixer.send).toHaveBeenLastCalledWith({ type: 'play', deck: 0 });
    await preview.stop();
    expect(preview.busy).toBe(false);
    expect(mixer.send).toHaveBeenLastCalledWith({ type: 'unload', deck: 0 });
    expect(mixer.ctx.suspend.mock.invocationCallOrder[0]).toBeLessThan(main.resumeFromPreview.mock.invocationCallOrder[0]);
  });

  it('never loads a stale preview after the user picks a different track', async () => {
    const { preview, mixer, main } = setup();
    let download!: (data: ArrayBuffer) => void;
    const first = preview.play(track('slow', () => new Promise((resolve) => { download = resolve; })));
    await preview.play(track('fast'));
    download(new ArrayBuffer(8));
    await first;
    expect(preview.id).toBe('fast');
    expect(mixer.init).toHaveBeenCalledOnce();
    expect(mixer.load).toHaveBeenCalledOnce();
    expect(mixer.load).toHaveBeenCalledWith(0, expect.any(ArrayBuffer), 'fast', { ext: 'MOD' });
    expect(main.resumeFromPreview).not.toHaveBeenCalled();
  });

  it('passes playback priority to standalone audio and companion reads', async () => {
    const { preview, mixer } = setup();
    const data = new ArrayBuffer(8);
    const companions = { 'bank.pdx': new ArrayBuffer(4) };
    const getData = vi.fn(async () => data);
    const getCompanions = vi.fn(async () => companions);
    await preview.play({ ...track('a', getData), getCompanions });
    expect(getData).toHaveBeenCalledWith('high');
    expect(getCompanions).toHaveBeenCalledWith('high');
    expect(mixer.load).toHaveBeenCalledWith(0, data, 'a', { ext: 'MOD', companions });
  });

  it('cancels the scheduled preview read when another track supersedes it', async () => {
    const { preview, mixer, onError } = setup();
    let finish!: (value: [ArrayBuffer, undefined]) => void;
    const getAudio = vi.fn<NonNullable<Track['getAudio']>>(() => new Promise((resolve) => { finish = resolve; }));
    const pending = preview.play({ ...track('slow'), getAudio });
    await preview.play(track('fast'));
    finish([new ArrayBuffer(8), undefined]);
    await pending;
    expect(getAudio.mock.calls[0]).toEqual(['high', expect.objectContaining({ aborted: true })]);
    expect(mixer.load).toHaveBeenCalledOnce();
    expect(onError).not.toHaveBeenCalled();
  });

  it('restores the main context when an audition download fails', async () => {
    const { preview, main, onError } = setup();
    const error = new Error('not available');
    await preview.play(track('broken', async () => { throw error; }));
    expect(onError).toHaveBeenCalledWith(error);
    expect(main.resumeFromPreview).toHaveBeenCalledOnce();
    expect(preview.busy).toBe(false);
  });

  it('releases the main mix at the end of an audition', async () => {
    const { preview, main, emit } = setup();
    await preview.play(track('a'));
    emit({ type: 'ended', deck: 0, contextTime: 2 });
    await preview.stop();
    expect(main.resumeFromPreview).toHaveBeenCalledOnce();
    expect(preview.id).toBeNull();
  });

  it('fully closes each failed preview mixer before reusing the main mix', async () => {
    const { preview, main, mixers, onError, emit } = setup();
    const error = toErrorInfo(new AppError('AUDIO_PROCESSOR_CRASHED', 'Playback stopped'), 'worklet.render');
    for (const id of ['a', 'b']) {
      await preview.play(track(id));
      emit({ type: 'error', deck: 0, error });
      await preview.stop();
    }
    expect(mixers).toHaveLength(2);
    for (const mixer of mixers) {
      expect(mixer.close).toHaveBeenCalledOnce();
      expect(mixer.ctx.state).toBe('closed');
    }
    expect(main.resumeFromPreview).toHaveBeenCalledTimes(2);
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ code: 'AUDIO_PROCESSOR_CRASHED' }));
    expect(preview.busy).toBe(false);
  });
});
