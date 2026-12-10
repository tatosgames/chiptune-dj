import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { MAX_ONLINE_AUDIO_BYTES, archiveBucket, archiveFileName, archivePlayableSource, archivePrefixes, archiveSourceUrl, archiveTerms } from '../src/library/archive-index.mjs';
import { ARCHIVE_TITLE_FILES, buildArchiveTitles } from './build-archive-titles.mjs';
import { hiddenOnline } from '../src/formats/registry.ts';

const CHUNK_SIZE = 256;
const SCHEMA_VERSION = 1;
const ARCHIVE_VERSION = 2;
const DEFAULT_INPUT = 'work/chiptune-app-catalog';
const DEFAULT_OUTPUT = 'dist/catalog/chiptune-app';

async function readLegacyProof(input) {
  let file;
  try {
    file = await open(join(input, 'catalog.json'), 'r');
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw new Error('The complete Chiptune.app snapshot is missing. Finish npm run catalog:import first.');
    }
    throw error;
  }
  try {
    const header = Buffer.alloc(4096);
    const { bytesRead } = await file.read(header, 0, header.length, 0);
    const text = header.toString('utf8', 0, bytesRead);
    const tracks = text.indexOf(',\n  "tracks": [\n');
    const tail = Buffer.from('  ]\n}\n');
    const end = Buffer.alloc(tail.length);
    const { size } = await file.stat();
    if (tracks < 0 || size < tail.length ||
        (await file.read(end, 0, end.length, size - end.length)).bytesRead !== end.length ||
        !end.equals(tail)) {
      throw new Error('The legacy full-catalog JSON export is incomplete.');
    }
    return JSON.parse(text.slice(0, tracks) + '}');
  } finally {
    await file.close();
  }
}

