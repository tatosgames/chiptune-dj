/**
 * Web Worker that renders one deck's heavy decoder ahead of the audio thread (src/audio/stream-producer.ts). The
 * mixer starts it with the deck's ring and one end of a channel whose other end the deck holds in the worklet.
 */
import { StreamProducer, type PortLike } from './stream-producer';

const scope = globalThis as unknown as { onmessage: ((ev: MessageEvent<{ ring: SharedArrayBuffer; port: MessagePort }>) => void) | null };

scope.onmessage = (ev) => {
  scope.onmessage = null;
  new StreamProducer(ev.data.ring, ev.data.port as unknown as PortLike);
};
