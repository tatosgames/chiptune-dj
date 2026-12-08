/**
 * Automatic deploys (Cloudflare Workers Builds, on every push to main) build from Git, which does not hold the
 * Chiptune.app snapshot (work/, about 375 MB) that `npm run catalog:pack` packages into dist/catalog/. A deploy
 * without it would delete the Browse archive from the site, because Wrangler uploads exactly what is in dist/.
 * So this step downloads the published archive and builds any missing title indexes from its entries. Wrangler
 * uploads only files whose content changed. A new source snapshot is still published with a local `npm run deploy`.
 *
 * Fails the build, leaving the live site untouched, when the published archive cannot be read in full. When the site
 * has never had an archive (no manifest at all), the app is deployed without one; Browse appears after the first local
 * `npm run deploy`.
 */
import { mkdir, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { ARCHIVE_TITLE_FILES, buildArchiveTitles } from './build-archive-titles.mjs';

const DEFAULT_SITE = 'https://chiptune-dj.risingpixel.workers.dev';
const PARALLEL = 32;
const ATTEMPTS = 4;

/** The Worker's answer for a path that is not an asset (worker/index.ts): what a site without an archive returns. */
const NOT_AN_ASSET = /Origin not allowed/;

async function get(url, { optional = false, absent = false } = {}) {
  for (let attempt = 1; ; attempt++) {
    let res;
    try {
      res = await fetch(url, { headers: { 'cache-control': 'no-cache' } });
    } catch (error) {
      if (attempt >= ATTEMPTS) throw new Error(`${url}: ${error.message}`);
      await new Promise((r) => setTimeout(r, 500 * attempt));
      continue;
    }
    if (res.status === 404 && optional) return null;
    // Only for the manifest: the Worker's own refusal means the file does not exist, not that access is blocked.
    if (res.status === 403 && absent) {
      const text = await res.text();
      if (NOT_AN_ASSET.test(text)) return null;
      throw new Error(`${url}: HTTP 403 ${text.slice(0, 80)}`);
    }
    if (res.ok) {
      const body = Buffer.from(await res.arrayBuffer());
      // A missing file can come back as the app's HTML page instead of a 404.
      if (body[0] === 0x3c) {
        if (optional) return null;
        throw new Error(`${url}: received HTML instead of archive data`);
      }
      return body;
    }
    if (attempt >= ATTEMPTS || (res.status < 500 && res.status !== 429)) throw new Error(`${url}: HTTP ${res.status}`);
    await new Promise((r) => setTimeout(r, 500 * attempt));
  }
}

/** Older manifests require probing for the last chunk. New snapshots declare their exact length. */
async function downloadSeries(base, out, prefix, save, length) {
  let count = 0;
  const legacy = length === undefined;
  for (let start = 0; legacy || start < length; start += PARALLEL) {
    const ids = Array.from({ length: legacy ? PARALLEL : Math.min(PARALLEL, length - start) }, (_, i) => start + i);
    const bodies = await Promise.all(ids.map((id) => get(`${base}${prefix}-${id}.json`, { optional: legacy, absent: legacy })));
    for (let i = 0; i < ids.length; i++) {
      if (!bodies[i]) return count;
      await save(join(out, `${prefix}-${ids[i]}.json`), bodies[i]);
      count++;
    }
  }
  return count;
}

export async function fetchPublishedArchive(site, dist) {
  const root = `${site.replace(/\/$/, '')}/catalog/chiptune-app/`;
  const manifestBody = await get(`${root}manifest.json`, { optional: true, absent: true });
  if (!manifestBody) return { snapshot: null };
  const manifest = JSON.parse(manifestBody.toString('utf8'));
  if (![1, 2].includes(manifest.schemaVersion) || !/^[0-9a-f]{24}$/.test(manifest.snapshot)) throw new Error('Unexpected archive manifest');
  const chunks = manifest.chunks;
  if ((manifest.schemaVersion === 2 || chunks !== undefined) &&
      ![chunks?.entries, chunks?.folders].every((n) => Number.isSafeInteger(n) && n > 0)) {
    throw new Error('Unexpected archive chunk counts');
  }
  const out = join(dist, 'catalog', 'chiptune-app', manifest.snapshot);
  const base = `${root}${manifest.snapshot}/`;
  let bytes = 0;
  const save = async (file, body) => {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, body);
    bytes += body.length;
  };
  const entries = await downloadSeries(base, out, 'entries', save, chunks?.entries);
  const folders = await downloadSeries(base, out, 'folders', save, chunks?.folders);
  const buckets = manifest.search?.buckets ?? [];
  for (let i = 0; i < buckets.length; i += PARALLEL) {
    const ids = buckets.slice(i, i + PARALLEL);
    const bodies = await Promise.all(ids.map((id) => get(`${base}search-${id}.json`)));
    for (let k = 0; k < ids.length; k++) await save(join(out, `search-${ids[k]}.json`), bodies[k]);
  }
  if (manifest.search?.aliases) await save(join(out, 'aliases-0.json'), await get(`${base}aliases-0.json`));
  // The entries hold every track and folder: an archive with fewer is not complete.
  const minEntries = Math.ceil((manifest.counts?.tracks ?? 1) / (manifest.chunkSize ?? 256));
  if (entries < minEntries || folders < 1) throw new Error(`Incomplete archive: ${entries} entry chunks, ${folders} folder chunks`);
  const titleFiles = Object.values(ARCHIVE_TITLE_FILES);
  let manifestChanged = !chunks;
  if (!chunks) manifest.chunks = { entries, folders };
  if (manifest.search?.titleOrder) {
    const bodies = await Promise.all(titleFiles.map((name) => get(`${base}${name}`)));
    for (const [i, name] of titleFiles.entries()) await save(join(out, name), bodies[i]);
  } else if (manifest.search) {
    await buildArchiveTitles(out, entries);
    for (const name of titleFiles) bytes += (await stat(join(out, name))).size;
    manifest.search.titleOrder = true;
    manifestChanged = true;
  }
  const publishedManifest = manifestChanged ? Buffer.from(JSON.stringify(manifest) + '\n') : manifestBody;
  await save(join(dist, 'catalog', 'chiptune-app', 'manifest.json'), publishedManifest);
  return { snapshot: manifest.snapshot, entries, folders, search: buckets.length, bytes };
}

if (import.meta.main) {
  const { values } = parseArgs({ options: {
    site: { type: 'string', default: process.env.PUBLISHED_SITE ?? DEFAULT_SITE },
    dist: { type: 'string', default: 'dist' },
  } });
  try {
    const result = await fetchPublishedArchive(values.site, values.dist);
    if (!result.snapshot) console.warn('No Browse archive is published yet: deploying the app without it. Run npm run deploy locally to publish one.');
    console.log(JSON.stringify(result));
  } catch (error) {
    console.error(`The published Browse archive could not be copied, so nothing is deployed: ${error.message}`);
    process.exit(1);
  }
}
