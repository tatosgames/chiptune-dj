import { AppError } from '../errors';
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
    if (!response.ok) {
      throw new AppError('NETWORK_FAILED', response.status === 429
        ? 'Too many requests; try again shortly' : 'Chiptune.app search is not available', { details: { url, status: response.status } });
    }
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
        throw new AppError('NETWORK_FAILED', 'This file is not available; open the track on Chiptune.app');
      }
    }
    const ticket = await this.refreshTicket(track);
    if (!ticket) throw new AppError('NETWORK_FAILED', 'This file cannot be imported from Chiptune.app');
    const response = await fetch(this.url('audio', 'ticket', ticket));
    if (!response.ok) throw new AppError('NETWORK_FAILED', 'This file is not available; open the track on Chiptune.app', { details: { status: response.status } });
    return response.arrayBuffer();
  }

  private async refreshTicket(track: CollectionTrack): Promise<string | undefined> {
    if (track.description && track.id.startsWith('chiptune:')) {
      const url = new URL(this.url('track', 'id', track.id.slice(9)));
      url.searchParams.set('path', track.description);
      const response = await fetch(url);
      if (response.ok) return ((await response.json()) as SearchItem).ticket;
      if (response.status !== 404) {
        throw new AppError('NETWORK_FAILED', response.status === 429
          ? 'Too many requests; try again shortly' : 'Chiptune.app track lookup is not available', {
          details: { status: response.status },
        });
      }
    }
    return (await this.search(track.name.slice(0, 100))).items.find((item) => item.id === track.id)?.ticket;
  }

  private url(path: string, key: string, value: string): string {
    if (!this.base) throw new AppError('NETWORK_FAILED', 'Online search is not configured');
    const url = new URL(`${this.base}/${path}`, window.location.origin);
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
