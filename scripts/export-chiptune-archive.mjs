import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';

const CHUNK_SIZE = 256;
const SCHEMA_VERSION = 1;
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
  for (const [id, folder] of folders.entries()) {
    if (folder.scanned !== 1) throw new Error(`The catalog has an unscanned folder: ${folder.path}`);
    if (id === 0) continue;
    const parent = folder.path.slice(0, Math.max(0, folder.path.lastIndexOf('/')));
    const parentId = folderIds.get(parent);
    if (parentId === undefined) throw new Error(`The catalog folder has no parent: ${folder.path}`);
    children[parentId].push({
      type: 'directory', id, name: folder.path.slice(parent.length ? parent.length + 1 : 0), count: folder.expected,
    });
  }
  return { folders, children };
}

async function writeChunks(db, proof, staging) {
  const { folders, children } = readFolders(db, proof);
  const rootFiles = db.prepare("SELECT * FROM tracks WHERE instr(path, '/') = 0 ORDER BY path");
  // The range covers a folder's descendants. The instr predicate selects only its immediate files.
  const otherFiles = db.prepare(`
    SELECT * FROM tracks WHERE path >= ? AND path < ? AND instr(substr(path, ?), '/') = 0 ORDER BY path
  `);
  const digest = createHash('sha256');
  digest.update(JSON.stringify([SCHEMA_VERSION, CHUNK_SIZE, proof.verifiedAt]));
  async function writeChunk(kind, index, entries) {
    const name = `${kind}-${index}.json`;
    const json = JSON.stringify(entries);
    digest.update(name + '\n' + json + '\n');
    await writeFile(join(staging, name), json);
  }

  let entryIndex = 0;
  let entries = [];
  let fileCount = 0;
  let directoryIndex = [];
  async function flushEntries() {
    await writeChunk('entries', Math.floor((entryIndex - 1) / CHUNK_SIZE), entries);
    entries = [];
  }

  for (const [id, folder] of folders.entries()) {
    const start = entryIndex;
    for (const child of children[id]) {
      entries.push(child);
      entryIndex++;
      if (entries.length === CHUNK_SIZE) await flushEntries();
    }
    const filesStart = entryIndex;
    const files = folder.path ? otherFiles.iterate(`${folder.path}/`, `${folder.path}0`,
      [...folder.path].length + 2) : rootFiles.iterate();
    for (const row of files) {
      const filename = row.path.slice(row.path.lastIndexOf('/') + 1);
      const extension = extname(filename);
      entries.push({
        type: 'file', id: row.song_id, path: row.path,
        name: filename.slice(0, filename.length - extension.length), ext: extension.slice(1).toLowerCase(),
        size: row.size, mtime: row.mtime, position: row.position, sourceUrl: row.source_url,
      });
      entryIndex++;
      if (entries.length === CHUNK_SIZE) await flushEntries();
    }
    const directFiles = entryIndex - filesStart;
    const descendants = children[id].reduce((count, child) => count + child.count, directFiles);
    if (descendants !== folder.expected) throw new Error(`The folder count changed for ${folder.path || '/'}.`);
    fileCount += directFiles;
    directoryIndex.push({ path: folder.path, start, count: entryIndex - start });
    if (directoryIndex.length === CHUNK_SIZE || id === folders.length - 1) {
      await writeChunk('folders', Math.floor(id / CHUNK_SIZE), directoryIndex);
      directoryIndex = [];
    }
  }
  if (entries.length) await flushEntries();
  if (fileCount !== proof.counts.tracks) throw new Error('The export did not include every catalog track.');
  return digest.digest('hex').slice(0, 24);
}

export async function exportArchive(input, output) {
  const proof = await readProof(input);
  const db = new DatabaseSync(join(input, 'catalog.sqlite'), { readOnly: true });
  let staging;
  try {
    db.exec('PRAGMA busy_timeout = 5000; BEGIN;');
    await mkdir(output, { recursive: true });
    staging = await mkdtemp(join(output, '.archive-'));
    const snapshot = await writeChunks(db, proof, staging);
    const destination = join(output, snapshot);
    try {
      await rename(staging, destination);
    } catch (error) {
      // A repeated export of the same content reuses the already committed snapshot.
      if (!(await stat(destination).catch(() => undefined))?.isDirectory()) throw error;
    }
    const manifest = { schemaVersion: SCHEMA_VERSION, snapshot, counts: proof.counts, chunkSize: CHUNK_SIZE };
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
