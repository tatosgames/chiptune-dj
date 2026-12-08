import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ARCHIVE_TITLE_FILES, buildArchiveTitles } from './build-archive-titles.mjs';
import { archiveDisplayTitle, archiveTrackTitle } from '../src/library/archive-index.mjs';

test('indexes natural title order and confirmed track numbers at absolute catalog positions', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'chiptune-title-index-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = (path, name) => ({ type: 'file', path, name });
  const dir = (name) => ({ type: 'directory', name });
  await writeFile(join(directory, 'entries-0.json'), JSON.stringify([
    dir('Album A'), dir('Album B'), file('Album A/01 Zebra.mid'), file('Album A/02 - Alpha 10.mid'),
  ]));
  await writeFile(join(directory, 'entries-1.json'), JSON.stringify([
    file('Album A/03 Alpha 2.mid'), file('Album A/zzz.mid', '99 Luftballons'),
    file('Album B/1942.mid'), file('Album B/01 BGM #01.minigsf'), file('Album B/★Opening.mid'),
  ]));

  await buildArchiveTitles(directory, 2);

  const readIndex = async (name) => Buffer.from(JSON.parse(await readFile(join(directory, name), 'utf8')), 'base64');
  const order = await readIndex(ARCHIVE_TITLE_FILES.order);
  const prefixes = await readIndex(ARCHIVE_TITLE_FILES.prefixes);
  assert.equal(order.length, 36);
  // Both numeric song titles retain their numbers, and BGM can drop its redundant prefix independently.
  assert.deepEqual(prefixes, Buffer.from([0b11100, 0]));
  const positions = [2, 3, 4, 5, 6, 7, 8];
  assert.deepEqual(positions.sort((a, b) => order.readUInt32LE(a * 4) - order.readUInt32LE(b * 4)), [5, 6, 7, 4, 3, 8, 2]);
});

test('cleans the five title patterns while preserving ambiguous labels and generic track names', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'chiptune-title-patterns-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const stems = [
    'Fire Emblem/000a Chapter Introduction', 'Fire Emblem/000b Chapter Title',
    'Fire Emblem/001a Opening Jingle', 'Fire Emblem/001b Opening History Unveiled', 'Fire Emblem/002 Fire Emblem Theme',
    'Dracula X/06-Marble Corridor', 'Dracula X/09-Young Nobleman of Sadness',
    'Xenogears/CD 1 - 02.Stars of Tears (Opening Theme)', 'Tracker/## blind flying ##',
    'MIDI/POKEMON_VIRIDIAN_CITY', 'MIDI/WT1_XX_A', 'MIDI/10-Yard Fight', 'MIDI/01-Standalone',
    'MIDI/Track03', 'MIDI/Song6', 'MIDI/bgm01',
  ];
  await writeFile(join(directory, 'entries-0.json'), JSON.stringify(stems.map((stem) =>
    ({ type: 'file', path: `${stem}.mid` }))));

  await buildArchiveTitles(directory, 1);
  const prefixes = Buffer.from(JSON.parse(await readFile(join(directory, ARCHIVE_TITLE_FILES.prefixes), 'utf8')), 'base64');
  assert.deepEqual(stems.map((stem, position) => archiveDisplayTitle(stem.split('/').at(-1),
    Boolean(prefixes[position >> 3] & (1 << (position % 8))))), [
    'Chapter Introduction', 'Chapter Title', 'Opening Jingle', 'Opening History Unveiled', 'Fire Emblem Theme',
    'Marble Corridor', 'Young Nobleman of Sadness', 'Stars of Tears (Opening Theme)', 'blind flying',
    'POKEMON VIRIDIAN CITY', 'WT1_XX_A', '10-Yard Fight', '01-Standalone', 'Track03', 'Song6', 'bgm01',
  ]);
});

test('uses the nearest meaningful folder in generic titles and alphabetical rankings', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'chiptune-generic-titles-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const tracks = [
    { path: 'VGMusic/Zulu/Track01.mid', name: 'Track01', expected: 'Zulu — Track01' },
    { path: 'Game MIDI/Atlantis/Original Game Rip/Track10.mid', name: 'Track10', expected: 'Atlantis — Track10' },
    { path: 'Game MIDI/Atlantis/Original Game Rip/Track02.mid', name: 'Track02', expected: 'Atlantis — Track02' },
    { path: 'Game MIDI/Atlantis/CD 2/Theme.mid', name: 'Theme', expected: 'Theme' },
    { path: 'MIDI/Disc 2/Track01.mid', name: 'Track01', expected: 'Track01' },
  ];
  await writeFile(join(directory, 'entries-0.json'), JSON.stringify(tracks.map(({ path, name }) => ({ type: 'file', path, name }))));
  for (const { path, name, expected } of tracks) assert.equal(archiveTrackTitle(name, path, false).name, expected);

  await buildArchiveTitles(directory, 1);
  const ranks = Buffer.from(JSON.parse(await readFile(join(directory, ARCHIVE_TITLE_FILES.order), 'utf8')), 'base64');
  assert.deepEqual([0, 1, 2, 3, 4].sort((a, b) => ranks.readUInt32LE(a * 4) - ranks.readUInt32LE(b * 4)), [2, 1, 3, 4, 0]);
});
