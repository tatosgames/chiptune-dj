// Original tracker fixtures: one looping waveform and one short pattern per case.
// The field layouts follow libxmp 4.7.4's format loaders.
const rows = 64;
const wave = Buffer.from(Array.from({ length: 64 }, (_, i) => Math.round(Math.sin(i * Math.PI / 32) * 112) & 255));

function okt() {
  const instrument = Buffer.alloc(36 * 32);
  instrument.write('Sine wave');
  instrument.writeUInt32BE(wave.length, 20);
  instrument.writeUInt16BE(wave.length / 2, 26);
  instrument.writeUInt16BE(48, 28);
  instrument.writeUInt16BE(1, 30); // Eight-bit sample.
  const pattern = Buffer.alloc(2 + rows * 4 * 4);
  pattern.writeUInt16BE(rows);
  for (let row = 0; row < rows; row += 8) pattern[2 + row * 16] = 12 + row / 8;
  const chunk = (id, payload) => {
    const header = Buffer.alloc(8);
    header.write(id);
    header.writeUInt32BE(payload.length, 4);
    return Buffer.concat([header, payload]);
  };
  return Buffer.concat([
    Buffer.from('OKTASONG'),
    chunk('CMOD', Buffer.alloc(8)), chunk('SAMP', instrument), chunk('SPEE', Buffer.from([0, 6])),
    chunk('SLEN', Buffer.from([0, 1])), chunk('PLEN', Buffer.from([0, 1])), chunk('PATT', Buffer.from([0])),
    chunk('PBOD', pattern), chunk('SBOD', wave),
  ]);
}

function umx() {
  const song = Buffer.alloc(336);
  song.write('Extended Module: ');
  song.write('Sine arpeggio', 17);
  song[37] = 0x1a;
  song.write('FastTracker v2.00', 38);
  song.writeUInt16LE(0x0104, 58);
  song.writeUInt32LE(276, 60);
  [1, 0, 1, 1, 1, 1, 6, 125].forEach((value, i) => song.writeUInt16LE(value, 64 + 2 * i));
  const pattern = Buffer.alloc(9 + 5 * rows);
  pattern.writeUInt32LE(9);
  pattern.writeUInt16LE(rows, 5);
  pattern.writeUInt16LE(5 * rows, 7);
  for (let row = 0; row < rows; row += 8) {
    pattern.set([[49, 53, 56, 61][row / 8 % 4], 1], 9 + 5 * row);
  }
  const instrument = Buffer.alloc(263);
  instrument.writeUInt32LE(263);
  instrument.write('Sine', 4);
  instrument.writeUInt16LE(1, 27);
  instrument.writeUInt32LE(40, 29);
  const sample = Buffer.alloc(40);
  sample.writeUInt32LE(wave.length);
  sample.writeUInt32LE(wave.length, 8);
  sample.set([48, 0, 1, 128], 12); // Volume, finetune, forward loop, panning.
  const xm = Buffer.concat([song, pattern, instrument, sample, deltaWave()]);

  const index = value => [0x40 | (value & 0x3f), value >> 6]; // Two-byte Unreal compact index.
  const header = Buffer.alloc(128);
  header.writeUInt32LE(0x9e2a83c1);
  header.writeUInt32LE(61, 4);
  header.writeUInt32LE(1, 12); // Name count.
  header.writeUInt32LE(36, 16); // Name table.
  header.writeUInt32LE(1, 20); // Export count.
  header.writeUInt32LE(48, 24); // Export table.
  header.writeUInt32LE(36, 32); // Empty import table.
  header.write('XM', 36);
  header.set([...index(xm.length + 4), ...index(header.length)], 59);
  return Buffer.concat([header, Buffer.from([0, 0, ...index(xm.length)]), xm]);
}

function mgt() {
  const song = 64, order = 128, instrument = 144, pattern = 240, tracks = 248, track = 256, sample = 384;
  const data = Buffer.alloc(sample + wave.length);
  data.set([0x4d, 0x47, 0x54, 0x10, 0xbd, 0x4d, 0x43, 0x53]);
  [1, 1, 1, 1, 2, 1].forEach((value, i) => data.writeUInt16BE(value, 8 + 2 * i));
  [song, order, instrument, pattern, tracks].forEach((value, i) => data.writeUInt32BE(value, 26 + 4 * i));
  data.write('Sine arpeggio', song);
  data.writeUInt32BE(order, song + 32);
  data.writeUInt16BE(1, song + 36);
  data.set([125, 6], song + 40);
  data.write('Sine wave', instrument);
  [sample, wave.length, 0, wave.length, 0, 0, 8363].forEach((value, i) =>
    data.writeUInt32BE(value, instrument + 32 + 4 * i));
  data.writeUInt16BE(48 << 4, instrument + 60);
  data[instrument + 64] = 1;
  data.writeUInt16BE(rows, pattern);
  data.writeUInt16BE(2, pattern + 2); // One-based track 1. Track 0 is empty.
  data.writeUInt32BE(track, tracks + 4);
  data.writeUInt16BE(rows, track);
  let at = track + 2;
  for (let row = 0; row < rows; row++) {
    if (row % 8 === 0) {
      data.set([0x0c, 48 + row / 8, 1], at);
      at += 3;
    } else data[at++] = 0;
  }
  wave.copy(data, sample);
  return data;
}

