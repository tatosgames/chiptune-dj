import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { WASI } from 'node:wasi';
import { crc32, deflateSync } from 'node:zlib';

// Original ARM7TDMI ROM fixture. It enables the GBA pulse channel, routes it to
// both speakers, programs a frequency and enters an idle branch. No game assets.
const program = [
  0xe59f0028, // ldr r0, =0x04000000    ; audio MMIO base
  0xe3a01080, 0xe1c018b4, // mov r1, #0x80; strh r1, [r0, #0x84]
  0xe59f1020, 0xe1c018b0, // route channel 1 to both speakers
  0xe3a01002, 0xe1c018b2, // set PSG volume
  0xe59f1014, 0xe1c016b2, // set pulse duty and envelope
  0xe59f1010, 0xe1c016b4, // select frequency and trigger pulse
  0xeafffffe, // b .
  0x04000000, 0x1177, 0xf080, 0x86d6,
];

function words(values) {
  const buffer = Buffer.alloc(values.length * 4);
  values.forEach((value, i) => buffer.writeUInt32LE(value, i * 4));
  return buffer;
}

function psf(offset, rom, tags) {
  const packed = deflateSync(Buffer.concat([words([0x08000000, offset, rom.length]), rom]));
  return Buffer.concat([Buffer.from([0x50, 0x53, 0x46, 0x22]), words([0, packed.length, crc32(packed)]), packed, Buffer.from('[TAG]\n' + tags)]);
}

const binary = await readFile(new URL('../public/console/gsf.wasm', import.meta.url));
const wasi = new WASI({ version: 'preview1', args: [], env: {}, preopens: {} });
const core = (await WebAssembly.instantiate(binary, wasi.getImportObject())).instance;
wasi.initialize(core);
const e = core.exports;
const rate = 48000;
const full = psf(0, words(program), 'length=1.5\nfade=0\n');
const mini = psf(15 * 4, words([0x8736]), '_lib=Pulse.gsflib\nlength=1.25\nfade=0\n');

function allocate(bytes) {
  const address = e.malloc(bytes.length);
  assert(address);
  new Uint8Array(e.memory.buffer, address, bytes.length).set(bytes);
  return address;
}

function open(bytes, companion) {
  const data = allocate(bytes);
  const allocations = [data];
  if (companion) {
    const name = allocate(Buffer.from('Pulse.gsflib\0'));
    const rom = allocate(companion);
    allocations.push(name, rom);
    assert.equal(e.dj_file(name, rom, companion.length), 1);
  }
  const result = e.dj_open(rate, data, bytes.length);
  allocations.forEach(e.free);
  return result;
}

function measure(track) {
  const frames = 128;
  const output = e.malloc(frames * 4);
  assert(output);
  let sum = 0;
  const hash = createHash('sha256');
  for (let quantum = 0; quantum < 100; quantum++) {
    assert.equal(e.dj_render(track, frames, output), frames);
    const pcm = new Int16Array(e.memory.buffer, output, frames * 2);
    hash.update(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength));
    for (const sample of pcm) sum += sample * sample;
  }
  e.free(output);
  const rms = Math.sqrt(sum / (100 * frames * 2));
  assert(rms > 100, 'The fixture must emit an audible pulse');
  return { rms: Math.round(rms), sha: hash.digest('hex') };
}

assert.equal(open(full.subarray(0, 22)), 0, 'Truncated GSF must be refused');
assert.equal(open(mini), 0, 'MiniGSF must require its referenced library');
const standalone = open(full);
const bundled = open(mini, full);
assert(standalone && bundled && standalone !== bundled);
assert.equal(e.dj_duration(standalone), 1500);
assert.equal(e.dj_duration(bundled), 1250);
const a = measure(standalone);
const b = measure(bundled);
assert.notEqual(a.sha, b.sha, 'MiniGSF patches must change the programmed tone');
assert.equal(e.dj_seek(standalone, 0), 1);
assert.deepEqual(measure(standalone), a, 'Rewinding must restore the pulse state');
e.dj_close(bundled);
e.dj_close(standalone);
console.log(`GSF and MiniGSF decode to PCM (RMS ${a.rms} and ${b.rms})`);
