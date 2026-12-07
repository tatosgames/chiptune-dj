import { createWriteStream } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';

const ORIGIN = 'https://chiptune.app';
const DEFAULT_OUTPUT = 'work/chiptune-app-catalog';
const SCHEMA_VERSION = 1;
const HELP = `
Usage: node scripts/import-chiptune-catalog.mjs [options]

  --out DIRECTORY       Checkpoint and export directory (default: ${DEFAULT_OUTPUT})
  --path PATH           Optional catalog subtree (default: the entire catalog)
  --interval-ms N       Minimum time between all request starts (default: 200)
  --concurrency N       Maximum simultaneous directory requests (default: 4)
  --max-directories N   Stop after fetching N directories; rerun to resume
  --status              Read the checkpoint without making any network requests
  --help                Show this help

Outputs catalog.sqlite (resumable checkpoint), catalog.json and verified.json.
Only catalog data is fetched. No audio files are downloaded.
`.trim();

function integer(value, option, minimum) {
  const parsed = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(parsed) || parsed < minimum) {
    throw new Error(`${option} must be an integer of at least ${minimum}.`);
  }
  return parsed;
}

function pathIsValid(value) {
  return typeof value === 'string' && value.split('/').every(
    (part) => part.length > 0 && part !== '.' && part !== '..' && !/[\\\u0000]/.test(part),
  );
}

function normalizePath(value) {
  const path = value.replace(/^\/+|\/+$/g, '');
  if (path && !pathIsValid(path)) throw new Error('Invalid catalog path.');
  return path;
}

function createApi(fetcher, interval) {
  let nextRequestAt = 0;
  return async function api(endpoint, path) {
    const url = new URL(`/api/${endpoint}`, ORIGIN);
    if (path !== undefined) url.searchParams.set('path', path);
    for (let attempt = 0; ; attempt++) {
      for (let wait; (wait = nextRequestAt - Date.now()) > 0;) await sleep(wait);
      nextRequestAt = Date.now() + interval;
      let response;
      try {
        response = await fetcher(url, {
          headers: { Accept: 'application/json', 'User-Agent': 'ChiptuneDJ-CatalogImport/1.0' },
          redirect: 'error',
          signal: AbortSignal.timeout(30_000),
        });
      } catch (error) {
        if (attempt === 4) throw new Error(`Request failed for ${url.pathname} (${path ?? 'totals'}).`, { cause: error });
      }
      if (response?.ok) return response.json();
      const status = response?.status;
      const retryAfter = response?.headers.get('Retry-After');
      const retryMs = !retryAfter ? 0 : /^\d+$/.test(retryAfter)
        ? Number(retryAfter) * 1000 : (Date.parse(retryAfter) - Date.now()) || 0;
      if (!status || status === 429 || status >= 500) {
        nextRequestAt = Math.max(nextRequestAt, Date.now() + Math.max(retryMs, 1000 * 2 ** attempt));
      }
      if (response) await response.body?.cancel();
      if (attempt === 4 || (status && status !== 429 && status < 500)) {
        throw new Error(`HTTP ${status ?? 'connection error'} for ${url.pathname} (${path ?? 'totals'}).`);
      }
    }
  };
}

function totals(value) {
  const { total, unique } = value ?? {};
  if (!Number.isSafeInteger(total) || !Number.isSafeInteger(unique) || unique < 1 || unique > total) {
    throw new Error('Unexpected counts from Chiptune.app.');
  }
  return { total, unique };
}

function childEntries(value, parent) {
  if (!Array.isArray(value)) throw new Error(`Expected a directory listing for "${parent}".`);
  const prefix = parent ? `${parent}/` : '';
  const seen = new Set();
  for (const entry of value) {
    const path = entry?.path;
    if (!pathIsValid(path) || !path.startsWith(prefix) ||
        path.slice(prefix.length).includes('/') || seen.has(path)) {
      throw new Error(`Invalid or duplicate child entry in "${parent}".`);
    }
    seen.add(path);
    if (entry.type === 'directory' && Number.isSafeInteger(entry.count) && entry.count >= 0) continue;
    if (entry.type === 'file' && typeof entry.songId === 'string' && entry.songId) continue;
    throw new Error(`Unrecognized catalog entry: "${path}".`);
  }
  return value;
}

