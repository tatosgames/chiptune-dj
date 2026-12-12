/**
 * Web Worker that renders one deck's heavy decoder ahead of the audio thread (src/audio/stream-producer.ts). The
 * mixer starts it with the deck's ring and one end of a channel whose other end the deck holds in the worklet, then
 * has it open the deck's tracks.
 */
import { toErrorInfo } from '../errors';
import { StreamProducer, type PortLike, type StreamCancelOpen, type StreamOpen, type StreamOpened } from './stream-producer';

type Init = { ring: SharedArrayBuffer; port: MessagePort; sampleRate: number };

const scope = globalThis as unknown as {
  onmessage: ((ev: MessageEvent<Init | StreamOpen | StreamCancelOpen>) => void) | null;
  postMessage(message: StreamOpened): void;
};

let producer: StreamProducer | null = null;

scope.onmessage = (ev) => {
  const message = ev.data;
  if (!('type' in message)) {
    producer?.stop();
    producer = new StreamProducer(message.ring, message.port as unknown as PortLike, message.sampleRate);
    return;
  }
  if (message.type === 'cancel-open') {
    producer?.cancelOpen(message.id);
    return;
  }
  try {
    if (!producer) throw new Error('The render-ahead worker is not initialized');
    scope.postMessage({ id: message.id, meta: producer.open(message.id, message.request) });
  } catch (err) {
    scope.postMessage({ id: message.id, error: toErrorInfo(err, 'stream.open') });
  }
};
