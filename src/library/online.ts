import { AppError } from '../errors';
import { hiddenOnline, namesCompanions } from '../formats/registry';
import { ByteLru, type SharedByteBudget } from './byte-lru';
import type { TrackAudio } from '../audio/track-audio';
import { chiptunePage, type CollectionTrack } from './collection';
import { titleFromFile } from './library';
import { resolveCompanions } from './psf-companions';

interface SearchItem {
  id: string;
  name: string;
  file: string;
  ext: string;
  ticket?: string;
}

const RECENT_AUDIO_LIMIT = 8;
const RECENT_AUDIO_BYTES = 16 * 1024 * 1024;
const COMPANION_LIMIT = 16;
const COMPANION_BYTES = 16 * 1024 * 1024;
const DEFAULT_BACKGROUND_INTERVAL_MS = 2400;
const MAX_RATE_LIMIT_RETRIES = 4;

type RequestGroup = 'lookup' | 'audio';
type Priority = 'playback' | 'background';
export interface OnlineDownloadOptions {
  priority(): Priority | undefined;
  waiting?(until: number, group: RequestGroup): void;
}

interface OnlineOptions {
  base?: string;
  fetcher?: typeof fetch;
  backgroundIntervalMs?: number;
  cacheBudget?: SharedByteBudget;
}

type Consumers = Map<object, OnlineDownloadOptions | undefined>;
type SharedJob<T> = { consumers: Consumers; result: Promise<T> };
type Ticket = { ticket: string; file?: string };

function rateLimitDelay(response: Response): number {
  const header = response.headers.get('Retry-After');
  const milliseconds = header && /^\d+$/.test(header)
    ? Number(header) * 1000 : header ? Date.parse(header) - Date.now() : NaN;
  return Number.isFinite(milliseconds) ? Math.max(1000, milliseconds) : 60_000;
}

function audioKey(track: CollectionTrack): string {
  return JSON.stringify([track.id, track.description, track.ext.toUpperCase(),
    track.description ? undefined : track.ticket ?? track.name]);
}

function audioDownloadError(status: number): AppError {
  const message = status === 413 ? 'This audio file exceeds the 4 MB download limit.'
    : 'This file is not available; open the track on Chiptune.app';
  return new AppError('NETWORK_FAILED', message, { details: { status } });
}

export class OnlineLibrary {
  private readonly base: string | undefined;
  private readonly fetcher: typeof fetch;
  private readonly backgroundIntervalMs: number;
  private readonly gates = {
    lookup: { backgroundAt: 0, retryAt: 0 },
    audio: { backgroundAt: 0, retryAt: 0 },
  };
  private readonly recentAudio: ByteLru<string, ArrayBuffer>;
  private readonly pendingAudio = new Map<string, SharedJob<ArrayBuffer>>();
  private readonly tickets = new ByteLru<string, Ticket>(COMPANION_LIMIT + RECENT_AUDIO_LIMIT, 0, () => 0);
  private readonly companionCache: ByteLru<string, ArrayBuffer>;
  private readonly pendingCompanions = new Map<string, SharedJob<ArrayBuffer | undefined>>();

  constructor(options: OnlineOptions = {}) {
    this.base = (options.base ?? import.meta.env.VITE_LIBRARY_WORKER_URL)?.trim().replace(/\/+$/, '');
    this.fetcher = options.fetcher ?? ((...args) => fetch(...args));
    this.backgroundIntervalMs = options.backgroundIntervalMs ?? DEFAULT_BACKGROUND_INTERVAL_MS;
    this.recentAudio = new ByteLru(RECENT_AUDIO_LIMIT, RECENT_AUDIO_BYTES, (data) => data.byteLength, options.cacheBudget);
    this.companionCache = new ByteLru(COMPANION_LIMIT, COMPANION_BYTES, (data) => data.byteLength, options.cacheBudget);
  }

  get available(): boolean { return !!this.base; }

  cacheStats(buffers: Set<ArrayBuffer>) {
    const collect = (buffer: ArrayBuffer) => buffers.add(buffer);
    return { audio: this.recentAudio.stats(collect), companions: this.companionCache.stats(collect) };
  }

  async search(query: string, signal?: AbortSignal): Promise<{ items: CollectionTrack[]; total: number }> {
    return this.searchTracks(query, undefined, signal);
  }