function initialize(db) {
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
  const { user_version: version } = db.prepare('PRAGMA user_version').get();
  if (version === SCHEMA_VERSION) return;
  if (version !== 0 || db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table'").get().n) {
    throw new Error('This SQLite file is not a compatible catalog checkpoint.');
  }
  db.exec(`
    CREATE TABLE scan (
      scope TEXT NOT NULL, started_at TEXT NOT NULL,
      expected_tracks INTEGER NOT NULL, expected_unique INTEGER
    );
    CREATE TABLE directories (
      path TEXT PRIMARY KEY, expected INTEGER NOT NULL, scanned INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX pending_directories ON directories(path) WHERE scanned = 0;
    CREATE TABLE tracks (
      path TEXT PRIMARY KEY, song_id TEXT NOT NULL, size INTEGER, mtime REAL,
      position INTEGER, source_url TEXT
    );
    CREATE INDEX tracks_by_song_id ON tracks(song_id);
    PRAGMA user_version = ${SCHEMA_VERSION};
  `);
}

function transaction(db, work) {
  db.exec('BEGIN IMMEDIATE');
  try {
    work();
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function progress(db, scan) {
  const { tracks } = db.prepare('SELECT COUNT(*) AS tracks FROM tracks').get();
  const { directories, scanned } = db.prepare(
    'SELECT COUNT(*) AS directories, COALESCE(SUM(scanned), 0) AS scanned FROM directories',
  ).get();
  return { scope: scan.scope, tracks, expectedTracks: scan.expected_tracks, directories, scanned, pending: directories - scanned };
}

async function seed(db, api, scope) {
  let expectedTracks;
  let expectedUnique = null;
  if (!scope) {
    ({ total: expectedTracks, unique: expectedUnique } = totals(await api('total')));
  } else {
    const parent = scope.includes('/') ? scope.slice(0, scope.lastIndexOf('/')) : '';
    const listing = childEntries(await api('browse', parent), parent);
    const entry = listing.find((item) => item.path === scope && item.type === 'directory');
    if (!entry) throw new Error(`Catalog directory not found: "${scope}".`);
    expectedTracks = entry.count;
  }
  transaction(db, () => {
    if (db.prepare('SELECT 1 FROM scan').get()) return;
    db.prepare('INSERT INTO scan VALUES (?, ?, ?, ?)').run(scope, new Date().toISOString(), expectedTracks, expectedUnique);
    db.prepare('INSERT INTO directories (path, expected) VALUES (?, ?)').run(scope, expectedTracks);
  });
  return db.prepare('SELECT * FROM scan').get();
}

function saveDirectory(db, directory, entries) {
  const count = entries.reduce((sum, entry) => sum + (entry.type === 'directory' ? entry.count : 1), 0);
  if (count !== directory.expected) {
    throw new Error(`Count mismatch in "${directory.path || '/'}": expected ${directory.expected}, got ${count}. The checkpoint was kept; retry later or start a fresh snapshot in another directory.`);
  }
  const addDir = db.prepare('INSERT INTO directories (path, expected) VALUES (?, ?)');
  const addTrack = db.prepare('INSERT INTO tracks VALUES (?, ?, ?, ?, ?, ?)');
  transaction(db, () => {
    const result = db.prepare('UPDATE directories SET scanned = 1 WHERE path = ? AND scanned = 0').run(directory.path);
    if (!result.changes) return;
    for (const entry of entries) {
      if (entry.type === 'directory') addDir.run(entry.path, entry.count);
      else addTrack.run(entry.path, entry.songId, entry.size ?? null, entry.mtime ?? null, entry.idx ?? null, entry.href ?? null);
    }
  });
}

async function exportCatalog(db, output, scan, unique) {
  const location = join(output, 'catalog.json');
  const temporary = `${location}.${process.pid}.tmp`;
  const proof = join(output, 'verified.json');
  const temporaryProof = `${proof}.${process.pid}.tmp`;
  const summary = {
    schema: 'chiptune-app.catalog',
    schemaVersion: SCHEMA_VERSION,
    source: ORIGIN,
    scope: scan.scope || null,
    startedAt: scan.started_at,
    verifiedAt: new Date().toISOString(),
    counts: { tracks: scan.expected_tracks, uniqueSongIds: unique },
  };
  function* json() {
    yield `${JSON.stringify(summary, null, 2).slice(0, -2)},\n  "tracks": [\n`;
    let first = true;
    for (const row of db.prepare('SELECT * FROM tracks ORDER BY path').iterate()) {
      const filename = row.path.slice(row.path.lastIndexOf('/') + 1);
      const extension = extname(filename);
      yield `${first ? '' : ',\n'}    ${JSON.stringify({
        id: row.song_id,
        path: row.path,
        name: extension ? filename.slice(0, -extension.length) : filename,
        ext: extension.slice(1).toLowerCase(),
        collection: row.path.split('/')[0],
        size: row.size,
        mtime: row.mtime,
        position: row.position,
        page: `${ORIGIN}/?play=${encodeURIComponent(row.song_id)}`,
        sourceUrl: row.source_url,
      })}`;
      first = false;
    }
    yield '\n  ]\n}\n';
  }
  try {
    await pipeline(Readable.from(json()), createWriteStream(temporary, { flags: 'wx' }));
    await rename(temporary, location);
    await writeFile(temporaryProof, `${JSON.stringify(summary, null, 2)}\n`, { flag: 'wx' });
    await rename(temporaryProof, proof);
  } finally {
    await rm(temporary, { force: true });
    await rm(temporaryProof, { force: true });
  }
  return location;
}

export async function run(args, { fetcher = fetch, log = console.log } = {}) {
  const { values } = parseArgs({ args, options: {
    out: { type: 'string', default: DEFAULT_OUTPUT },
    path: { type: 'string' },
    'interval-ms': { type: 'string', default: '200' },
    concurrency: { type: 'string', default: '4' },
    'max-directories': { type: 'string' },
    status: { type: 'boolean' },
    help: { type: 'boolean' },
  } });
  if (values.help) return log(HELP);
  const output = resolve(values.out);
  const interval = integer(values['interval-ms'], '--interval-ms', 0);
  const concurrency = integer(values.concurrency, '--concurrency', 1);
  const max = values['max-directories'] === undefined ? Infinity : integer(values['max-directories'], '--max-directories', 1);
  if (!values.status) await mkdir(output, { recursive: true });
  const db = new DatabaseSync(join(output, 'catalog.sqlite'), { readOnly: !!values.status });
  try {
    if (values.status) {
      const scan = db.prepare('SELECT * FROM scan').get();
      if (!scan) throw new Error('No catalog scan has been started.');
      return log(JSON.stringify(progress(db, scan)));
    }
    initialize(db);
    const api = createApi(fetcher, interval);
    const previous = db.prepare('SELECT * FROM scan').get();
    const scope = values.path === undefined ? (previous?.scope ?? '') : normalizePath(values.path);
    const scan = previous ?? await seed(db, api, scope);
    if (scan.scope !== scope) throw new Error('The checkpoint is for a different scope. Use another --out directory.');
    log(JSON.stringify(progress(db, scan)));
    const next = db.prepare('SELECT path, expected FROM directories WHERE scanned = 0 ORDER BY path LIMIT ?');
    let processed = 0;
    while (processed < max) {
      const batch = next.all(Math.min(concurrency, max - processed));
      if (!batch.length) break;
      const results = await Promise.allSettled(batch.map(async (directory) => {
        saveDirectory(db, directory, childEntries(await api('browse', directory.path), directory.path));
        if (++processed % 250 === 0) log(JSON.stringify(progress(db, scan)));
      }));
      const failure = results.find((result) => result.status === 'rejected');
      if (failure) throw failure.reason;
    }
    const current = progress(db, scan);
    if (current.pending) {
      log(JSON.stringify({ ...current, complete: false }));
      return;
    }
    const { unique } = db.prepare('SELECT COUNT(DISTINCT song_id) AS "unique" FROM tracks').get();
    if (current.tracks !== scan.expected_tracks || (scan.expected_unique !== null && unique !== scan.expected_unique)) {
      throw new Error(`Export count mismatch: ${current.tracks} tracks and ${unique} unique IDs.`);
    }
    if (!scope) {
      const final = totals(await api('total'));
      if (final.total !== current.tracks || final.unique !== unique) {
        throw new Error('The upstream totals changed during the scan. Use a new --out directory for a fresh snapshot.');
      }
    }
    const file = await exportCatalog(db, output, scan, unique);
    log(JSON.stringify({ ...current, unique, complete: true, file }));
  } finally {
    db.close();
  }
}

if (import.meta.main) {
  run(process.argv.slice(2)).catch((error) => {
    console.error(`${error.message}\nAny committed progress remains in catalog.sqlite.`);
    process.exitCode = 1;
  });
}
