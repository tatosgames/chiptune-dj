/**
 * Every music format the app knows, in one place. Each entry says which engine plays it, how its bytes are
 * recognised, whether the online catalog may serve it and which companion files it can name. The app (library,
 * mixer), the Worker (download validation) and the catalog scripts all read this list, so adding a format means adding
 * an entry here plus its engine.
 *
 * Plain TypeScript with no imports: Node runs it directly (Worker tests, catalog scripts) by stripping the types.
 */

export type FormatFamily = 'tracker' | 'midi' | 'console';

/** Engine that plays a format: libxmp, the MIDI synth, or a console decoder (public/console/<engine>.wasm). */
export type FormatEngine = 'xmp' | 'midi' | ConsoleEngineId;
export type ConsoleEngineId = 'gme' | 'arcade' | 'usf' | 'gsf' | 'sid' | 'mdx' | 'v2m';

export interface FormatSpec {
  /** Canonical name, also what the UI shows for console formats. */
  readonly id: string;
  readonly family: FormatFamily;
  readonly engine: FormatEngine;
  /** File extensions, upper case. */
  readonly extensions: readonly string[];
  /** The bytes prove the format, whatever the file is called. */
  readonly signature?: (bytes: Uint8Array) => boolean;
  /** Plausibility check for a file known by its extension only (no signature, or a looser one). */
  readonly check?: (bytes: Uint8Array) => boolean;
  /** The online catalog may serve it (the Worker issues tickets and validates the download). */
  readonly online?: boolean;
  /**
   * Left out of the online catalog for now: no rows in Browse, search or Magic Mix, no downloads, and the catalog
   * pack drops its files. Files on the device still play. Delete the flag to bring the format back.
   */
  readonly hiddenOnline?: boolean;
  /** Not a song: a file another song loads (PSF library, PDX sample bank). */
  readonly companionFile?: boolean;
  /** Songs that can name companion files in their own folder. */
  readonly companions?: 'psf' | 'pdx';
  /**
   * Console formats whose decoder jumps by walking the sequence, at no cost. The others emulate their way to the
   * target, so their loads and jumps run in a Web Worker (src/audio/engine-open.ts).
   */
  readonly seek?: 'instant';
  /**
   * The decoder needs several milliseconds for some blocks: a Web Worker renders it a fraction of a second ahead and the
   * audio thread only copies the result (src/audio/stream-ring.ts), where the page allows shared memory. A function
   * decides per file (bytes after any decompression), for formats where only some chips are heavy.
   */
  readonly renderAhead?: boolean | ((bytes: Uint8Array) => boolean);
}

/** Konami VRC7 expansion sound (YM2413-like FM) in an NSF (flag byte 0x7b) or NSFE (INFO chunk). */
function vrc7Nsf(bytes: Uint8Array): boolean {
  if (ascii(bytes, 0, 'NESM\x1a')) return bytes.length > 0x7b && (bytes[0x7b] & 0x02) !== 0;
  if (!ascii(bytes, 0, 'NSFE')) return false;
  for (let at = 4; at + 8 <= bytes.length;) {
    const size = (bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16) | (bytes[at + 3] << 24)) >>> 0;
    if (ascii(bytes, at + 4, 'INFO')) return size > 7 && at + 15 < bytes.length && (bytes[at + 15] & 0x02) !== 0;
    if (ascii(bytes, at + 4, 'NEND')) break;
    at += 8 + size;
  }
  return false;
}

/** Whether a console file plays from a ring rendered ahead in a Web Worker (see FormatSpec.renderAhead). */
export function rendersAhead(spec: FormatSpec | undefined, bytes: Uint8Array): boolean {
  const flag = spec?.renderAhead;
  return typeof flag === 'function' ? flag(bytes) : !!flag;
}

const ascii = (bytes: Uint8Array, offset: number, tag: string) =>
  bytes.length >= offset + tag.length && [...tag].every((ch, i) => bytes[offset + i] === ch.charCodeAt(0));
const text = (bytes: Uint8Array, start: number, end: number) => String.fromCharCode(...bytes.subarray(start, end));

/** Offset of the MIDI header ("MThd") in the first 512 bytes, or -1. Handles RMID and MacBinary-wrapped files. */
export function midiHeaderOffset(data: Uint8Array): number {
  const end = Math.min(data.length - 4, 512);
  for (let i = 0; i <= end; i++) {
    if (data[i] === 0x4d && data[i + 1] === 0x54 && data[i + 2] === 0x68 && data[i + 3] === 0x64) return i;
  }
  return -1;
}

