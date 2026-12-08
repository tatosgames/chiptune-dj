import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { archiveFileName, archiveTitlePrefix, archiveTrackTitle } from '../src/library/archive-index.mjs';

export const ARCHIVE_TITLE_FILES = {
  order: 'title-order-v1.json',
  prefixes: 'title-prefixes-v1.json',
};

const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base', ignorePunctuation: true });

export async function buildArchiveTitles(directory, entriesChunkCount) {
  const titles = [];
  const confirmedPrefixes = [];
  let folder;
  let tracks = [];
  let position = 0;

  function finishFolder() {
    const plain = new Set();
    const compact = new Map();
    const split = new Map();
    for (const { prefix } of tracks) {
      if (prefix?.kind === 'plain') plain.add(prefix.number);
      if (prefix?.kind === 'compact') {
        const numbers = compact.get(prefix.separator) ?? new Set();
        numbers.add(prefix.number);
        compact.set(prefix.separator, numbers);
      }
      if (prefix?.kind === 'split') {
        const suffixes = split.get(prefix.number) ?? new Set();
        suffixes.add(prefix.suffix);
        split.set(prefix.number, suffixes);
      }
    }
    // Paired parts such as 000a/000b also count toward the folder's normal sequence.
    const paired = new Set([...split].filter(([, suffixes]) => suffixes.has('a') && suffixes.has('b'))
      .map(([number]) => number));
    for (const number of paired) plain.add(number);
    const first = plain.has(0) ? 0 : 1;
    let end = first;
    while (plain.has(end)) end++;

    for (const track of tracks) {
      const { prefix } = track;
      let strip = false;
      if (prefix?.kind === 'plain') strip = end - first >= 2 && prefix.number >= first && prefix.number < end;
      if (prefix?.kind === 'split') strip = paired.has(prefix.number) ||
        (paired.size > 0 && prefix.suffix === 'a' && prefix.number >= first && prefix.number < end);
      // Zero padding and a repeated separator identify partial track lists with gaps.
      if (prefix?.kind === 'compact') strip = compact.get(prefix.separator).size >= 2;
      if (strip) confirmedPrefixes.push(track.position);
      const { name: title } = archiveTrackTitle(track.name, track.path, strip);
      const key = title.replace(/^[\p{P}\p{S}\s]+/u, '') || title;
      titles.push({ position: track.position, key });
    }
    tracks = [];
  }

  for (let offset = 0; offset < entriesChunkCount; offset += 16) {
    const chunks = await Promise.all(Array.from({ length: Math.min(16, entriesChunkCount - offset) },
      async (_, index) => JSON.parse(await readFile(join(directory, `entries-${offset + index}.json`), 'utf8'))));
    for (const entries of chunks) {
      for (const entry of entries) {
        const index = position++;
        if (entry.type !== 'file') continue;
        const parent = entry.path.slice(0, Math.max(0, entry.path.lastIndexOf('/')));
        if (parent !== folder) {
          finishFolder();
          folder = parent;
        }
        const name = entry.name ?? archiveFileName(entry.path).name;
        tracks.push({ position: index, name, path: entry.path, prefix: archiveTitlePrefix(name) });
      }
    }
  }
  finishFolder();

  titles.sort((a, b) => collator.compare(a.key, b.key) || a.position - b.position);
  const order = Buffer.alloc(position * 4);
  for (const [rank, entry] of titles.entries()) order.writeUInt32LE(rank, entry.position * 4);
  const prefixes = Buffer.alloc(Math.ceil(position / 8));
  for (const index of confirmedPrefixes) prefixes[Math.floor(index / 8)] |= 1 << (index % 8);

  await Promise.all([
    writeFile(join(directory, ARCHIVE_TITLE_FILES.order), JSON.stringify(order.toString('base64'))),
    writeFile(join(directory, ARCHIVE_TITLE_FILES.prefixes), JSON.stringify(prefixes.toString('base64'))),
  ]);
}
