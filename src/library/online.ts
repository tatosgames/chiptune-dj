import { chiptunePage, type CollectionTrack } from './collection';
import { titleFromFile } from './library';

interface SearchItem {
  id: string;
  name: string;
  file: string;
  ext: string;
  ticket?: string;
}

export class OnlineLibrary {
  private readonly base = (import.meta.env.VITE_LIBRARY_WORKER_URL as string | undefined)?.trim().replace(/\/+$/, '');

  get available(): boolean { return !!this.base; }

  async search(query: string, signal?: AbortSignal): Promise<{ items: CollectionTrack[]; total: number }> {
    const url = this.url('search', 'q', query);
    const response = await fetch(url, { signal });
    if (!response.ok) throw new Error(response.status === 429
      ? 'Troppe richieste. Riprova tra poco.' : 'La ricerca su Chiptune.app non è disponibile.');
    const data = await response.json() as { items: SearchItem[]; total: number };
    const items = new Map<string, CollectionTrack>();
    for (const item of data.items) {
      if (!/^[a-z0-9_-]+$/i.test(item.id) || typeof item.file !== 'string' || typeof item.name !== 'string') continue;
      const id = `chiptune:${item.id}`;
      const parts = item.file.split('/');
      const [platform, game] = identify(parts);
      if (!items.has(id)) items.set(id, {
        id, name: titleFromFile(item.name), ext: item.ext, platform, game, description: item.file,
        playable: !!item.ticket, source: 'online', ticket: item.ticket, page: chiptunePage(item.id),
      });
    }
    return { items: [...items.values()], total: data.total };
  }

  async download(track: CollectionTrack): Promise<ArrayBuffer> {
    if (track.ticket) {
      const response = await fetch(this.url('audio', 'ticket', track.ticket));
      if (response.ok) return response.arrayBuffer();
      if (response.status !== 401 && response.status !== 403 && response.status !== 410) {
        throw new Error('Il file non è disponibile. Apri il brano su Chiptune.app.');
      }
    }
    const refreshed = (await this.search(track.name.slice(0, 100))).items.find((item) => item.id === track.id);
    if (!refreshed?.ticket) throw new Error('File non disponibile per l’importazione da Chiptune.app.');
    const response = await fetch(this.url('audio', 'ticket', refreshed.ticket));
    if (!response.ok) throw new Error('Il file non è disponibile. Apri il brano su Chiptune.app.');
    return response.arrayBuffer();
  }

  private url(path: string, key: string, value: string): string {
    if (!this.base) throw new Error('La ricerca online non è configurata.');
    const url = new URL(`${this.base}/${path}`);
    url.searchParams.set(key, value);
    return url.href;
  }
}

function identify(parts: string[]): [string | undefined, string | undefined] {
  const full = parts.slice(0, -1).join(' ');
  const game = parts.length > 2 ? parts.at(-2) : undefined;
  const platforms: [RegExp, string][] = [
    [/Nintendo 64|N64/i, 'N64'], [/SNES|Super Nintendo|Super Famicom/i, 'SNS'],
    [/Game Boy/i, 'GBY'], [/Genesis|Mega Drive/i, 'GEN'], [/PlayStation/i, 'PSX'],
    [/\bArcade\b/i, 'ARC'], [/\bDOS\b/i, 'DOS'], [/\bWindows\b/i, 'WIN'],
    [/^Nintendo(?: \(NSFE\))?(?: |$)/i, 'NES'], [/\bSega CD\b/i, 'SCD'],
  ];
  return [platforms.find(([pattern]) => pattern.test(full))?.[1], game];
}
