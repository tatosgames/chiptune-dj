import { detectFormat, formatsForExtension, isMdx, type ConsoleEngineId } from '../formats/registry';

export { isMdx };
export type ConsoleDecoder = ConsoleEngineId;

const SEGA_CLOCKS = [0x0c, 0x10, 0x2c];
const ARCADE_CLOCKS = [0x30, 0x88, 0x98];
const OTHER_CLOCKS = [
  0x38, 0x40, 0x44, 0x48, 0x4c, 0x50, 0x54, 0x58, 0x5c, 0x60, 0x64, 0x68, 0x6c, 0x70, 0x74,
  0x80, 0x84, 0x8c, 0x90, 0x9c, 0xa0, 0xa4, 0xa8, 0xac, 0xb0, 0xb4, 0xb8,
  0xc0, 0xc4, 0xc8, 0xcc, 0xd0, 0xd8, 0xdc, 0xe0,
];

/**
 * The console decoder for a format (src/formats/registry.ts). A VGM log picks Game Music Emu or the arcade decoder
 * from the chips it uses (pass its uncompressed bytes); undefined when no decoder covers those chips.
 */
export function consoleDecoder(ext: string, data?: Uint8Array): ConsoleDecoder | undefined {
  const format = ext.toUpperCase();
  if ((format === 'VGM' || format === 'VGZ') && data) return vgmDecoder(data);
  const spec = formatsForExtension(format).find((f) => f.family === 'console' && !f.companionFile);
  return spec?.engine as ConsoleDecoder | undefined;
}

function vgmDecoder(data: Uint8Array): ConsoleDecoder | undefined {
  if (data.length < 0x40 || String.fromCharCode(...data.subarray(0, 4)) !== 'Vgm ') return;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const start = view.getUint32(8, true) >= 0x150 ? 0x34 + (view.getUint32(0x34, true) || 0x0c) : 0x40;
  if (start < 0x40 || start >= data.length) return;
  const clock = (offset: number) => offset + 4 <= start &&
    (view.getUint32(offset, true) & 0x3fffffff) !== 0;
  const arcade = ARCADE_CLOCKS.some(clock);
  if (OTHER_CLOCKS.some(clock) || (arcade && SEGA_CLOCKS.some(clock))) return;
  return arcade ? 'arcade' : 'gme';
}

/** The console format of a file (its bytes, then its extension), or undefined for trackers, MIDI and unknown files. */
export function consoleFormat(data: Uint8Array, ext = ''): string | undefined {
  const spec = detectFormat(data, ext);
  return spec?.family === 'console' ? spec.id : undefined;
}

/** The PDX sample bank an MDX song names (".pdx" added when missing), or undefined. */
export function mdxPdxName(data: Uint8Array): string | undefined {
  for (let i = 0; i + 2 < Math.min(data.length, 1024); i++) {
    if (data[i] !== 0x0d || data[i + 1] !== 0x0a || data[i + 2] !== 0x1a) continue;
    let end = i + 3;
    while (end < data.length && end < i + 3 + 128 && data[end] !== 0) end++;
    if (end === i + 3 || data[end] !== 0) return undefined;
    const name = String.fromCharCode(...data.subarray(i + 3, end)).trim();
    if (!name || /[\\/:\x00-\x1f]/.test(name)) return undefined;
    return /\.pdx$/i.test(name) ? name : `${name}.pdx`;
  }
  return undefined;
}
