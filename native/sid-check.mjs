import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { WASI } from 'node:wasi';

// Original CC0 PSID fixture. The 6510 program sets a single PAL-clock triangle voice.
function tone() {
  const body = Buffer.from([
    0xa9, 0x40, 0x8d, 0x00, 0xd4, // LDA #$40; STA $D400 (frequency low)
    0xa9, 0x11, 0x8d, 0x01, 0xd4, // frequency high (4416, close to C4)
    0xa9, 0x00, 0x8d, 0x05, 0xd4, // fast attack
    0xa9, 0xf0, 0x8d, 0x06, 0xd4, // sustain at full level
    0xa9, 0x11, 0x8d, 0x04, 0xd4, // triangle + gate
    0xa9, 0x0f, 0x8d, 0x18, 0xd4, // master volume
    0x60, 0x60,                   // RTS from init; RTS from periodic play callback
  ]);
  const header = Buffer.alloc(0x7c);
  header.write('PSID');
  header.writeUInt16BE(2, 4);
  header.writeUInt16BE(header.length, 6);
  header.writeUInt16BE(0x1000, 8);
  header.writeUInt16BE(0x1000, 10);
  header.writeUInt16BE(0x1000 + body.length - 1, 12);
  header.writeUInt16BE(1, 14);
  header.writeUInt16BE(1, 16);
  header.write('Triangle C4', 22);
  header.write('Chiptune DJ CC0 test fixture', 54);
  header.writeUInt16BE(0x14, 0x76); // PAL + 6581
  return Buffer.concat([header, body]);
}

const wasm = new WebAssembly.Module(readFileSync(new URL('../public/console/sid.wasm', import.meta.url)));

function open() {
  const wasi = new WASI({ version: 'preview1', args: [], env: {}, preopens: {} });
  const instance = new WebAssembly.Instance(wasm, {
    ...wasi.getImportObject(),
    env: { emscripten_notify_memory_growth() {} },
  });
  wasi.initialize(instance);
  return instance.exports;
}

function checkRate(rate) {
  const sid = open();
  const file = tone();
  const input = sid.malloc(file.length);
  new Uint8Array(sid.memory.buffer, input, file.length).set(file);
  const context = sid.dj_open(rate, input, file.length);
  sid.free(input);
  assert.ok(context);
  const output = sid.malloc(128 * 4);
  const measure = () => {
    const samples = [];
    const blocks = Math.ceil(rate / 128 / 4);
    for (let i = 0; i < blocks; i++) {
      assert.equal(sid.dj_render(context, 128, output), 128);
      if (i < blocks / 2) continue;
      const pcm = new Int16Array(sid.memory.buffer, output, 256);
      for (let sample = 0; sample < pcm.length; sample += 2) samples.push(pcm[sample]);
    }
    const mean = samples.reduce((sum, sample) => sum + sample, 0) / samples.length;
    let crossings = 0;
    for (let i = 1; i < samples.length; i++) {
      if (samples[i - 1] < mean && samples[i] >= mean) crossings++;
    }
    const frequency = crossings * rate / samples.length;
    assert.ok(Math.abs(frequency - 259.33) < 12, `expected a near-C4 tone, measured ${frequency} Hz`);
  };
  try {
    // A seek runs the tune up to the position (the app does that in a Web Worker).
    assert.equal(sid.dj_seekable(context), 1);
    assert.equal(sid.dj_seek(context, 5000), 1);
    measure();
    assert.equal(sid.dj_seek(context, 0), 1);
    measure();
  } finally {
    sid.dj_close(context);
    sid.free(output);
  }
}

for (const rate of [44100, 48000, 96000]) {
  test(`isolated SIDLite WASM decodes an audible PSID, seeks and restarts at ${rate} Hz`, () => checkRate(rate));
}

test('the SID decoder rejects ROM-dependent and malformed headers', () => {
  const sid = open();
  const file = tone();
  const input = sid.malloc(file.length);
  const memory = new Uint8Array(sid.memory.buffer, input, file.length);
  file.write('RSID');
  memory.set(file);
  assert.equal(sid.dj_open(48000, input, file.length), 0);
  file.write('PSID');
  file.writeUInt16BE(0xffff, 6);
  memory.set(file);
  assert.equal(sid.dj_open(48000, input, file.length), 0);
  sid.free(input);
});