export function isMidi(data: Uint8Array): boolean {
  if (data.length < 12) return false;
  return (ascii(data, 0, 'RIFF') && ascii(data, 8, 'RMID')) || midiHeaderOffset(data) >= 0;
}

/** Sharp X68000 MXDRV song: a title ending in CR LF EOF (0x0d 0x0a 0x1a) near the start. */
export function isMdx(data: Uint8Array): boolean {
  for (let i = 0; i + 2 < Math.min(data.length, 1024); i++) {
    if (data[i] === 0x0d && data[i + 1] === 0x0a && data[i + 2] === 0x1a) return true;
  }
  return false;
}

function isPdx(bytes: Uint8Array): boolean {
  // 96 big-endian (offset, length) entries; samples follow the table and stay inside the file.
  if (bytes.length < 96 * 8) return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let any = false;
  for (let i = 0; i < 96; i++) {
    const offset = view.getUint32(i * 8);
    const length = view.getUint32(i * 8 + 4);
    if (!length) continue;
    if (offset < 96 * 8 || offset + length > bytes.length + 16) return false;
    any = true;
  }
  return any;
}

const MOD_TAG = /^(M\.K\.|M!K!|M&K!|N\.T\.|[0-9]CHN|[0-9]{2}CH|FLT[48]|EXO[48]|CD81|OKTA|OCTA|TDZ[1-3])$/;
const gzip = (b: Uint8Array) => b.length >= 20 && b[0] === 0x1f && b[1] === 0x8b && b[2] === 0x08;
const notHtml = (b: Uint8Array) => b.length > 0 && b[0] !== 0x3c;

/** Formats libxmp plays besides the four with their own entry below. */
const OTHER_TRACKERS = [
  'MTM', 'STM', '669', 'FAR', 'MED', 'MMD0', 'MMD1', 'MMD2', 'MMD3', 'OKT', 'OKTA', 'ULT', 'PTM', 'MDL', 'DBM',
  'AMF', 'GDM', 'IMF', 'PSM', 'RTM', 'UMX', 'FNK', 'DSM', 'LIQ', 'MGT', 'STX', 'SYM',
];

