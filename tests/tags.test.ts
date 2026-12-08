import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { readTags, songTitle, tagLine } from '../src/formats/tags';
import { writeTestMdx } from './fixtures/mdx';
import { threeSongs } from './fixtures/sid';

const song = (file: string) => new Uint8Array(readFileSync(new URL(`../public/song/${file.split('/').map(encodeURIComponent).join('/')}`, import.meta.url)));

/** Mega Man 2's song names in file order, ignoring its playlist. */
function readTagsUnordered(): string[] {
  const bytes = song('nsfe/NES - Mega Man 2 - BPM ND.nsfe');
  const text = new TextDecoder('latin1').decode(bytes);
  const at = text.indexOf('tlbl');
  const size = new DataView(bytes.buffer).getUint32(at - 4, true);
  return text.slice(at + 4, at + 4 + size).split('\0');
}

describe('embedded tags', () => {
  it('reads VGM GD3 (inside a VGZ)', () => {
    const vgm = new Uint8Array(gunzipSync(song('vgz/GEN - Sonic 1 - 02 Green Hill Zone - ~150 BPM.vgz')));
    expect(readTags(vgm)).toEqual({ title: 'Green Hill Zone', game: 'Sonic the Hedgehog', artist: 'Masato Nakamura', year: '1991' });
  });

  it('reads SPC ID666', () => {
    expect(readTags(song('spc/SNS - Madden NFL 96 - BPM ND.spc'))).toMatchObject({ title: 'NFL Theme', game: "Madden NFL '96", artist: 'Tommy Tallarico' });
  });

  it('reads PSF tags', () => {
    expect(readTags(song('miniusf/N64 - Super Mario 64 - 09a Dire, Dire Docks - BPM ND.miniusf'))).toMatchObject({
      title: 'Dire, Dire Docks', artist: 'Koji Kondo', game: 'Super Mario 64', year: '1996',
    });
  });

  it('names the game of soundtrack files and the songs of an NSFE', () => {
    expect(readTags(song('nsf/NES - Super Mario Bros - BPM ND.nsf'))).toEqual({ game: 'Super Mario Bros.', artist: 'Koji Kondo', year: '1985', songs: 18 });
    const nsfe = readTags(song('nsfe/NES - Mega Man 2 - BPM ND.nsfe'));
    // 24 named songs, 22 in its playlist order (the decoder numbers them the same way).
    expect(nsfe).toMatchObject({ game: 'Mega Man II', songs: 22 });
    expect(songTitle(nsfe, 0)).toBe('Introduction');
    expect(songTitle(nsfe, 5)).toBe(readTagsUnordered()[8]);
    expect(tagLine(nsfe)).toBe('Mega Man II · Ogeretsu, Manami, Yuukichan\'s Papa');
    expect(readTags(song('gbs/GBY - Super Mario Land - BPM ND.gbs'))).toMatchObject({ game: 'Super Mario Land', artist: 'Hirokazu Tanaka', songs: 18 });
  });

  it('reads PSID and MDX titles, and nothing from other data', () => {
    expect(readTags(threeSongs())).toEqual({ title: 'Three songs', songs: 3 });
    expect(readTags(writeTestMdx().mdx)).toEqual({ title: 'Test song' });
    expect(readTags(new TextEncoder().encode('<!DOCTYPE html><html></html>'))).toBeUndefined();
  });
});
