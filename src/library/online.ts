import { AppError } from '../errors';
import { namesCompanions } from '../formats/registry';
import { chiptunePage, type CollectionTrack } from './collection';
import { titleFromFile } from './library';
import { companionReferences, resolveCompanions } from './psf-companions';

interface SearchItem {
  id: string;
  name: string;
  file: string;
  ext: string;
  ticket?: string;
}

const RECENT_AUDIO_LIMIT = 8;
const RECENT_AUDIO_BYTES = 16 * 1024 * 1024;

function checkRateLimit(response: Response): void {
  if (response.status !== 429) return;
  const header = response.headers.get('Retry-After');
  const milliseconds = header && /^\d+$/.test(header)
    ? Number(header) * 1000 : header ? Date.parse(header) - Date.now() : NaN;
  const retryAfterMs = Number.isFinite(milliseconds) ? Math.max(1000, milliseconds) : 60_000;
  throw new AppError('NETWORK_FAILED', 'Too many requests; try again shortly', {
    details: { status: 429, retryAfterMs },
  });
}

function audioDownloadError(status: number): AppError {
  const message = status === 413 ? 'This audio file exceeds the 8 MiB download limit.'
    : 'This file is not available; open the track on Chiptune.app';
  return new AppError('NETWORK_FAILED', message, { details: { status } });
}

export class OnlineLibrary {
  private readonly base = (import.meta.env.VITE_LIBRARY_WORKER_URL as string | undefined)?.trim().replace(/\/+$/, '');
  private readonly recentAudio = new Map<string, ArrayBuffer>();
  private readonly pendingAudio = new Map<string, Promise<ArrayBuffer>>();
  private recentAudioBytes = 0;
  /** Last working ticket per track: companion files are requested with it. */
  private readonly tickets = new Map<string, string>();
  private readonly pendingCompanions = new Map<string, Promise<Record<string, ArrayBuffer>>>();

  get available(): boolean { return !!this.base; }

  async search(query: string, signal?: AbortSignal): Promise<{ items: CollectionTrack[]; total: number }> {
    const url = this.url('search', 'q', query);
    const response = await fetch(url, { signal });
    checkRateLimit(response);
    if (!response.ok) {
      throw new AppError('NETWORK_FAILED', 'Chiptune.app search is not available', { details: { url, status: response.status } });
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
    const key = JSON.stringify([track.id, track.description, track.ext.toUpperCase(),
      track.description ? undefined : track.ticket ?? track.name]);
    const cached = this.recentAudio.get(key);
    if (cached) {
      this.recentAudio.delete(key);
      this.recentAudio.set(key, cached);
      return cached.slice(0);
    }

    let pending = this.pendingAudio.get(key);
    if (!pending) {
      pending = this.fetchAudio(track).then((data) => {
        this.rememberAudio(key, data);
        return data;
      }).finally(() => this.pendingAudio.delete(key));
      this.pendingAudio.set(key, pending);
    }
    // The preview mixer transfers ownership of its buffer to the AudioWorklet.
    return (await pending).slice(0);
  }

  private rememberAudio(key: string, data: ArrayBuffer): void {
    if (data.byteLength > RECENT_AUDIO_BYTES) return;
    this.recentAudio.set(key, data);
    this.recentAudioBytes += data.byteLength;
    for (const [oldest, buffer] of this.recentAudio) {
      if (this.recentAudio.size <= RECENT_AUDIO_LIMIT && this.recentAudioBytes <= RECENT_AUDIO_BYTES) break;
      this.recentAudio.delete(oldest);
      this.recentAudioBytes -= buffer.byteLength;
    }
  }

  /** Whether a track needs files from its folder besides itself (PSF libraries, an MDX PDX bank). */
  hasCompanions(track: CollectionTrack): boolean {
    return namesCompanions(track.ext);
  }

  /** Companion files of an online track, fetched from the track's folder through the Worker. */
  async companions(track: CollectionTrack): Promise<Record<string, ArrayBuffer>> {
    if (!this.hasCompanions(track)) return {};
    let pending = this.pendingCompanions.get(track.id);
    if (!pending) {
      pending = (async () => {
        const data = await this.download(track);
        if (!companionReferences(data).names.length) return {};
        let ticket = this.tickets.get(track.id) ?? track.ticket ?? await this.refreshTicket(track);
        if (!ticket) throw new AppError('NETWORK_FAILED', 'This file cannot be imported from Chiptune.app');
        return resolveCompanions(data, async (path) => {
          const request = () => {
            const url = new URL(this.url('companion', 'ticket', ticket!));
            url.searchParams.set('name', path);
            return fetch(url).then((response) => {
              checkRateLimit(response);
              return response;
            });
          };
          let response = await request();
          if (response.status === 410 || response.status === 400) {
            ticket = await this.refreshTicket(track);
            if (!ticket) throw new AppError('NETWORK_FAILED', 'This file cannot be imported from Chiptune.app');
            this.tickets.set(track.id, ticket);
            response = await request();
          }
          if (response.status === 404) return undefined;
          if (!response.ok) {
            throw new AppError('NETWORK_FAILED', 'A file this track needs is not available', {
              details: { path, status: response.status },
            });
          }
          return response.arrayBuffer();
        });
      })();
      this.pendingCompanions.set(track.id, pending);
      pending.catch(() => this.pendingCompanions.delete(track.id));
      while (this.pendingCompanions.size > RECENT_AUDIO_LIMIT) this.pendingCompanions.delete(this.pendingCompanions.keys().next().value!);
    }
    // Buffers move to the AudioWorklet on load, so every caller gets copies.
    return Object.fromEntries(Object.entries(await pending).map(([path, bytes]) => [path, bytes.slice(0)]));
  }

  private async fetchAudio(track: CollectionTrack): Promise<ArrayBuffer> {
    if (track.ticket) {
      const response = await fetch(this.url('audio', 'ticket', track.ticket));
      checkRateLimit(response);
      if (response.ok) {
        this.tickets.set(track.id, track.ticket);
        return response.arrayBuffer();
      }
      if (response.status !== 401 && response.status !== 403 && response.status !== 410) {
        throw audioDownloadError(response.status);
      }
    }
    const ticket = await this.refreshTicket(track);
    if (!ticket) throw new AppError('NETWORK_FAILED', 'This file cannot be imported from Chiptune.app');
    const response = await fetch(this.url('audio', 'ticket', ticket));
    checkRateLimit(response);
    if (!response.ok) throw audioDownloadError(response.status);
    this.tickets.set(track.id, ticket);
    return response.arrayBuffer();
  }

  private async refreshTicket(track: CollectionTrack): Promise<string | undefined> {
    if (track.description && track.id.startsWith('chiptune:')) {
      const url = new URL(this.url('track', 'id', track.id.slice(9)));
      url.searchParams.set('path', track.description);
      const response = await fetch(url);
      checkRateLimit(response);
      if (response.ok) return ((await response.json()) as SearchItem).ticket;
      if (response.status !== 404) {
        const message = response.status === 413 ? 'The track or its catalog folder exceeds the size limit.'
          : response.status === 422 ? 'The source lists this audio file as empty.'
          : 'Chiptune.app track lookup is not available';
        throw new AppError('NETWORK_FAILED', message, {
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
