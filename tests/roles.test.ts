import { describe, expect, it } from 'vitest';
import { RoleTally, roleFromName, roleFromProgram, roleFromWave, waveFromVoiceName } from '../src/dj/roles';

describe('roleFromName', () => {
  it('reads common tracker instrument names', () => {
    expect(roleFromName('Kick 01')).toBe('drums');
    expect(roleFromName('bd.wav')).toBe('drums');
    expect(roleFromName('SNARE_hard')).toBe('drums');
    expect(roleFromName('hihat')).toBe('drums');
    expect(roleFromName('bass drum')).toBe('drums');
    expect(roleFromName('mheadz Large Basskick')).toBe('drums');
    expect(roleFromName('D4SNA~26.WAV')).toBe('drums');
    expect(roleFromName('D4CYMB38.WAV')).toBe('drums');
    expect(roleFromName('slap bass')).toBe('bass');
    expect(roleFromName('Strings')).toBe('strings');
    expect(roleFromName('E.Piano 2')).toBe('piano');
    expect(roleFromName('dist guitar')).toBe('guitar');
    expect(roleFromName('Trumpet')).toBe('brass');
    expect(roleFromName('alto sax')).toBe('reed');
    expect(roleFromName('pan flute')).toBe('flute');
    expect(roleFromName('choir aah')).toBe('choir');
    expect(roleFromName('warm pad')).toBe('pad');
    expect(roleFromName('glockenspiel')).toBe('bells');
    expect(roleFromName('church organ')).toBe('organ');
    expect(roleFromName('conga hi')).toBe('percussion');
    expect(roleFromName('lead synth')).toBe('lead');
  });

  it('says nothing for names without a clear word', () => {
    for (const name of ['', 'greetings to all', 'basic', 'ambassador', 'snap shot', 'stunning', 'random', 'hello.mod by xyz', 'sample 12']) expect(roleFromName(name)).toBeNull();
  });

  it('reads compact tracker aliases and numbered sample names', () => {
    expect(roleFromName('BRASSSECT G3')).toBe('brass');
    expect(roleFromName('GTR90(Elect.)')).toBe('guitar');
    expect(roleFromName('PWRCRD1')).toBe('guitar');
    expect(roleFromName('Deep Bass2')).toBe('bass');
    expect(roleFromName('SynthBass06')).toBe('bass');
    expect(roleFromName('NightHarpsicord')).toBe('piano');
    expect(roleFromName('Jawharp')).toBe('ethnic');
    expect(roleFromName('StringSect7')).toBe('strings');
  });

  it('ignores ambiguous samples and credits with embedded fragments', () => {
    for (const name of ['33-HI.WAV', 'TECHN~46.WAV', 'GTRacing90', 'Bass2line', 'brasssectional', 'BassHunter']) {
      expect(roleFromName(name)).toBeNull();
    }
  });
});

describe('roleFromProgram', () => {
  it('maps every General MIDI program to its family', () => {
    const cases: [number, string][] = [
      [0, 'piano'], [11, 'bells'], [19, 'organ'], [30, 'guitar'], [33, 'bass'], [40, 'strings'], [47, 'percussion'],
      [48, 'strings'], [52, 'choir'], [55, 'fx'], [56, 'brass'], [65, 'reed'], [73, 'flute'], [81, 'lead'],
      [89, 'pad'], [99, 'fx'], [104, 'ethnic'], [116, 'percussion'], [125, 'fx'],
    ];
    for (const [program, role] of cases) expect(roleFromProgram(program)).toBe(role);
    for (let p = 0; p < 128; p++) expect(roleFromProgram(p)).not.toBeNull();
    expect(roleFromProgram(128)).toBeNull();
  });
});

describe('chip voices', () => {
  it('reads the voice type from decoder voice names', () => {
    expect(waveFromVoiceName('Square 1')).toBe('square');
    expect(waveFromVoiceName('Triangle')).toBe('triangle');
    expect(waveFromVoiceName('Noise')).toBe('noise');
    expect(waveFromVoiceName('Wave')).toBe('wavetable');
    expect(waveFromVoiceName('Wave 3')).toBeNull();
    expect(waveFromVoiceName('FM 2')).toBe('fm');
    expect(waveFromVoiceName('DSP 4')).toBe('sample');
    expect(waveFromVoiceName('ADPCM 1')).toBe('sample');
    expect(roleFromWave('noise')).toBe('drums');
    expect(roleFromWave('square')).toBeNull();
  });

  it('identifies decoder families without assigning an instrument or guessing a waveform', () => {
    const voices = [
      waveFromVoiceName('PSG'), waveFromVoiceName('SID 3'), waveFromVoiceName('V2 16'),
      waveFromVoiceName('Wave 2', 'AY'), waveFromVoiceName('Beeper', 'AY'),
    ];
    expect(voices).toEqual(['psg', 'sid', 'v2', 'ay', 'beeper']);
    expect(voices.map(roleFromWave)).toEqual([null, null, null, null, null]);
    expect(waveFromVoiceName('Wave 2', 'NSF')).toBeNull();
  });
});

describe('RoleTally', () => {
  it('keeps a role only when most notes agree', () => {
    const t = new RoleTally(3);
    for (let i = 0; i < 10; i++) t.note(0, 'drums');
    for (let i = 0; i < 10; i++) t.note(1, i < 6 ? 'bass' : null);
    for (let i = 0; i < 4; i++) t.note(2, 'lead');
    expect(t.roles()).toEqual(['drums', null, null]);
  });

  it('calls a low part bass even when another instrument plays it', () => {
    const t = new RoleTally(1);
    for (let i = 0; i < 20; i++) t.note(0, 'bells', 36 + (i % 6));
    expect(t.roles()).toEqual(['bass']);
  });

  it('calls a channel bass when its absolute pitch stays low', () => {
    const t = new RoleTally(2);
    for (let i = 0; i < 20; i++) t.note(0, null, 36 + (i % 8));
    for (let i = 0; i < 20; i++) t.note(1, null, 40 + (i % 20));
    expect(t.roles()).toEqual(['bass', null]);
  });
});
