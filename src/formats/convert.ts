import { detectFormat } from './registry';
import { musToMidi } from './mus';

/** Formats played by another format's engine, with their converter (Doom MUS plays as MIDI). */
const CONVERTERS: Record<string, (bytes: Uint8Array) => Uint8Array> = { MUS: musToMidi };

/** The bytes to hand to the engine: converted for the formats above, unchanged otherwise. */
export function convertForPlayback(bytes: Uint8Array, ext?: string): Uint8Array {
  const spec = detectFormat(bytes, ext);
  const convert = spec && CONVERTERS[spec.id];
  return convert ? convert(bytes) : bytes;
}