export const FORMATS: readonly FormatSpec[] = [
  // Trackers: libxmp recognises the module itself; the checks only guard online downloads.
  { id: 'MOD', family: 'tracker', engine: 'xmp', extensions: ['MOD'], online: true,
    check: (b) => MOD_TAG.test(text(b, 1080, 1084)) },
  { id: 'XM', family: 'tracker', engine: 'xmp', extensions: ['XM'], online: true, check: (b) => ascii(b, 0, 'Extended Module: ') },
  { id: 'S3M', family: 'tracker', engine: 'xmp', extensions: ['S3M'], online: true, check: (b) => ascii(b, 44, 'SCRM') },
  { id: 'IT', family: 'tracker', engine: 'xmp', extensions: ['IT'], online: true, check: (b) => ascii(b, 0, 'IMPM') },
  // No common signature: libxmp checks them when they load. Online (The Mod Archive), only error pages are refused.
  ...OTHER_TRACKERS.map((ext): FormatSpec => ({
    id: ext, family: 'tracker', engine: 'xmp', extensions: [ext], online: true, check: (b) => b.length >= 64 && notHtml(b),
  })),

  { id: 'MIDI', family: 'midi', engine: 'midi', extensions: ['MID', 'MIDI', 'RMI', 'SMF', 'KAR'], online: true,
    signature: isMidi, check: (b) => b.length >= 14 && (ascii(b, 0, 'MThd') || (ascii(b, 0, 'RIFF') && ascii(b, 8, 'RMID'))) },
  // Doom and other DMX games: converted to MIDI before playback (src/formats/convert.ts).
  { id: 'MUS', family: 'midi', engine: 'midi', extensions: ['MUS'], online: true,
    signature: (b) => b.length >= 16 && ascii(b, 0, 'MUS\x1a') },

  // Game Music Emu.
  { id: 'NSF', family: 'console', engine: 'gme', extensions: ['NSF'], online: true, renderAhead: vrc7Nsf,
    signature: (b) => b.length > 128 && ascii(b, 0, 'NESM\x1a') },
  { id: 'NSFE', family: 'console', engine: 'gme', extensions: ['NSFE'], online: true, renderAhead: vrc7Nsf, signature: (b) => ascii(b, 0, 'NSFE') },
  { id: 'SPC', family: 'console', engine: 'gme', extensions: ['SPC'], online: true,
    signature: (b) => ascii(b, 0, 'SNES-SPC700 Sound File Data') },
  { id: 'GBS', family: 'console', engine: 'gme', extensions: ['GBS'], online: true,
    signature: (b) => b.length > 112 && ascii(b, 0, 'GBS\x01') },
  { id: 'VGM', family: 'console', engine: 'gme', extensions: ['VGM'], online: true, signature: (b) => ascii(b, 0, 'Vgm ') },
  // gzip-wrapped VGM; some packs keep the .vgm name.
  { id: 'VGZ', family: 'console', engine: 'gme', extensions: ['VGZ', 'VGM'], online: true, check: gzip },
  { id: 'AY', family: 'console', engine: 'gme', extensions: ['AY'], online: true, signature: (b) => ascii(b, 0, 'ZXAYEMUL') },
  { id: 'HES', family: 'console', engine: 'gme', extensions: ['HES'], online: true, signature: (b) => ascii(b, 0, 'HESM') },
  { id: 'KSS', family: 'console', engine: 'gme', extensions: ['KSS'], online: true,
    signature: (b) => ascii(b, 0, 'KSCC') || ascii(b, 0, 'KSSX') },
  { id: 'SAP', family: 'console', engine: 'gme', extensions: ['SAP'], online: true,
    signature: (b) => ascii(b, 0, 'SAP\r') || ascii(b, 0, 'SAP\n') },
  // GYM logs can omit the GYMX header.
  { id: 'GYM', family: 'console', engine: 'gme', extensions: ['GYM'], signature: (b) => ascii(b, 0, 'GYMX'), check: notHtml },

  // Nintendo 64 and Game Boy Advance rips (PSF). A mini file names its library with `_lib` tags.
  // N64 is hidden online: its decoder is the heaviest (6 to 10% of the audio thread, bursts of 16 to 23 ms).
  { id: 'MINIUSF', family: 'console', engine: 'usf', extensions: ['MINIUSF'], online: true, hiddenOnline: true, companions: 'psf', renderAhead: true,
    signature: (b) => ascii(b, 0, 'PSF\x21') },
  { id: 'USF', family: 'console', engine: 'usf', extensions: ['USF'], online: true, hiddenOnline: true, companions: 'psf', renderAhead: true,
    signature: (b) => ascii(b, 0, 'PSF\x21') },
  { id: 'USFLIB', family: 'console', engine: 'usf', extensions: ['USFLIB'], companionFile: true, signature: (b) => ascii(b, 0, 'PSF\x21') },
  { id: 'MINIGSF', family: 'console', engine: 'gsf', extensions: ['MINIGSF'], online: true, companions: 'psf', renderAhead: true,
    signature: (b) => ascii(b, 0, 'PSF\x22') },
  { id: 'GSF', family: 'console', engine: 'gsf', extensions: ['GSF'], online: true, companions: 'psf', renderAhead: true,
    signature: (b) => ascii(b, 0, 'PSF\x22') },
  { id: 'GSFLIB', family: 'console', engine: 'gsf', extensions: ['GSFLIB'], companionFile: true, signature: (b) => ascii(b, 0, 'PSF\x22') },

  // Commodore 64. RSID needs the C64 ROMs, so it is recognised but refused by the decoder.
  { id: 'SID', family: 'console', engine: 'sid', extensions: ['SID'], online: true,
    signature: (b) => b.length >= 0x7c && (ascii(b, 0, 'PSID') || ascii(b, 0, 'RSID')),
    check: (b) => b.length >= 0x7c && ascii(b, 0, 'PSID') },

  // Sharp X68000: the song names an optional PDX sample bank.
  { id: 'MDX', family: 'console', engine: 'mdx', extensions: ['MDX'], online: true, companions: 'pdx', seek: 'instant', check: isMdx },
  { id: 'PDX', family: 'console', engine: 'mdx', extensions: ['PDX'], companionFile: true, check: isPdx },

  // Farbrausch V2 modules have no signature; the decoder checks the version when it loads them.
  { id: 'V2M', family: 'console', engine: 'v2m', extensions: ['V2M'], online: true, seek: 'instant',
    check: (b) => {
      if (b.length < 64 || !notHtml(b)) return false;
      const timediv = new DataView(b.buffer, b.byteOffset, b.byteLength).getUint32(0, true);
      return timediv > 0 && timediv < 1 << 24;
    } },
];

const extensionOf = (ext: string) => ext.replace(/^\./, '').toUpperCase();

/** Formats a file extension can stand for, most specific first. */
export function formatsForExtension(ext: string): FormatSpec[] {
  const wanted = extensionOf(ext);
  return FORMATS.filter((spec) => spec.extensions.includes(wanted));
}

