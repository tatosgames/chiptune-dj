export type ConsoleDecoder = 'gme' | 'usf' | 'gsf' | 'arcade' | 'sid' | 'mdx' | 'v2m';

const GME_FORMATS = new Set(['AY', 'GBS', 'GYM', 'HES', 'KSS', 'NSF', 'NSFE', 'SAP', 'SPC', 'VGM', 'VGZ']);
const SEGA_CLOCKS = [0x0c, 0x10, 0x2c];
const ARCADE_CLOCKS = [0x30, 0x88, 0x98];
const OTHER_CLOCKS = [
  0x38, 0x40, 0x44, 0x48, 0x4c, 0x50, 0x54, 0x58, 0x5c, 0x60, 0x64, 0x68, 0x6c, 0x70, 0x74,
  0x80, 0x84, 0x8c, 0x90, 0x9c, 0xa0, 0xa4, 0xa8, 0xac, 0xb0, 0xb4, 0xb8,
  0xc0, 0xc4, 0xc8, 0xcc, 0xd0, 0xd8, 0xdc, 0xe0,
];

export function consoleDecoder(ext: string, data?: Uint8Array): ConsoleDecoder | undefined {
  const format = ext.toUpperCase();
  if ((format === 'VGM' || format === 'VGZ') && data) return vgmDecoder(data);
  if (GME_FORMATS.has(format)) return 'gme';
  if (format === 'USF' || format === 'MINIUSF') return 'usf';
  if (format === 'GSF' || format === 'MINIGSF') return 'gsf';
  if (format === 'SID') return 'sid';
  if (format === 'MDX') return 'mdx';
  if (format === 'V2M') return 'v2m';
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

export function consoleFormat(data: Uint8Array, ext = ''): string | undefined {
  const header = String.fromCharCode(...data.subarray(0, 4));
  if (header === 'NESM' && data[4] === 0x1a) return 'NSF';
  if (header === 'NSFE' || header === 'HESM' || header === 'KSCC' || header === 'KSSX' || header === 'GYMX') {
    return { NSFE: 'NSFE', HESM: 'HES', KSCC: 'KSS', KSSX: 'KSS', GYMX: 'GYM' }[header];
  }
  if (header === 'SNES' && String.fromCharCode(...data.subarray(4, 8)) === '-SPC') return 'SPC';
  if (header === 'ZXAY') return 'AY';
  if (header.startsWith('GBS') && data[3] === 1) return 'GBS';
  if (header === 'SAP\r' || header === 'SAP\n') return 'SAP';
  if (header === 'Vgm ') return 'VGM';
  if (header === 'PSID' || header === 'RSID') return 'SID';
  const format = ext.toUpperCase();
  if (header.startsWith('PSF') && data[3] === 0x21) return format === 'USF' ? 'USF' : 'MINIUSF';
  if (header.startsWith('PSF') && data[3] === 0x22) return format === 'GSF' ? 'GSF' : 'MINIGSF';
  // VGZ is gzip-wrapped VGM. GYM logs can omit the GYMX header.
  if (data[0] === 0x1f && data[1] === 0x8b && (format === 'VGZ' || format === 'VGM')) return 'VGZ';
  if (format === 'MDX' && isMdx(data)) return 'MDX';
  // Farbrausch V2 modules have no signature; the decoder checks the version when it loads them.
  if (format === 'V2M' && data.length >= 64) return 'V2M';
  return format === 'GYM' ? format : undefined;
}

/** Sharp X68000 MXDRV song: a title ending in CR LF EOF (0x0d 0x0a 0x1a) near the start. */
export function isMdx(data: Uint8Array): boolean {
  for (let i = 0; i + 2 < Math.min(data.length, 1024); i++) {
    if (data[i] === 0x0d && data[i + 1] === 0x0a && data[i + 2] === 0x1a) return true;
  }
  return false;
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