async function readProof(input) {
  let proof;
  try {
    proof = JSON.parse(await readFile(join(input, 'verified.json'), 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    proof = await readLegacyProof(input);
  }
  if (proof?.schemaVersion !== SCHEMA_VERSION || proof.scope !== null ||
      typeof proof.startedAt !== 'string' || typeof proof.verifiedAt !== 'string' ||
      !Number.isSafeInteger(proof.counts?.tracks) || !Number.isSafeInteger(proof.counts?.uniqueSongIds) ||
      proof.counts.uniqueSongIds < 1 || proof.counts.uniqueSongIds > proof.counts.tracks) {
    throw new Error('A verified full-catalog snapshot is required.');
  }
  return proof;
}

/** Left out of the published catalog: too large to serve, or in a format hidden online (`hiddenOnline`). */
function excludedTrack(row) {
  return (typeof row.size === 'number' && row.size > MAX_ONLINE_AUDIO_BYTES) || hiddenOnline(archiveFileName(row.path).ext);
}

function readFolders(db, proof) {
  const { counts, startedAt } = proof;
  const scan = db.prepare('SELECT * FROM scan').all();
  const actual = db.prepare('SELECT COUNT(*) AS tracks, COUNT(DISTINCT song_id) AS uniqueSongIds FROM tracks').get();
  if (scan.length !== 1 || scan[0].scope !== '' || scan[0].started_at !== startedAt ||
      scan[0].expected_tracks !== counts.tracks || scan[0].expected_unique !== counts.uniqueSongIds ||
      actual.tracks !== counts.tracks || actual.uniqueSongIds !== counts.uniqueSongIds) {
    throw new Error('The checkpoint does not match the verified catalog counts.');
  }
  const folders = db.prepare('SELECT path, expected, scanned FROM directories ORDER BY path').all();
  if (folders[0]?.path !== '' || folders[0].expected !== counts.tracks) {
    throw new Error('The catalog root is missing or has an invalid track count.');
  }
  const folderIds = new Map(folders.map((folder, id) => [folder.path, id]));
  const children = folders.map(() => []);
  const excluded = folders.map(() => 0);
  for (const row of db.prepare('SELECT path, size FROM tracks').iterate()) {
    if (!excludedTrack(row)) continue;
    const { path } = row;
    const id = folderIds.get(path.slice(0, Math.max(0, path.lastIndexOf('/'))));
    if (id === undefined) throw new Error(`The catalog track has no folder: ${path}`);
    excluded[id]++;
  }
  // Parent paths sort before their descendants. Accumulate children into parents before publishing counts.
  for (let id = folders.length - 1; id > 0; id--) {
    const { path } = folders[id];
    const parentId = folderIds.get(path.slice(0, Math.max(0, path.lastIndexOf('/'))));
    if (parentId === undefined) throw new Error(`The catalog folder has no parent: ${path}`);
    excluded[parentId] += excluded[id];
  }
  for (const [id, folder] of folders.entries()) {
    if (folder.scanned !== 1) throw new Error(`The catalog has an unscanned folder: ${folder.path}`);
    if (id === 0) continue;
    const parent = folder.path.slice(0, Math.max(0, folder.path.lastIndexOf('/')));
    const parentId = folderIds.get(parent);
    if (parentId === undefined) throw new Error(`The catalog folder has no parent: ${folder.path}`);
    children[parentId].push({
      type: 'directory', id, name: folder.path.slice(parent.length ? parent.length + 1 : 0),
      count: folder.expected - excluded[id],
    });
  }
  return { folders, children, publishedTracks: counts.tracks - excluded[0] };
}

function compactPostings(positions) {
  if (positions.length < 32) return positions;
  const bytes = Buffer.allocUnsafe(positions.length * 5);
  let previous = 0;
  let used = 0;
  for (const position of positions) {
    let delta = position - previous;
    previous = position;
    while (delta >= 128) {
      bytes[used++] = (delta & 127) | 128;
      delta >>>= 7;
    }
    bytes[used++] = delta;
  }
  return bytes.toString('base64', 0, used);
}

async function writeChunks(db, proof, staging) {
  const { folders, children, publishedTracks } = readFolders(db, proof);
  const rootFiles = db.prepare("SELECT * FROM tracks WHERE instr(path, '/') = 0 ORDER BY path");
  // The range covers a folder's descendants. The instr predicate selects only its immediate files.
  const otherFiles = db.prepare(`
    SELECT * FROM tracks WHERE path >= ? AND path < ? AND instr(substr(path, ?), '/') = 0 ORDER BY path
  `);
  const digest = createHash('sha256');
  digest.update(JSON.stringify([ARCHIVE_VERSION, CHUNK_SIZE, proof.verifiedAt]));
  async function writeChunk(kind, index, entries) {
    const name = `${kind}-${index}.json`;
    const json = JSON.stringify(entries);
    digest.update(name + '\n' + json + '\n');
    await writeFile(join(staging, name), json);
  }

  let entryIndex = 0;
  let publishedDirectories = 0;
  let entries = [];
  let fileCount = 0;
  let directoryIndex = [];
  const postings = new Map();
  const playable = Buffer.alloc(Math.ceil((publishedTracks + folders.length - 1) / 8));
  const formats = new Set();
  const firstPositions = new Map();
  const aliasPairs = [];
  function index(key) {
    let positions = postings.get(key);
    if (!positions) postings.set(key, positions = []);
    positions.push(entryIndex);
  }
  async function flushEntries() {
    await writeChunk('entries', Math.floor((entryIndex - 1) / CHUNK_SIZE), entries);
    entries = [];
  }

  for (const [id, folder] of folders.entries()) {
    const folderTerms = archiveTerms(folder.path);
    const folderPrefixes = archivePrefixes(folderTerms);
    const start = entryIndex;
    for (const child of children[id]) {
      // A folder emptied by the exclusions is not listed (its own span stays, empty and unreachable).
      // Folders already empty in the source stay listed.
      if (child.count <= 0 && folders[child.id].expected > 0) continue;
      publishedDirectories++;
      entries.push(child);
      entryIndex++;
      if (entries.length === CHUNK_SIZE) await flushEntries();
    }
    let directFiles = 0;
    const files = folder.path ? otherFiles.iterate(`${folder.path}/`, `${folder.path}0`,
      [...folder.path].length + 2) : rootFiles.iterate();
    for (const row of files) {
      directFiles++;
      if (excludedTrack(row)) continue;
      const filename = row.path.slice(row.path.lastIndexOf('/') + 1);
      const { name, ext } = archiveFileName(row.path);
      if (ext) {
        formats.add(ext);
        index(`f:${ext}`);
      }
      if (archivePlayableSource(row.source_url, ext)) {
        playable[Math.floor(entryIndex / 8)] |= 1 << (entryIndex % 8);
      }
      const fileTerms = archiveTerms(filename);
      const nameTerms = archiveTerms(name);
      for (const term of new Set([...folderTerms, ...fileTerms])) index(`t:${term}`);
      for (const term of new Set([...folderPrefixes, ...archivePrefixes(fileTerms)])) index(`x:${term}`);
      for (const term of nameTerms) index(`n:${term}`);
      for (const term of archivePrefixes(nameTerms)) index(`y:${term}`);
      const firstPosition = firstPositions.get(row.song_id);
      if (firstPosition === undefined) firstPositions.set(row.song_id, entryIndex);
      else aliasPairs.push(entryIndex, firstPosition);
      entries.push({
        type: 'file', id: row.song_id, path: row.path,
        size: row.size, mtime: row.mtime, position: row.position,
        sourceUrl: row.source_url === archiveSourceUrl(row.path) ? 1 : row.source_url,
      });
      entryIndex++;
      if (entries.length === CHUNK_SIZE) await flushEntries();
    }
    const descendants = children[id].reduce((count, child) => count + folders[child.id].expected, directFiles);
    if (descendants !== folder.expected) throw new Error(`The folder count changed for ${folder.path || '/'}.`);
    fileCount += directFiles;
    directoryIndex.push({ path: folder.path, start, count: entryIndex - start });
    if (directoryIndex.length === CHUNK_SIZE || id === folders.length - 1) {
      await writeChunk('folders', Math.floor(id / CHUNK_SIZE), directoryIndex);
      directoryIndex = [];
    }
  }
  if (entries.length) await flushEntries();
  if (fileCount !== proof.counts.tracks) throw new Error('The export did not account for every source track.');
  if (entryIndex - publishedDirectories !== publishedTracks) throw new Error('The published catalog has an invalid track count.');
  const shards = new Map();
  for (const [key, positions] of postings) {
    const id = archiveBucket(key);
    let bucket = shards.get(id);
    if (!bucket) shards.set(id, bucket = {});
    bucket[key] = compactPostings(positions);
  }
  if (playable.some((byte) => byte !== 0)) {
    shards.set(archiveBucket('p:yes'), { 'p:yes': playable.toString('base64') });
  }
  const buckets = [...shards.keys()].sort((a, b) => a - b);
  for (const id of buckets) await writeChunk('search', id, shards.get(id));
  if (aliasPairs.length) await writeChunk('aliases', 0, aliasPairs);
  const chunks = { entries: Math.ceil(entryIndex / CHUNK_SIZE), folders: Math.ceil(folders.length / CHUNK_SIZE) };
  await buildArchiveTitles(staging, chunks.entries);
  for (const filename of Object.values(ARCHIVE_TITLE_FILES)) {
    digest.update(filename + '\n');
    digest.update(await readFile(join(staging, filename)));
    digest.update('\n');
  }
  const search = { formats: [...formats].sort(), buckets, ranked: true, aliases: !!aliasPairs.length, titleOrder: true };
  const counts = { tracks: publishedTracks, uniqueSongIds: firstPositions.size };
  return { snapshot: digest.digest('hex').slice(0, 24), search, chunks, counts };
}

export async function exportArchive(input, output) {
  const proof = await readProof(input);
  const db = new DatabaseSync(join(input, 'catalog.sqlite'), { readOnly: true });
  let staging;
  try {
    db.exec('PRAGMA busy_timeout = 5000; BEGIN;');
    await mkdir(output, { recursive: true });
    staging = await mkdtemp(join(output, '.archive-'));
    const { snapshot, search, chunks, counts } = await writeChunks(db, proof, staging);
    const destination = join(output, snapshot);
    try {
      await rename(staging, destination);
    } catch (error) {
      // A repeated export of the same content reuses the already committed snapshot.
      if (!(await stat(destination).catch(() => undefined))?.isDirectory()) throw error;
    }
    const manifest = { schemaVersion: ARCHIVE_VERSION, snapshot, counts, chunkSize: CHUNK_SIZE, chunks, search };
    const manifestStaging = await mkdtemp(join(output, '.manifest-'));
    try {
      const temporary = join(manifestStaging, 'manifest.json');
      await writeFile(temporary, JSON.stringify(manifest) + '\n');
      await rename(temporary, join(output, 'manifest.json'));
    } finally {
      await rm(manifestStaging, { recursive: true, force: true });
    }
    return manifest;
  } finally {
    db.close();
    if (staging) await rm(staging, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({ options: {
      input: { type: 'string', default: DEFAULT_INPUT },
      out: { type: 'string', default: DEFAULT_OUTPUT },
    } });
    const output = resolve(values.out);
    const manifest = await exportArchive(resolve(values.input), output);
    console.log(JSON.stringify({ ...manifest, output }));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