/**
 * The format of a file from its bytes and extension: a format of that extension whose signature or check passes,
 * else any format whose signature the bytes carry. Trackers and MIDI fall back to their extension (their engines
 * recognise the data themselves). Companion files (libraries, sample banks) are never songs.
 */
export function detectFormat(bytes: Uint8Array, ext = ''): FormatSpec | undefined {
  const byExtension = formatsForExtension(ext).filter((spec) => !spec.companionFile);
  for (const spec of byExtension) {
    if (spec.signature?.(bytes) || (spec.check?.(bytes) ?? false)) return spec;
  }
  const signed = FORMATS.find((spec) => !spec.companionFile && spec.signature?.(bytes));
  if (signed) return signed;
  return byExtension.find((spec) => spec.family !== 'console');
}

/** Whether a file with this extension can be offered as a song (the bytes are checked when it loads). */
export function playableExtension(ext: string): boolean {
  return formatsForExtension(ext).some((spec) => !spec.companionFile);
}

/** Companion files (PSF libraries, PDX banks) kept beside songs instead of listed as songs. */
export function isCompanionExtension(ext: string): boolean {
  return formatsForExtension(ext).some((spec) => spec.companionFile);
}

/** Songs that can name companion files (PSF libraries, a PDX bank) to fetch from their folder. */
export function namesCompanions(ext: string): boolean {
  return formatsForExtension(ext).some((spec) => !!spec.companions);
}

export function formatById(id: string): FormatSpec | undefined {
  return FORMATS.find((spec) => spec.id === id.toUpperCase());
}

/** MIDI data past this stalls the audio for seconds and takes hundreds of megabytes (about 300 bytes per event). */
const MAX_MIDI_BYTES = 1536 * 1024;
/** An RMI file may carry its own SoundFont, parsed when it loads. */
const MAX_RMI_BYTES = 16 * 1024 * 1024;
const MAX_TRACKER_BYTES = 48 * 1024 * 1024;
/** Console decoders hold their ROM several times over. */
const MAX_CONSOLE_BYTES = 64 * 1024 * 1024;

/** Whether a file is larger than a phone can load without running out of memory or stalling the audio. */
export function tooLargeToPlay(bytes: Uint8Array, spec: FormatSpec | undefined): boolean {
  if (!spec) return bytes.length > MAX_CONSOLE_BYTES;
  if (spec.family === 'tracker') return bytes.length > MAX_TRACKER_BYTES;
  if (spec.family === 'console') return bytes.length > MAX_CONSOLE_BYTES;
  // RMI: a RIFF file whose first chunk is the MIDI data, optionally followed by a sound bank.
  const riff = ascii(bytes, 0, 'RIFF') && ascii(bytes, 8, 'RMID') && ascii(bytes, 12, 'data') && bytes.length >= 20;
  const midi = riff ? new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(16, true) : bytes.length;
  return midi > MAX_MIDI_BYTES || bytes.length > MAX_RMI_BYTES;
}

/** Extensions the online catalog may serve as songs. */
export const ONLINE_AUDIO_EXTENSIONS: ReadonlySet<string> =
  new Set(FORMATS.filter((spec) => spec.online && !spec.hiddenOnline && !spec.companionFile).flatMap((spec) => spec.extensions));

/** Song extensions left out of the online catalog altogether (`hiddenOnline`), upper case. */
export const HIDDEN_ONLINE_EXTENSIONS: ReadonlySet<string> = new Set(FORMATS
  .filter((spec) => spec.hiddenOnline && !spec.companionFile)
  .flatMap((spec) => spec.extensions)
  .filter((ext) => !ONLINE_AUDIO_EXTENSIONS.has(ext)));

/** Whether an online catalog file is in a format left out of the catalog (`hiddenOnline`). */
export function hiddenOnline(ext: string | undefined): boolean {
  return !!ext && HIDDEN_ONLINE_EXTENSIONS.has(ext.toUpperCase());
}

/** Extensions of files the Worker may fetch beside a song (named by the song, from the same folder). */
export const ONLINE_COMPANION_EXTENSIONS: ReadonlySet<string> =
  new Set(FORMATS.filter((spec) => spec.companionFile).flatMap((spec) => spec.extensions));

/**
 * Whether downloaded bytes are what a file of this extension should hold (the Worker refuses error pages and wrong
 * files). Stricter than detectFormat: an extension-only format must pass its check.
 */
export function validDownload(bytes: Uint8Array, ext: string): boolean {
  return formatsForExtension(ext).some((spec) => (spec.check ?? spec.signature)?.(bytes) ?? false);
}
