import { mkdirSync, writeFileSync } from 'node:fs';
import { writeTestGsf } from '../tests/fixtures/gsf.ts';
import { writeTestMdx } from '../tests/fixtures/mdx.ts';
import { writeTestMidi } from '../tests/fixtures/midi.ts';
import { threeSongs } from '../tests/fixtures/sid.ts';
import { trackerFixtures } from './benchmark-tracker-fixtures.mjs';

// Original test sounds. Run on the project's Node version to regenerate public/benchmark.
const dir = new URL('../public/benchmark/', import.meta.url);
mkdirSync(dir, { recursive: true });

const store6502 = (address, value) => [0xa9, value, 0x8d, address & 255, address >> 8];

function vrc7Nsf() {
  const header = Buffer.alloc(128);
  header.write('NESM\x1a');
  header.set([1, 1, 1], 5); // version, number of songs, first song
  header.writeUInt16LE(0x8000, 8);
  header.writeUInt16LE(0x8000, 10);
  header.write('VRC7 test tone', 0x0e);
  header[0x7b] = 0x02;
  const vrc7 = (register, value) => [...store6502(0x9010, register), ...store6502(0x9030, value)];
  const init = [
    ...store6502(0x4015, 1), ...store6502(0x4000, 0xbf), ...store6502(0x4002, 0xfd), ...store6502(0x4003, 0x00),
    ...vrc7(0x30, 0x10), ...vrc7(0x10, 0xa2), ...vrc7(0x20, 0x18), 0x60,
  ];
  header.writeUInt16LE(0x8000 + init.length, 12);
  return Buffer.concat([header, Buffer.from([...init, 0x60])]);
}

function psgGym() {
  const header = Buffer.alloc(428);
  header.write('GYMX');
  header.write('PSG scale', 4);
  const commands = [];
  for (const period of [428, 381, 339, 320, 285, 254, 226, 214]) {
    // Latch the low four period bits, write high bits, then make PSG voice 0 audible.
    commands.push(3, 0x80 | (period & 15), 3, period >> 4, 3, 0x93, ...Array(45).fill(0));
  }
  return Buffer.concat([header, Buffer.from(commands)]);
}

function psgKss() {
  const store = (register, value) => [0x3e, register, 0xd3, 0xa0, 0x3e, value, 0xd3, 0xa1];
  const init = [...store(0, 254), ...store(1, 0), ...store(7, 0x3e), ...store(8, 0x0d), 0xc9];
  const header = Buffer.alloc(16);
  header.write('KSCC');
  header.writeUInt16LE(0x4000, 4);
  header.writeUInt16LE(init.length + 1, 6);
  header.writeUInt16LE(0x4000, 8);
  header.writeUInt16LE(0x4000 + init.length, 10);
  return Buffer.concat([header, Buffer.from([...init, 0xc9])]);
}

function pokeySap() {
  const init = [...store6502(0xd200, 55), ...store6502(0xd201, 0xad), 0x60];
  const playAddress = (0x2000 + init.length).toString(16);
  const tags = Buffer.from(`SAP\r\nNAME "POKEY tone"\r\nTYPE B\r\nINIT 2000\r\nPLAYER ${playAddress}\r\nTIME 00:20\r\n`);
  const section = Buffer.alloc(6);
  section.writeUInt16LE(0xffff);
  section.writeUInt16LE(0x2000, 2);
  section.writeUInt16LE(0x2000 + init.length, 4);
  return Buffer.concat([tags, section, Buffer.from([...init, 0x60])]);
}

function psgHes() {
  const store = (register, value) => store6502(0x0800 + register, value);
  const wave = Array.from({ length: 32 }, (_, i) => store(6, i < 16 ? i * 2 : (31 - i) * 2)).flat();
  const init = [
    ...store(0, 0), ...store(1, 0xff), ...store(4, 0), ...wave,
    ...store(2, 254), ...store(3, 0), ...store(5, 0xff), ...store(4, 0x9f), 0x60,
  ];
  const header = Buffer.alloc(32);
  header.write('HESM');
  header.writeUInt16LE(0x4000, 6);
  header.set([0xff, 0xf8, 0, 0, 0, 0, 0, 0], 8);
  header.write('DATA', 16);
  header.writeUInt32LE(init.length, 20);
  return Buffer.concat([header, Buffer.from(init)]);
}

function riffMidi() {
  const data = writeTestMidi();
  const header = Buffer.alloc(20);
  header.write('RIFF');
  header.writeUInt32LE(12 + data.byteLength + (data.byteLength % 2), 4);
  header.write('RMIDdata', 8);
  header.writeUInt32LE(data.byteLength, 16);
  return Buffer.concat([header, data, Buffer.alloc(data.byteLength % 2)]);
}

const { mdx, pdx } = writeTestMdx();
for (const [name, data] of Object.entries({
  'scale.mdx': mdx,
  'TEST.PDX': pdx,
  'six-channels.gsf': writeTestGsf(),
  'three-songs.sid': threeSongs(),
  'vrc7.nsf': vrc7Nsf(),
  'psg.gym': psgGym(),
  'psg.kss': psgKss(),
  'psg.hes': psgHes(),
  'pokey.sap': pokeySap(),
  'sequence.rmi': riffMidi(),
  ...trackerFixtures(),
})) writeFileSync(new URL(name, dir), data);
