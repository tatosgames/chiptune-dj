import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GRID_CAPABILITIES } from '../src/audio/deck-engine';
import type { Opened } from '../src/audio/engine-open';
import { createContext, DEFAULT_SAMPLE_RATE, Mixer, requestedSampleRate } from '../src/audio/mixer';
import type { MixerCommand, MixerEvent } from '../src/audio/protocol';
import type { ModuleMeta } from '../src/audio/xmp-engine';
import { AppError, toErrorInfo } from '../src/errors';

vi.mock('../src/error-center', () => ({ reportError: vi.fn() }));

type LoadCommand = Extract<MixerCommand, { type: 'load' }>;

async function setupMixer(streaming = false, hint?: AudioContextLatencyCategory) {
  const contextOptions = vi.fn();
  const closeContext = vi.fn(async () => {});
  const param = () => ({ value: 0, cancelScheduledValues() {}, setValueAtTime() {} });
  const audioNode = () => ({
    connect: <T>(target: T) => target,
    gain: param(), frequency: param(), Q: param(),
    threshold: param(), knee: param(), ratio: param(), attack: param(), release: param(),
  });
  vi.stubGlobal('AudioContext', class {
    constructor(options: AudioContextOptions) { contextOptions(options); }
    sampleRate = 48000;
    audioWorklet = { addModule: async () => {} };
    destination = audioNode();
    createGain = audioNode;
    createDynamicsCompressor = audioNode;
    createAnalyser = audioNode;
    createBiquadFilter = audioNode;
    createDelay = audioNode;
    close = closeContext;
  });
  const loads: LoadCommand[] = [];
  const commands: MixerCommand[] = [];
  const port = {
    close: vi.fn(),
    onmessage: undefined as ((event: { data: MixerEvent }) => void) | undefined,
    postMessage: (cmd: MixerCommand) => {
      commands.push(cmd);
      if (cmd.type === 'load') loads.push(cmd);
    },
  };
  let processorError: ((event: Event) => void) | undefined;
  const emit = (data: MixerEvent) => port.onmessage?.({ data });
  vi.stubGlobal('AudioWorkletNode', class {
    port = port;
    connect() {}
    disconnect() {}
    set onprocessorerror(handler: (event: Event) => void) { processorError = handler; }
    constructor() { queueMicrotask(() => emit({ type: 'ready' })); }
  });
  const workers: TestWorker[] = [];
  class TestWorker {
    readonly requests: { id: number; companionSizes: number[] }[] = [];
    readonly cancelledOpens: number[] = [];
    onmessage?: (event: { data: { id: number; meta?: ModuleMeta; opened?: Opened; openMs?: number } }) => void;
    onerror?: (event: { message: string; preventDefault(): void }) => void;
    constructor() { workers.push(this); }
    postMessage(request: {
      type?: string; id?: number; companions?: Record<string, ArrayBuffer>; request?: { companions?: Record<string, ArrayBuffer> };
    }, transfer: Transferable[] = []) {
      if (request.type === 'cancel-open' && request.id !== undefined) {
        this.cancelledOpens.push(request.id);
        return;
      }
      if (request.id !== undefined) {
        const companions = request.request?.companions ?? request.companions ?? {};
        this.requests.push({ id: request.id, companionSizes: Object.values(companions).map((bytes) => bytes.byteLength) });
      }
      structuredClone(null, { transfer: transfer.filter((item) => item instanceof ArrayBuffer) });
      for (const item of transfer) if (item instanceof MessagePort) item.close();
    }
    terminate = vi.fn();
    crash() { this.onerror?.({ message: 'Worker died', preventDefault() {} }); }
    open(id: number, meta: ModuleMeta) { this.onmessage?.({ data: { id, meta } }); }
    openImage(id: number, meta: ModuleMeta, openMs?: number) {
      this.onmessage?.({ data: { id, opened: { meta, image: { memory: new ArrayBuffer(8), state: {} } }, openMs } });
    }
  }
  vi.stubGlobal('Worker', streaming ? TestWorker : undefined);
  vi.stubGlobal('crossOriginIsolated', streaming);
  vi.stubGlobal('fetch', async () => new Response(Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0), {
    headers: { 'Content-Type': 'application/wasm' },
  }));
  const mixer = new Mixer(hint);
  await mixer.init();
  const load = (deck: 0 | 1, companions?: Record<string, ArrayBuffer>) => mixer.load(deck, new Uint8Array(readFileSync(new URL(
    streaming ? '../public/song/miniusf/N64 - Super Mario 64 - 02 Title Theme - BPM ND.miniusf'
      : '../public/song/spc/SNS - Madden NFL 96 - BPM ND.spc', import.meta.url,
  ))).buffer, 'fixture', { companions });
  const metadata = (): ModuleMeta => ({
    title: 'Decoder title', format: streaming ? 'MINIUSF' : 'SPC', channels: 8, length: 1, instruments: [],
    orderRows: [16], durationMs: 2000, capabilities: GRID_CAPABILITIES,
  });
  const loaded = ({ id, deck }: LoadCommand) => {
    const meta = metadata();
    emit({ type: 'loaded', deck, id, meta });
    return meta;
  };
  return { mixer, loads, commands, workers, TestWorker, port, emit, load, loaded, metadata, contextOptions, closeContext,
    crash: () => processorError?.(new Event('processorerror')) };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Mixer load lifecycle', () => {
  it('lets a benchmark use an interactive context and releases the active deck worker', async () => {
    const { mixer, loads, workers, port, load, loaded, metadata, contextOptions, closeContext } = await setupMixer(true, 'interactive');
    const pending = load(0);
    await vi.waitFor(() => expect(workers[0]?.requests).toHaveLength(1));
    workers[0].open(workers[0].requests[0].id, metadata());
    await vi.waitFor(() => expect(loads).toHaveLength(1));
    loaded(loads[0]);
    await pending;
    await mixer.close();
    await mixer.close();
    expect(contextOptions).toHaveBeenCalledWith({ latencyHint: 'interactive', sampleRate: 32000 });
    expect(workers[0].terminate).toHaveBeenCalledOnce();
    expect(port.close).toHaveBeenCalledOnce();
    expect(closeContext).toHaveBeenCalledOnce();
    await expect(load(0)).rejects.toThrow('The audio mixer is closed');
  });

  it('reports the bundled arcade VGZ stages after the worklet adopts the image', async () => {
    const { mixer, loads, workers, loaded, metadata } = await setupMixer(true);
    const file = new URL('../public/song/vgz/ARC - Daytona USA - 03 The King of Speed - BPM ND.vgz', import.meta.url);
    const bytes = Uint8Array.from(readFileSync(file)).buffer;
    const observe = vi.fn();
    const stop = mixer.observeArcadeLoad(observe);
    const pending = mixer.load(0, bytes, 'The King of Speed', { ext: 'VGZ' });
    await vi.waitFor(() => expect(workers[0]?.requests).toHaveLength(1));
    workers[0].openImage(workers[0].requests[0].id, metadata(), 4);
    await vi.waitFor(() => expect(loads).toHaveLength(1));
    expect(observe).not.toHaveBeenCalled();
    loaded(loads[0]);
    await pending;
    expect(observe).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      inputBytes: bytes.byteLength, expandedBytes: expect.any(Number), gzipMs: expect.any(Number),
      wasmReadyMs: expect.any(Number), wasmAlreadyRequested: false,
      workerQueueMs: expect.any(Number), workerRoundTripMs: expect.any(Number),
      workerStarted: true, workerOpenMs: 4, workerStartupAndTransportMs: expect.any(Number),
      imageBytes: 8, workletReadyMs: expect.any(Number), usedOpenWorker: true,
    }));
    stop();
  });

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

  it('only falls back on the deck whose worker crashes during opening', async () => {
    const { mixer, loads, workers, load, loaded, metadata } = await setupMixer(true);
    const companion = new ArrayBuffer(16);
    const first = load(0, { 'fixture.usflib': companion });
    await vi.waitFor(() => expect(workers[0]?.requests).toHaveLength(1));
    const second = load(1);
    await vi.waitFor(() => expect(workers[1]?.requests).toHaveLength(1));

    workers[0].crash();
    workers[1].open(workers[1].requests[0].id, metadata());
    await vi.waitFor(() => expect(loads.find((cmd) => cmd.deck === 1)?.stream).toBeDefined());

    // The failed deck goes through the normal open worker, then hands off to the worklet.
    await vi.waitFor(() => expect(workers[2]?.requests).toHaveLength(1));
    expect(workers[2].requests[0].companionSizes).toEqual([16]);
    expect(companion.byteLength).toBe(16);
    workers[2].openImage(workers[2].requests[0].id, metadata());
    await vi.waitFor(() => expect(loads).toHaveLength(2));
    expect(loads.find((cmd) => cmd.deck === 0)?.stream).toBeUndefined();
    for (const command of loads) loaded(command);
    await Promise.all([first, second]);
    expect(mixer.playbackPath(0)).toBe('worklet');
    expect(mixer.playbackPath(1)).toBe('render-ahead');
  });

  it.each(['worker', 'worklet'])('cleans up failed stream setup in the %s before retrying', async (failure) => {
    const { mixer, loads, workers, TestWorker, port, load, loaded, metadata } = await setupMixer(true);
    const channels: MessageChannel[] = [];
    const NativeMessageChannel = MessageChannel;
    vi.stubGlobal('MessageChannel', class extends NativeMessageChannel {
      constructor() {
        super();
        vi.spyOn(this.port1, 'close');
        vi.spyOn(this.port2, 'close');
        channels.push(this);
      }
    });
    const workerSend = TestWorker.prototype.postMessage;
    const workletSend = port.postMessage;
    if (failure === 'worker') {
      vi.spyOn(TestWorker.prototype, 'postMessage').mockImplementation(function (this: InstanceType<typeof TestWorker>, request, transfer) {
        if ('port' in request) throw new Error('Stream worker rejected the port');
        workerSend.call(this, request, transfer);
      });
    } else {
      port.postMessage = (command) => {
        if (command.type === 'stream') throw new Error('Audio worklet rejected the port');
        workletSend(command);
      };
    }

    for (const attempt of [0, 1]) {
      const pending = load(0);
      await vi.waitFor(() => expect(workers[1]?.requests).toHaveLength(attempt + 1));
      const abandonedWorker = workers[attempt === 0 ? 0 : 2];
      expect(abandonedWorker.terminate).toHaveBeenCalledOnce();
      expect(channels[attempt].port1.close).toHaveBeenCalledOnce();
      expect(channels[attempt].port2.close).toHaveBeenCalled();

      const opener = workers[1];
      opener.openImage(opener.requests[attempt].id, metadata());
      await vi.waitFor(() => expect(loads).toHaveLength(attempt + 1));
      const meta = loaded(loads[attempt]);
      expect(await pending).toBe(meta);
      expect(mixer.playbackPath(0)).toBe('worklet');
    }
    expect(workers).toHaveLength(3);
    await mixer.close();
  });

  it('rejects only the failed deck awaiting prefill and ignores late replies after recovery', async () => {
    const { mixer, loads, commands, workers, load, loaded, metadata } = await setupMixer(true);
    const first = load(0);
    const rejected = expect(first).rejects.toMatchObject({ code: 'AUDIO_PROCESSOR_CRASHED' });
    await vi.waitFor(() => expect(workers[0]?.requests).toHaveLength(1));
    workers[0].open(workers[0].requests[0].id, metadata());
    await vi.waitFor(() => expect(loads).toHaveLength(1));

    const second = load(1);
    await vi.waitFor(() => expect(workers[1]?.requests).toHaveLength(1));
    workers[1].open(workers[1].requests[0].id, metadata());
    await vi.waitFor(() => expect(loads).toHaveLength(2));
    workers[0].crash();
    await rejected;
    expect(commands.filter((cmd) => cmd.type === 'unload')).toEqual([{ type: 'unload', deck: 0 }]);
    loaded(loads[1]);
    await second;

    const recovery = load(0);
    await vi.waitFor(() => expect(workers[2]?.requests).toHaveLength(1));
    // Deliberately send IDs that the retired worker no longer owns.
    workers[0].open(workers[2].requests[0].id, metadata());
    workers[0].crash();
    loaded(loads[0]);
    expect(mixer.meta[0]).toBeNull();
    expect(loads).toHaveLength(2);
    workers[2].open(workers[2].requests[0].id, metadata());
    await vi.waitFor(() => expect(loads).toHaveLength(3));
    const recovered = loaded(loads[2]);
    expect(await recovery).toBe(recovered);
    expect(mixer.playbackPath(1)).toBe('render-ahead');
  });

  it('lets a replacement finish through the fallback when the previous track shared its failed worker', async () => {
    const { mixer, loads, commands, workers, load, loaded, metadata } = await setupMixer(true);
    const first = load(0);
    await vi.waitFor(() => expect(workers[0]?.requests).toHaveLength(1));
    workers[0].open(workers[0].requests[0].id, metadata());
    await vi.waitFor(() => expect(loads).toHaveLength(1));
    loaded(loads[0]);
    await first;

    const replacement = load(0);
    await vi.waitFor(() => expect(workers[0]?.requests).toHaveLength(2));
    workers[0].crash();
    expect(commands.filter((cmd) => cmd.type === 'unload')).toEqual([{ type: 'unload', deck: 0 }]);
    await vi.waitFor(() => expect(workers[1]?.requests).toHaveLength(1));
    workers[1].openImage(workers[1].requests[0].id, metadata());
    await vi.waitFor(() => expect(loads).toHaveLength(2));
    const meta = loaded(loads[1]);
    expect(await replacement).toBe(meta);
    expect(mixer.playbackPath(0)).toBe('worklet');
  });

  it('cancels the superseded open in its worker and still completes the new one', async () => {
    const { loads, workers, load, loaded, metadata } = await setupMixer(true);
    const first = load(0);
    const rejected = expect(first).rejects.toThrow('This load was replaced by a newer request');
    await vi.waitFor(() => expect(workers[0]?.requests).toHaveLength(1));
    const old = workers[0].requests[0].id;

    const replacement = load(0);
    await rejected;
    await vi.waitFor(() => expect(workers[0].requests).toHaveLength(2));
    expect(workers[0].cancelledOpens).toEqual([old]);
    workers[0].open(old, metadata());
    workers[0].open(workers[0].requests[1].id, metadata());
    await vi.waitFor(() => expect(loads).toHaveLength(1));
    const meta = loaded(loads[0]);
    expect(await replacement).toBe(meta);
  });
});

