import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { ConsoleEngine } from '../src/audio/console-engine';
import type { StreamOpen, StreamOpened, StreamReport } from '../src/audio/stream-producer';
import { createRing } from '../src/audio/stream-ring';

it('reuses a decoder when consecutive worker messages clone its module', async () => {
  const mixer = new MessageChannel();
  const deck = new MessageChannel();
  const retarget = vi.spyOn(ConsoleEngine.prototype, 'retarget');
  vi.stubGlobal('onmessage', null);
  vi.stubGlobal('postMessage', (message: StreamOpened) => mixer.port2.postMessage(message));
  try {
    await import('../src/audio/stream-worker');
    const workerOnMessage = globalThis.onmessage!;
    const modules: WebAssembly.Module[] = [];
    mixer.port2.onmessage = (event: MessageEvent<StreamOpen>) => {
      if (event.data.type === 'open' && event.data.request.module) modules.push(event.data.request.module);
      workerOnMessage.call(globalThis as unknown as Window, event);
    };
    const rate = 48_000;
    mixer.port1.postMessage({ ring: createRing(rate), port: deck.port2, sampleRate: rate }, [deck.port2]);
    const module = new WebAssembly.Module(readFileSync(new URL('../public/console/gme.wasm', import.meta.url)));
    const data = readFileSync(new URL('../public/song/nsfe/NES - The Coffee Zone - BPM ND.nsfe', import.meta.url));
    const request = { decoder: 'gme', module, format: 'NSFE', data: Uint8Array.from(data).buffer, rate } as const;
    const open = async (id: number) => {
      const received = new Promise<StreamOpened>((resolve) => {
        mixer.port1.onmessage = (event: MessageEvent<StreamOpened>) => resolve(event.data);
      });
      mixer.port1.postMessage({ type: 'open', id, request });
      expect(await received).toMatchObject({ id, meta: { format: 'NSFE' } });
    };
    await open(1);
    await open(2);

    expect(modules).toHaveLength(2);
    expect(modules[0]).not.toBe(modules[1]);
    expect(retarget).toHaveBeenCalledExactlyOnceWith('NSFE', '', undefined, undefined);

    // The mixer channel reached the worker before a remaining command for the replaced load.
    const rejected = new Promise<StreamReport>((resolve) => {
      deck.port1.onmessage = (event: MessageEvent<StreamReport>) => resolve(event.data);
    });
    deck.port1.postMessage({ type: 'start', id: 1, epoch: 5 });
    expect(await rejected).toMatchObject({ type: 'error', epoch: 5 });
    await open(3);
    expect(retarget).toHaveBeenCalledTimes(2);

    // Cancel only the named preparation on the same channel used to open it.
    mixer.port1.postMessage({ type: 'cancel-open', id: 2 });
    await open(4);
    expect(retarget).toHaveBeenCalledTimes(3);
    mixer.port1.postMessage({ type: 'cancel-open', id: 4 });
    await open(5);
    expect(retarget).toHaveBeenCalledTimes(3);
  } finally {
    retarget.mockRestore();
    vi.unstubAllGlobals();
    mixer.port1.close();
    mixer.port2.close();
    deck.port1.close();
  }
});
