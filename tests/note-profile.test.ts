import { describe, expect, it } from 'vitest';
import { NoteProfile } from '../src/dj/note-profile';
import { RoleTally } from '../src/dj/roles';

function line(pitches: number[], gap = 200, instrument?: number) {
  const profile = new NoteProfile();
  for (let i = 0; i < 32; i++) profile.add(pitches[i % pitches.length], i * gap, instrument);
  profile.release(32 * gap);
  return profile;
}

describe('channel note evidence', () => {
  it('requires movement as well as a low register, and enough valid events', () => {
    const bass = line([24, 26, 28, 29]);
    expect(bass.estimate()).toEqual({ role: 'bass', confidence: 0.8 });
    expect(bass.estimate(50)).toBeNull();
    expect(line([24]).estimate()).toBeNull();
    expect(line([24, 28]).estimate()).toBeNull();
  });

  it('requires regular retriggers of a dominant tracker sample for percussion', () => {
    expect(line([48], 250, 1).estimate()?.role).toBe('percussion');
    expect(line([48], 250).estimate()).toBeNull();
    expect(line([48], 900, 1).estimate()).toBeNull();
  });

  it('distinguishes sustained notes from a moving melody and explicit rests', () => {
    const held = line([48, 50, 52, 53], 900);
    expect(held.estimate()?.role).toBe('pad');
    const short = new NoteProfile();
    const melody = new NoteProfile();
    for (let i = 0; i < 32; i++) {
      short.add(48 + i % 4, i * 900);
      short.release(i * 900 + 80);
      melody.add(54 + i % 8, i * 250 + (i % 2) * 50);
    }
    expect(short.estimate()).toBeNull();
    expect(melody.estimate()?.role).toBe('lead');
    expect(melody.estimate()!.confidence).toBeLessThan(0.85);
  });

  it('keeps named roles, abstains on conflicts and only fills gaps with estimates', () => {
    const tally = new RoleTally(3);
    const profile = line([24, 26, 28, 29]);
    for (let i = 0; i < 32; i++) {
      tally.note(0, i < 24 ? 'strings' : null);
      tally.note(1, i < 16 ? 'organ' : 'bass');
      tally.note(2, null);
    }
    expect(tally.classify([profile, profile, profile])).toEqual({
      roles: ['strings', null, 'bass'], roleConfidence: [0.75, 0, 0.8],
    });
  });
});