function stx() {
  const patternTable = 64, instrumentTable = 80, channelTable = 96, instrument = 144, pattern = 224;
  const packed = Buffer.from(Array.from({ length: rows }, (_, row) =>
    row % 8 === 0 ? [0x20, 0x40 + row / 8, 1, 0] : [0]).flat());
  const data = Buffer.alloc(pattern + packed.length + wave.length);
  data.write('Sine arpeggio');
  data.write('!Scream!', 20);
  data.write('SCRM', 60);
  [patternTable, instrumentTable, channelTable].forEach((value, i) => data.writeUInt16LE(value >> 4, 32 + i * 2));
  data.set([64, 0x60], 42);
  [1, 1, 1].forEach((value, i) => data.writeUInt16LE(value, 48 + i * 2));
  data.writeUInt16LE(pattern >> 4, patternTable);
  data.writeUInt16LE(instrument >> 4, instrumentTable);
  data[instrument] = 1;
  data.writeUInt32LE(wave.length, instrument + 16);
  data.writeUInt32LE(wave.length, instrument + 24);
  data[instrument + 28] = 48;
  data.writeUInt16LE(8363, instrument + 32);
  data.write('Sine wave', instrument + 48);
  data.write('SCRS', instrument + 76);
  packed.copy(data, pattern);
  wave.copy(data, pattern + packed.length);
  return data;
}

function sym() {
  const header = Buffer.from([2, 1, 19, 19, 20, 18, 1, 11, 0, 1, 1, 0, 1, 0, 0, 0, 0]);
  const title = Buffer.from('Sine arpeggio');
  const packed = Buffer.alloc(4 * rows);
  for (let row = 0; row < rows; row += 8) packed[row * 4] = 64 + 12 + row / 8;
  return Buffer.concat([
    header, Buffer.from([0, wave.length / 2, 0, 0]), Buffer.alloc(62, 0x80),
    Buffer.from([title.length]), title, Buffer.alloc(8), Buffer.alloc(3), Buffer.from([0]), packed,
    Buffer.from([0, 0, 0, wave.length / 2, 0, 0, 48, 0, 2]), wave,
  ]);
}

function psm() {
  const orders = 100, panning = 104, instrument = 120, pattern = 184;
  const events = Buffer.from(Array.from({ length: rows }, (_, row) =>
    row % 8 === 0 ? [0x80, 12 + row / 8, 1, 0] : [0]).flat());
  const sample = pattern + 4 + events.length;
  const data = Buffer.alloc(sample + wave.length);
  data.set([0x50, 0x53, 0x4d, 0xfe]);
  data.write('Sine arpeggio', 4);
  data.set([0, 0x10, 0, 6, 125, 64], 64);
  [1, 1, 1, 1, 1].forEach((value, i) => data.writeUInt16LE(value, 72 + 2 * i));
  [orders, panning, pattern, instrument].forEach((value, i) => data.writeUInt32LE(value, 82 + 4 * i));
  data[panning] = 8;
  data.write('Sine wave', instrument + 13);
  data.writeUInt32LE(sample, instrument + 37);
  data.writeUInt16LE(1, instrument + 45);
  data[instrument + 47] = 0x80;
  data.writeUInt32LE(wave.length, instrument + 48);
  data.writeUInt32LE(wave.length, instrument + 56);
  data.set([0x70, 48], instrument + 60);
  data.writeUInt16LE(8363, instrument + 62);
  data.writeUInt16LE(events.length + 4, pattern);
  data.set([rows, 1], pattern + 2);
  events.copy(data, pattern + 4);
  deltaWave().copy(data, sample);
  return data;
}

function deltaWave() {
  return Buffer.from(wave.map((value, i) => (value - (wave[i - 1] ?? 0)) & 255));
}

export function trackerFixtures() {
  return {
    'arpeggio.okt': okt(),
    'arpeggio.umx': umx(),
    'arpeggio.mgt': mgt(),
    'arpeggio.stx': stx(),
    'arpeggio.sym': sym(),
    'arpeggio.psm': psm(),
  };
}
