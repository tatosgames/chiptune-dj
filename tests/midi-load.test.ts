/**
 * How a MIDI reaches a deck: parsed in a Web Worker, rebuilt on the audio thread a track per quantum, and played by
 * the deck's one synthesizer, reset between songs, with no voice preloading. Each of those must leave the sound
 * exactly as a newly built, preloaded synthesizer plays the file.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { BasicMIDI, SpessaSynthProcessor, SpessaSynthSequencer } from 'spessasynth_core';
import { openTrack } from '../src/audio/engine-open';
import { MidiEngine, SynthSlot } from '../src/audio/midi-engine';
import { midiHeaderOffset } from '../src/formats/registry';

const sf2 = readFileSync(new URL('../public/soundfont/GXSCC_gm_033.sf2', import.meta.url));
const bank = MidiEngine.parseBank(sf2.buffer.slice(sf2.byteOffset, sf2.byteOffset + sf2.byteLength) as ArrayBuffer);
const dir = new URL('../public/song/mid/', import.meta.url);
const names = readdirSync(dir).filter((name) => name.endsWith('.mid'));
const file = (name: string) => new Uint8Array(readFileSync(new URL(encodeURIComponent(name), dir)));
const BLOCKS = 1200;

function mix(h: number, left: Float32Array, right: Float32Array): number {
  const l = new Int32Array(left.buffer, left.byteOffset, left.length);
  const r = new Int32Array(right.buffer, right.byteOffset, right.length);
  for (let j = 0; j < l.length; j++) h = Math.imul(Math.imul(h ^ l[j], 16777619) ^ r[j], 16777619);
  return h;
}

/** The file on a new synthesizer with every voice preloaded, as the library plays it by default. */
function reference(bytes: Uint8Array): number {
  const synth = new SpessaSynthProcessor(48000, { effectsEnabled: true, eventsEnabled: true });
  synth.soundBankManager.addSoundBank(bank, 'main');
  const seq = new SpessaSynthSequencer(synth);
  seq.loopCount = 0;
  seq.skipToFirstNoteOn = true;
  const start = Math.max(0, midiHeaderOffset(bytes));
  seq.loadNewSongList([BasicMIDI.fromArrayBuffer(bytes.buffer.slice(bytes.byteOffset + start, bytes.byteOffset + bytes.byteLength) as ArrayBuffer)]);
  seq.pause();
  seq.play();
  const left = new Float32Array(128), right = new Float32Array(128);
  let h = 2166136261;
  for (let i = 0; i < BLOCKS; i++) {
    seq.processTick();
    left.fill(0);
    right.fill(0);
    synth.process(left, right, 0, 128);
    h = mix(h, left, right);
  }
  return h >>> 0;
}

function hash(engine: MidiEngine, blocks = BLOCKS): number {
  let h = 2166136261;
  for (let i = 0; i < blocks; i++) {
    const { left, right } = engine.render(128);
    h = mix(h, left, right);
  }
  return h >>> 0;
}

describe('MIDI loading', () => {
  it('has songs to test with', () => expect(names.length).toBeGreaterThan(20));

  it('plays every bundled song the same from a worker, on a reused synthesizer, as on a new one', async () => {
    const slot = new SynthSlot();
    slot.prepare(bank, 48000);
    let steps = 0;
    for (const name of names) {
      const bytes = file(name);
      const direct = new MidiEngine(() => bank);
      const meta = direct.load(bytes, 48000);
      // What the worker sends: structured clone is what postMessage does to it.
      const opened = structuredClone(await openTrack({ engine: 'midi', data: bytes.slice().buffer, rate: 48000 }));
      expect(opened.meta, name).toEqual({ ...meta, analysis: direct.analyze() });
      const deck = new MidiEngine(() => bank, slot);
      deck.adopt(opened.image, false, 48000);
      // Silent while the song is rebuilt, a track per step.
      expect(deck.render(128).left.every((v) => v === 0)).toBe(true);
      while (!deck.stepAdoption()) steps++;
      expect(deck.adopting).toBe(false);
      const expected = reference(bytes);
      expect(hash(direct), `${name} (new synthesizer, no preloading)`).toBe(expected);
      expect(hash(deck), `${name} (deck)`).toBe(expected);
      // Jumps and mutes act on both alike.
      for (const engine of [direct, deck]) {
        engine.setPosition(Math.min(4, meta.length - 1), 0);
        engine.setMute(0, true);
      }
      expect(hash(deck, 300), name).toBe(hash(direct, 300));
    }
    expect(steps).toBeGreaterThan(names.length);
  }, 600000);

  it('gives a song its own synthesizer state after one that changed it', () => {
    // Two songs in both orders on one slot: neither hears the other's controllers, programs or tails.
    const slot = new SynthSlot();
    const [a, b] = [file(names[0]), file(names[names.length - 1])];
    const alone = [a, b].map((bytes) => { const e = new MidiEngine(() => bank); e.load(bytes, 48000); return hash(e, 600); });
    for (const order of [[0, 1, 0], [1, 0, 1]]) {
      for (const which of order) {
        const e = new MidiEngine(() => bank, slot);
        e.load([a, b][which], 48000);
        // Stop mid-song, voices still ringing.
        expect(hash(e, 600)).toBe(alone[which]);
      }
    }
  });
});
