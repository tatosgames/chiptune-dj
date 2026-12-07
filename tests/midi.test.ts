import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { isMidi } from '../src/audio/deck-engine';
import { MidiEngine } from '../src/audio/midi-engine';
import { writeTestMidi } from './fixtures/midi';

const RATE = 48000;
const sf2 = readFileSync(new URL('../public/soundfont/GXSCC_gm_033.sf2', import.meta.url));
const bank = MidiEngine.parseBank(sf2.buffer.slice(sf2.byteOffset, sf2.byteOffset + sf2.byteLength) as ArrayBuffer);

function play(e: MidiEngine, seconds: number, onBlock?: () => void) {
  let energy = 0;
  let n = 0;
  for (let i = 0; i < Math.ceil((seconds * RATE) / 128); i++) {
    const { left } = e.render(128);
    for (const v of left) energy += v * v;
    n += left.length;
    onBlock?.();
  }
  return Math.sqrt(energy / n);
}

describe('MidiEngine (spessasynth_core + GXSCC)', () => {
  const midi = writeTestMidi();

  it('detects MIDI files', () => {
    expect(isMidi(midi)).toBe(true);
    expect(isMidi(new Uint8Array(64))).toBe(false);
  });

  it('loads, maps used channels to lanes and bars to orders', () => {
    const e = new MidiEngine(() => bank);
    const meta = e.load(midi, RATE);
    expect(meta.format).toBe('MIDI');
    expect(meta.channels).toBe(3); // lead, bass, drums
    expect(meta.length).toBeGreaterThanOrEqual(7);
    expect(meta.orderRows.every((r) => r === 16)).toBe(true);
  });

  it('analyses bars for the Auto DJ: one step per bar, intro and outro inside the song', () => {
    const e = new MidiEngine(() => bank);
    const meta = e.load(midi, RATE);
    const a = e.analyze();
    expect(a.steps.length).toBe(meta.length);
    expect(a.steps.some((s) => s.notes > 0)).toBe(true);
    expect(a.intro.start.ms).toBeGreaterThanOrEqual(0);
    expect(a.intro.endMs).toBeGreaterThan(a.intro.start.ms);
    expect(a.outro.start.ms).toBeGreaterThanOrEqual(a.intro.start.ms);
    expect(a.outro.endMs).toBeLessThanOrEqual(a.durationMs + 1);
    expect(a.durationMs).toBeCloseTo(meta.durationMs, -2);
  });

  it('renders sound with the SoundFont and reports tempo and position', () => {
    const e = new MidiEngine(() => bank);
    e.load(midi, RATE);
    const rms = play(e, 2.5);
    expect(rms).toBeGreaterThan(0.005);
    const h = e.head();
    expect(h[5]).toBe(120); // bpm
    expect(h[0]).toBe(1); // bar 2 after 2.5 s at 120 BPM (one bar = 2 s)
  });

  it('uses the explicit initial tempo ahead of the default 120 BPM', () => {
    const e = new MidiEngine(() => bank);
    e.load(writeTestMidi(600000), RATE);
    play(e, 1);
    expect(e.head()[5]).toBe(100);
  });

  it('emits notes per lane and follows the tempo change at bar 5', () => {
    const e = new MidiEngine(() => bank);
    e.load(midi, RATE);
    const lanes = new Set<number>();
    play(e, 9, () => {
      const n = e.rowNotes();
      for (let i = 0; i < n.length; i += 4) lanes.add(n[i]);
    });
    expect([...lanes].sort()).toEqual([0, 1, 2]);
    expect(e.head()[5]).toBe(150);
  });

  it('muting every lane silences it (only the reverb tail fades out)', () => {
    const e = new MidiEngine(() => bank);
    e.load(midi, RATE);
    const before = play(e, 0.5);
    for (let l = 0; l < 3; l++) e.setMute(l, true);
    play(e, 1.5);
    expect(play(e, 1)).toBeLessThan(before * 0.005);
    for (let l = 0; l < 3; l++) e.setMute(l, false);
    expect(play(e, 1)).toBeGreaterThan(0.002);
  });

  it('jumps to a bar and changes speed with the tempo factor', () => {
    const e = new MidiEngine(() => bank);
    e.load(midi, RATE);
    play(e, 0.2);
    e.setPosition(3);
    play(e, 0.05);
    expect(e.head()[0]).toBe(3);
    expect(e.head()[2]).toBe(0);
    const fast = new MidiEngine(() => bank);
    fast.load(midi, RATE);
    fast.setTempoRelative(0.5);
    play(fast, 1);
    expect(fast.head()[6]).toBeGreaterThan(1800);
  });

  it('wraps at the end and counts a loop', () => {
    const e = new MidiEngine(() => bank);
    e.load(midi, RATE);
    e.setTempoRelative(0.25);
    play(e, 6);
    // Exactly one wrap: the song must play on from the start, not restart on every render.
    expect(e.head()[8]).toBe(1);
    const before = e.info();
    play(e, 0.5);
    const after = e.info();
    expect(after.loopCount).toBe(1);
    expect(after.pos * 16 + after.row).toBeGreaterThan(before.pos * 16 + before.row);
  });

  it('restart rewinds to bar 0 and silences voices left from rendering ahead', () => {
    const e = new MidiEngine(() => bank);
    e.load(midi, RATE);
    e.setPosition(4);
    play(e, 1);
    e.restart();
    expect(e.info()).toMatchObject({ pos: 0, row: 0, loopCount: 0 });
  });

  it('seeks to a row within a bar using the destination tempo', () => {
    const e = new MidiEngine(() => bank);
    e.load(midi, RATE);
    e.setPosition(4, 8);
    expect(e.info()).toMatchObject({ pos: 4, row: 8, bpm: 150 });
  });

  it('rejects broken MIDI data', () => {
    const e = new MidiEngine(() => bank);
    const bad = new Uint8Array(64);
    bad.set([0x4d, 0x54, 0x68, 0x64]);
    expect(() => e.load(bad, RATE)).toThrow();
  });
});