describe('requestedSampleRate', () => {
  it('defaults to 32 kHz', () => {
    expect(DEFAULT_SAMPLE_RATE).toBe(32000);
    expect(requestedSampleRate('')).toBe(32000);
    expect(requestedSampleRate('?debug')).toBe(32000);
  });

  it('reads Hz, kHz and the device rate', () => {
    expect(requestedSampleRate('?rate=48000')).toBe(48000);
    expect(requestedSampleRate('?rate=22.05k')).toBe(22050);
    expect(requestedSampleRate('?rate=44.1K')).toBe(44100);
    expect(requestedSampleRate('?rate=device')).toBeUndefined();
  });

  it('ignores invalid or out-of-range values', () => {
    expect(requestedSampleRate('?rate=fast')).toBe(32000);
    expect(requestedSampleRate('?rate=4000')).toBe(32000);
    expect(requestedSampleRate('?rate=192000')).toBe(32000);
  });
});

describe('createContext', () => {
  afterEach(() => vi.unstubAllGlobals());

  function stubRates(accepted: (rate: number | undefined) => boolean) {
    const tried: (number | undefined)[] = [];
    vi.stubGlobal('AudioContext', class {
      sampleRate: number;
      constructor(options: AudioContextOptions) {
        tried.push(options.sampleRate);
        if (!accepted(options.sampleRate)) throw new DOMException('rate', 'NotSupportedError');
        this.sampleRate = options.sampleRate ?? 48000;
      }
    });
    return tried;
  }

  it('uses the requested rate without reporting', async () => {
    const { reportError } = await import('../src/error-center');
    vi.mocked(reportError).mockClear();
    const tried = stubRates(() => true);
    expect(createContext('playback', 22050).sampleRate).toBe(22050);
    expect(tried).toEqual([22050]);
    expect(reportError).not.toHaveBeenCalled();
  });

  it('tries the usual rates in order, then reports the one it used', async () => {
    const { reportError } = await import('../src/error-center');
    vi.mocked(reportError).mockClear();
    const tried = stubRates(rate => rate === 44100);
    expect(createContext('playback', 22050).sampleRate).toBe(44100);
    expect(tried).toEqual([22050, 32000, 44100]);
    expect(reportError).toHaveBeenCalledOnce();
    const error = vi.mocked(reportError).mock.calls[0][0] as AppError;
    expect(error.message).toBe('Output rate 22050 Hz not supported, using 44100 Hz');
    expect(error.details).toMatchObject({ requested: 22050, rejected: [22050, 32000], used: 44100 });
  });

  it('falls back to the device rate when every explicit rate is rejected', () => {
    const tried = stubRates(rate => rate === undefined);
    expect(createContext('playback', 32000).sampleRate).toBe(48000);
    expect(tried).toEqual([32000, 44100, 48000, undefined]);
  });
});
