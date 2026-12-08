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
    expect(roleFromName('Strings')).toBe('pad');
    expect(roleFromName('lead synth')).toBe('lead');
  });

  it('says nothing for names without a clear word', () => {
    for (const name of ['', 'greetings to all', 'basic', 'ambassador', 'snap shot', 'stunning', 'random', 'hello.mod by xyz', 'sample 12']) expect(roleFromName(name)).toBeNull();
  });
});

describe('roleFromProgram', () => {
  it('maps the General MIDI families with a clear job', () => {
    expect(roleFromProgram(33)).toBe('bass');
    expect(roleFromProgram(81)).toBe('lead');
    expect(roleFromProgram(89)).toBe('pad');
    expect(roleFromProgram(48)).toBe('pad');
    expect(roleFromProgram(0)).toBeNull();
    expect(roleFromProgram(56)).toBeNull();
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
    expect(waveFromVoiceName('PSG')).toBeNull();
    expect(roleFromWave('noise')).toBe('drums');
    expect(roleFromWave('square')).toBeNull();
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

  it('calls a channel bass when its absolute pitch stays low', () => {
    const t = new RoleTally(2);
    for (let i = 0; i < 20; i++) t.note(0, null, 36 + (i % 8));
    for (let i = 0; i < 20; i++) t.note(1, null, 40 + (i % 20));
    expect(t.roles()).toEqual(['bass', null]);
  });
});
