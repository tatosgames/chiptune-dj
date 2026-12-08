import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { MidiEngine } from '../src/audio/midi-engine';
import { detectFormat, isMidi, playableExtension, validDownload } from '../src/formats/registry';
import { musToMidi } from '../src/formats/mus';
import { convertForPlayback } from '../src/formats/convert';
import { writeTestMus } from './fixtures/mus';

const sf2 = readFileSync(new URL('../public/soundfont/GXSCC_gm_033.sf2', import.meta.url));
const bank = MidiEngine.parseBank(sf2.buffer.slice(sf2.byteOffset, sf2.byteOffset + sf2.byteLength) as ArrayBuffer);

describe('Doom MUS', () => {
  const mus = writeTestMus();

  it('is recognised and offered for playback', () => {
    expect(detectFormat(mus, 'mus')).toMatchObject({ id: 'MUS', engine: 'midi' });
    expect(isMidi(convertForPlayback(mus, 'mus'))).toBe(true);
    expect(playableExtension('MUS')).toBe(true);
    expect(validDownload(mus, 'MUS')).toBe(true);
  });

  it('converts to a MIDI file the MIDI engine plays, with its program, notes and drums', () => {
    const midi = musToMidi(mus);
    expect(isMidi(midi)).toBe(true);
    const e = new MidiEngine(() => bank);
    const meta = e.load(midi, 48000);
    expect(meta.durationMs).toBeGreaterThan(7800);
    expect(meta.durationMs).toBeLessThan(8400);
    expect(meta.channels).toBe(2);
    expect(e.analyze().roles).toContain('guitar');
    const notes = new Set<number>();
    let sum = 0;
    let n = 0;
    for (let i = 0; i < Math.ceil((2 * 48000) / 128); i++) {
      const { left } = e.render(128);
      for (const v of left) { sum += v * v; n++; }
      const row = e.rowNotes();
      for (let j = 0; j < row.length; j += 4) notes.add(row[j + 1]);
    }
    expect(Math.sqrt(sum / n)).toBeGreaterThan(0.005);
    expect([...notes]).toEqual(expect.arrayContaining([60, 64, 67, 72]));
  });
});