  private async searchTracks(query: string, consumers?: Consumers, signal?: AbortSignal): Promise<{ items: CollectionTrack[]; total: number }> {
    const url = this.url('search', 'q', query);
    const response = await this.request('lookup', url, consumers, signal);
    if (!response.ok) {
      throw new AppError('NETWORK_FAILED', 'Chiptune.app search is not available', { details: { url, status: response.status } });
    }
    const data = await response.json() as { items: SearchItem[]; total: number };
    const items = new Map<string, CollectionTrack>();
    for (const item of data.items) {
      if (!/^[a-z0-9_-]+$/i.test(item.id) || typeof item.file !== 'string' || typeof item.name !== 'string') continue;
      if (hiddenOnline(item.ext)) continue;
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

  async download(track: CollectionTrack, options?: OnlineDownloadOptions): Promise<ArrayBuffer> {
    // Public download buffers can be transferred by callers.
    return (await this.downloadShared(track, options)).slice(0);
  }

  /** Shared read-only buffers for Magic Mix, which clones them when handing them to a player. */
  async readAudio(track: CollectionTrack, options: OnlineDownloadOptions): Promise<TrackAudio> {
    const data = await this.downloadShared(track, options);
    const companions = this.hasCompanions(track) ? await this.resolveCompanions(track, data, options) : {};
    return { data, companions };
  }

  private async downloadShared(track: CollectionTrack, options?: OnlineDownloadOptions): Promise<ArrayBuffer> {
    const key = audioKey(track);
    const cached = this.recentAudio.get(key);
    if (cached) return cached;

    return this.share(this.pendingAudio, key, options, async (consumers) => {
      const data = await this.fetchAudio(track, key, consumers);
      this.recentAudio.set(key, data);
      return data;
    });
  }

  private async share<T>(pending: Map<string, SharedJob<T>>, key: string, options: OnlineDownloadOptions | undefined,
    load: (consumers: Consumers) => Promise<T>): Promise<T> {
    let job = pending.get(key);
    if (!job) {
      const consumers: Consumers = new Map();
      const result = Promise.resolve().then(() => load(consumers)).finally(() => pending.delete(key));
      job = { consumers, result };
      pending.set(key, job);
    }
    const subscriber = {};
    job.consumers.set(subscriber, options);
    try {
      return await job.result;
    } finally {
      job.consumers.delete(subscriber);
    }
  }

  private priority(consumers: Consumers): Priority | undefined {
    let current: Priority | undefined;
    for (const options of consumers.values()) {
      const priority = options ? options.priority() : 'playback';
      if (priority === 'playback') return priority;
      current ??= priority;
    }
    return current;
  }

  private async request(group: RequestGroup, url: string | URL, consumers?: Consumers, signal?: AbortSignal): Promise<Response> {
    const gate = this.gates[group];
    let retries = 0;
    while (true) {
      if (consumers) {
        while (true) {
          const priority = this.priority(consumers);
          if (!priority) throw new DOMException('Download cancelled', 'AbortError');
          const now = Date.now();
          const delay = Math.max(gate.retryAt, priority === 'background' ? gate.backgroundAt : 0) - now;
          if (delay <= 0) break;
          const limited = gate.retryAt > now;
          if (limited) for (const options of consumers.values()) options?.waiting?.(gate.retryAt, group);
          // Recheck priority while waiting so Auto DJ can promote an already queued download.
          await new Promise<void>((resolve) => setTimeout(resolve, Math.min(delay, limited ? 1000 : 100)));
        }
        for (const options of consumers.values()) options?.waiting?.(0, group);
      }
      gate.backgroundAt = Date.now() + this.backgroundIntervalMs;
      const response = await this.fetcher(url, { signal });
      if (response.status !== 429) return response;
      const retryAfterMs = rateLimitDelay(response);
      gate.retryAt = Math.max(gate.retryAt, Date.now() + retryAfterMs);
      const source = response.headers.get('X-Rate-Limit-Source');
      await response.body?.cancel();
      if (!consumers || [...consumers.values()].every((options) => !options) || retries++ >= MAX_RATE_LIMIT_RETRIES) {
        throw new AppError('NETWORK_FAILED', 'Too many requests; try again shortly', {
          details: { status: 429, retryAfterMs, rateLimitGroup: group, rateLimitSource: source },
        });
      }
    }
  }

  /** Whether a track needs files from its folder besides itself (PSF libraries, an MDX PDX bank). */
  hasCompanions(track: CollectionTrack): boolean {
    return namesCompanions(track.ext);
  }

  /** Companion files of an online track, fetched from the track's folder through the Worker. */
  async companions(track: CollectionTrack, options?: OnlineDownloadOptions): Promise<Record<string, ArrayBuffer>> {
    if (!this.hasCompanions(track)) return {};
    const data = await this.downloadShared(track, options);
    const loaded = await this.resolveCompanions(track, data, options);
    // Buffers move to the AudioWorklet on load, so every caller gets copies.
    return Object.fromEntries(Object.entries(loaded).map(([path, bytes]) => [path, bytes.slice(0)]));
  }

  private resolveCompanions(track: CollectionTrack, data: ArrayBuffer, options?: OnlineDownloadOptions) {
    const key = audioKey(track);
    return resolveCompanions(data, (path) => this.companion(track, key, path, options));
  }

  private async companion(track: CollectionTrack, audio: string, path: string, options?: OnlineDownloadOptions): Promise<ArrayBuffer | undefined> {
    const knownTicket = this.tickets.get(audio);
    const folder = this.ticketFolder(knownTicket);
    // The Worker resolves names against the ticketed folder. With no verified folder keep the lookup track-specific.
    const key = JSON.stringify([folder ?? [audio], path]);
    const cached = this.companionCache.get(key);
    if (cached) return cached;

    return this.share(this.pendingCompanions, key, options, async (consumers) => {
      let ticket = knownTicket ?? await this.refreshTicket(track, consumers);
      const request = (ticket: Ticket) => {
        const url = new URL(this.url('companion', 'ticket', ticket.ticket));
        url.searchParams.set('name', path);
        return this.request('audio', url, consumers);
      };
      if (!ticket) throw new AppError('NETWORK_FAILED', 'This file cannot be imported from Chiptune.app');
      let response = await request(ticket);
      if (response.status === 410 || response.status === 400) {
        const exact = ticket.file ? { ...track, description: ticket.file } : track;
        ticket = await this.refreshTicket(exact, consumers);
        if (!ticket) throw new AppError('NETWORK_FAILED', 'This file cannot be imported from Chiptune.app');
        if (folder !== undefined && this.ticketFolder(ticket) !== folder) {
          throw new AppError('NETWORK_FAILED', 'The original companion folder is no longer available');
        }
        this.tickets.set(audio, ticket);
        response = await request(ticket);
      }
      if (response.status === 404) return undefined;
      if (!response.ok) {
        throw new AppError('NETWORK_FAILED', 'A file this track needs is not available', {
          details: { path, status: response.status },
        });
      }
      const bytes = await response.arrayBuffer();
      if (this.ticketFolder(ticket) === folder) this.companionCache.set(key, bytes);
      return bytes;
    });
  }

  private ticketFolder(ticket: Ticket | undefined): string | undefined {
    const file = ticket?.file;
    return file === undefined ? undefined : file.slice(0, file.lastIndexOf('/') + 1);
  }

  private async fetchAudio(track: CollectionTrack, key: string, consumers: Consumers): Promise<ArrayBuffer> {
    if (track.ticket) {
      const response = await this.request('audio', this.url('audio', 'ticket', track.ticket), consumers);
      if (response.ok) {
        this.tickets.set(key, { ticket: track.ticket, file: track.description });
        return response.arrayBuffer();
      }
      if (response.status !== 401 && response.status !== 403 && response.status !== 410) {
        throw audioDownloadError(response.status);
      }
    }
    const ticket = await this.refreshTicket(track, consumers);
    if (!ticket) throw new AppError('NETWORK_FAILED', 'This file cannot be imported from Chiptune.app');
    const response = await this.request('audio', this.url('audio', 'ticket', ticket.ticket), consumers);
    if (!response.ok) throw audioDownloadError(response.status);
    this.tickets.set(key, ticket);
    return response.arrayBuffer();
  }

  private async refreshTicket(track: CollectionTrack, consumers: Consumers): Promise<Ticket | undefined> {
    if (track.description && track.id.startsWith('chiptune:')) {
      const url = new URL(this.url('track', 'id', track.id.slice(9)));
      url.searchParams.set('path', track.description);
      const response = await this.request('lookup', url, consumers);
      if (response.ok) {
        const item = await response.json() as SearchItem;
        return item.ticket ? { ticket: item.ticket, file: item.file } : undefined;
      }
      if (response.status !== 404) {
        const message = response.status === 413 ? 'The track or its catalog folder exceeds the size limit.'
          : response.status === 422 ? 'The source lists this audio file as empty.'
          : 'Chiptune.app track lookup is not available';
        throw new AppError('NETWORK_FAILED', message, {
          details: { status: response.status },
        });
      }
    }
    const match = (await this.searchTracks(track.name.slice(0, 100), consumers)).items.find((item) => item.id === track.id);
    return match?.ticket ? { ticket: match.ticket, file: match.description } : undefined;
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
