import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GRID_CAPABILITIES } from '../src/audio/deck-engine';
import { Mixer } from '../src/audio/mixer';
import type { MixerCommand, MixerEvent } from '../src/audio/protocol';
import type { ModuleMeta } from '../src/audio/xmp-engine';
import { AppError, toErrorInfo } from '../src/errors';

vi.mock('../src/error-center', () => ({ reportError: vi.fn() }));

type LoadCommand = Extract<MixerCommand, { type: 'load' }>;

async function setupMixer() {
  const param = () => ({ value: 0, cancelScheduledValues() {}, setValueAtTime() {} });
  const audioNode = () => ({
    connect: <T>(target: T) => target,
    gain: param(), frequency: param(), Q: param(),
    threshold: param(), knee: param(), ratio: param(), attack: param(), release: param(),
  });
  vi.stubGlobal('AudioContext', class {
    sampleRate = 48000;
    audioWorklet = { addModule: async () => {} };
    destination = audioNode();
    createGain = audioNode;
    createDynamicsCompressor = audioNode;
    createAnalyser = audioNode;
    createBiquadFilter = audioNode;
    createDelay = audioNode;
  });
  const loads: LoadCommand[] = [];
  const port = {
    onmessage: undefined as ((event: { data: MixerEvent }) => void) | undefined,
    postMessage: (cmd: MixerCommand) => { if (cmd.type === 'load') loads.push(cmd); },
  };
  let processorError: ((event: Event) => void) | undefined;
  const emit = (data: MixerEvent) => port.onmessage?.({ data });
  vi.stubGlobal('AudioWorkletNode', class {
    port = port;
    connect() {}
    set onprocessorerror(handler: (event: Event) => void) { processorError = handler; }
    constructor() { queueMicrotask(() => emit({ type: 'ready' })); }
  });
  vi.stubGlobal('Worker', undefined);
  vi.stubGlobal('fetch', async () => new Response(Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0), {
    headers: { 'Content-Type': 'application/wasm' },
  }));
  const mixer = new Mixer();
  await mixer.init();
  const load = (deck: 0 | 1) => mixer.load(deck, new Uint8Array(readFileSync(new URL(
    '../public/song/spc/SNS - Madden NFL 96 - BPM ND.spc', import.meta.url,
  ))).buffer, 'fixture.spc');
  const loaded = ({ id, deck }: LoadCommand) => {
    const meta: ModuleMeta = {
      title: 'Decoder title', format: 'SPC', channels: 8, length: 1, instruments: [],
      orderRows: [16], durationMs: 2000, capabilities: GRID_CAPABILITIES,
    };
    emit({ type: 'loaded', deck, id, meta });
    return meta;
  };
  return { mixer, loads, port, emit, load, loaded, crash: () => processorError?.(new Event('processorerror')) };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Mixer load lifecycle', () => {
  it('decorates successful loads before notifying listeners and discards stale loudness', async () => {
    const { mixer, loads, emit, load, loaded } = await setupMixer();
    const seen = vi.fn((event: MixerEvent) => event.type === 'loaded' ? event.meta.title : undefined);
    mixer.on(seen);
    const result = load(0);
    await vi.waitFor(() => expect(loads).toHaveLength(1));
    const command = loads[0];
    emit({ type: 'loudness', deck: 0, id: command.id - 1, db: -9 });
    expect(seen).not.toHaveBeenCalled();
    const meta = loaded(command);
    expect(seen).toHaveBeenCalledWith({ type: 'loaded', deck: 0, id: command.id, meta });
    expect(seen).toHaveReturnedWith('NFL Theme');
    expect(meta).toMatchObject({ title: 'NFL Theme', tags: { artist: 'Tommy Tallarico' } });
    expect(await result).toBe(mixer.meta[0]);
  });

  it('rejects a decoder error and discards tags for its load', async () => {
    const { mixer, loads, emit, load, loaded } = await setupMixer();
    const result = load(0);
    await vi.waitFor(() => expect(loads).toHaveLength(1));
    const error = toErrorInfo(new AppError('CORRUPT_FILE', 'Invalid SPC'), 'worklet.load');
    const rejected = expect(result).rejects.toMatchObject({ code: 'CORRUPT_FILE' });
    emit({ type: 'error', deck: 0, id: loads[0].id, error });
    await rejected;
    expect(mixer.meta[0]).toBeNull();
    expect(loaded(loads[0]).tags).toBeUndefined();
  });

  it('discards tags when dispatch throws after recording a load', async () => {
    const { loads, port, load, loaded } = await setupMixer();
    const record = port.postMessage;
    port.postMessage = (command) => {
      record(command);
      throw new Error('Dispatch failed');
    };
    await expect(load(0)).rejects.toThrow('Dispatch failed');
    expect(loaded(loads[0]).tags).toBeUndefined();
  });

  it('rejects every pending load and discards their tags after a processor crash', async () => {
    const { loads, load, loaded, crash } = await setupMixer();
    const first = expect(load(0)).rejects.toMatchObject({ code: 'AUDIO_PROCESSOR_CRASHED' });
    const second = expect(load(1)).rejects.toMatchObject({ code: 'AUDIO_PROCESSOR_CRASHED' });
    await vi.waitFor(() => expect(loads).toHaveLength(2));
    crash();
    await Promise.all([first, second]);
    for (const command of loads) expect(loaded(command).tags).toBeUndefined();
  });
});
