import { archiveCompanionSource as companionUrl, archivePlayableSource as audioUrl } from '../src/library/archive-index.mjs';

interface RateLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

interface Env {
  ALLOWED_ORIGINS?: string;
  AUDIO_TICKET_SECRET: string;
  SEARCH_LIMIT: RateLimiter;
  AUDIO_LIMIT: RateLimiter;
}

interface SearchItem {
  id: string;
  name: string;
  file: string;
  ext: string;
  page: string;
  ticket?: string;
}

interface Ticket {
  url: string;
  ext: string;
  origin: string;
  expires: number;
}

const SEARCH_LIMIT = 30;
const MAX_SEARCH_BYTES = 256 * 1024;
const MAX_DIRECTORY_BYTES = 1024 * 1024;
const MAX_AUDIO_BYTES = 8 * 1024 * 1024;
const TICKET_SECONDS = 15 * 60;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

class HttpError extends Error {
  readonly status: number;
  readonly retryAfter?: string;

  constructor(status: number, message: string, retryAfter?: string) {
    super(message);
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

function reply(origin: string | null, status: number, data: unknown, retryAfter?: string): Response {
  const headers = responseHeaders(origin);
  headers.set('Content-Type', 'application/json; charset=utf-8');
  if (retryAfter) headers.set('Retry-After', retryAfter);
  return new Response(JSON.stringify(data), { status, headers });
}

function responseHeaders(origin: string | null): Headers {
  const headers = new Headers({
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    Vary: 'Origin',
  });
  if (origin) {
    headers.set('Access-Control-Allow-Origin', origin);
    headers.set('Access-Control-Expose-Headers', 'Retry-After');
  }
  return headers;
}

function encode(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function decode(encoded: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(encoded.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
}

function signingKey(secret: string): Promise<CryptoKey> {
  if (typeof secret !== 'string' || secret.length < 32) throw new HttpError(503, 'Online library is not configured');
  return crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

async function signTicket(key: CryptoKey, data: Ticket): Promise<string> {
  const payload = encode(encoder.encode(JSON.stringify(data)));
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(payload));
  return `${payload}.${encode(new Uint8Array(signature))}`;
}

async function readTicket(key: CryptoKey, ticket: string | null, origin: string, now: number): Promise<Ticket> {
  if (!ticket || ticket.length > 4096 || !/^[\w-]+\.[\w-]+$/.test(ticket)) throw new HttpError(400, 'Invalid audio ticket');
  const [payload, signature] = ticket.split('.');
  let data: Ticket;
  try {
    if (!await crypto.subtle.verify('HMAC', key, decode(signature), encoder.encode(payload))) throw new Error();
    data = JSON.parse(decoder.decode(decode(payload)));
  } catch {
    throw new HttpError(400, 'Invalid audio ticket');
  }
  if (!data || data.origin !== origin || !Number.isSafeInteger(data.expires) || !audioUrl(data.url, data.ext)) {
    throw new HttpError(400, 'Invalid audio ticket');
  }
  if (data.expires <= now) throw new HttpError(410, 'Audio ticket expired. Search again to refresh it.');
  return data;
}

async function readLimited(response: Response, max: number): Promise<ArrayBuffer> {
  const length = Number(response.headers.get('Content-Length'));
  if (length > max) {
    await response.body?.cancel();
    throw new HttpError(413, 'Upstream response exceeds the size limit');
  }
  if (!response.body) throw new HttpError(502, 'Upstream response has no content');
  const reader = response.body.getReader();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > max) {
        await reader.cancel();
        throw new HttpError(413, 'Upstream response exceeds the size limit');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return new Blob(chunks).arrayBuffer();
}

async function requestUpstream(fetcher: typeof fetch, url: string): Promise<Response> {
  const response = await fetcher(url, { redirect: 'manual', signal: AbortSignal.timeout(10000) });
  if (response.status === 200) return response;
  await response.body?.cancel();
  if (response.status === 429) throw new HttpError(429, 'The source is rate limiting requests', response.headers.get('Retry-After') ?? '60');
  if (response.status === 404) throw new HttpError(404, 'The source could not find this file');
  throw new HttpError(502, 'The source could not complete this request');
}

function looksLikeAudio(bytes: Uint8Array, ext: string): boolean {
  const at = (offset: number, tag: string) =>
    [...tag].every((character, i) => bytes[offset + i] === character.charCodeAt(0));
  switch (ext) {
    case 'MID':
    case 'MIDI':
    case 'RMI':
      return bytes.length >= 14 && (at(0, 'MThd') || (at(0, 'RIFF') && at(8, 'RMID')));
    case 'XM':
      return at(0, 'Extended Module: ');
    case 'S3M':
      return at(44, 'SCRM');
    case 'IT':
      return at(0, 'IMPM');
    case 'NSF':
      return bytes.length > 128 && at(0, 'NESM\x1a');
    case 'NSFE':
      return at(0, 'NSFE');
    case 'SPC':
      return at(0, 'SNES-SPC700 Sound File Data');
    case 'GBS':
      return bytes.length > 112 && at(0, 'GBS\x01');
    case 'VGM':
      return at(0, 'Vgm ');
    case 'VGZ':
      return bytes.length >= 20 && at(0, '\x1f\x8b\x08');
    case 'AY':
      return at(0, 'ZXAYEMUL');
    case 'HES':
      return at(0, 'HESM');
    case 'KSS':
      return at(0, 'KSCC') || at(0, 'KSSX');
    case 'SAP':
      return at(0, 'SAP\r') || at(0, 'SAP\n');
    case 'USF':
    case 'MINIUSF':
    case 'USFLIB':
      return at(0, 'PSF\x21');
    case 'GSF':
    case 'MINIGSF':
    case 'GSFLIB':
      return at(0, 'PSF\x22');
    case 'MDX':
      // A title ended by CR LF EOF, then the PDX name.
      for (let i = 0; i + 2 < Math.min(bytes.length, 1024); i++) {
        if (bytes[i] === 0x0d && bytes[i + 1] === 0x0a && bytes[i + 2] === 0x1a) return true;
      }
      return false;
    case 'V2M': {
      // No signature: a plausible header (time division, length) and not an HTML error page.
      if (bytes.length < 64 || bytes[0] === 0x3c) return false;
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const timediv = view.getUint32(0, true);
      return timediv > 0 && timediv < 1 << 24;
    }
    case 'PDX': {
      // 96 big-endian (offset, length) entries; samples follow the table and stay inside the file.
      if (bytes.length < 96 * 8) return false;
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      let any = false;
      for (let i = 0; i < 96; i++) {
        const offset = view.getUint32(i * 8);
        const length = view.getUint32(i * 8 + 4);
        if (!length) continue;
        if (offset < 96 * 8 || offset + length > bytes.length + 16) return false;
        any = true;
      }
      return any;
    }
    case 'SID':
      return bytes.length >= 0x7c && at(0, 'PSID');
    case 'MOD': {
      const tag = decoder.decode(bytes.subarray(1080, 1084));
      return /^(M\.K\.|M!K!|M&K!|N\.T\.|[0-9]CHN|[0-9]{2}CH|FLT[48]|EXO[48]|CD81|OKTA|OCTA|TDZ[1-3])$/.test(tag);
    }
    default:
      return false;
  }
}

function trackFromSearch(row: unknown): SearchItem | undefined {
  if (!row || typeof row !== 'object') return;
  const { song_id: id, file } = row as { song_id?: unknown; file?: unknown };
  if (typeof id !== 'string' || !/^[\w-]{1,64}$/.test(id) || typeof file !== 'string' || file.length > 1024) return;
  const name = file.split('/').at(-1);
  const ext = name?.match(/\.([a-z0-9]{1,12})$/i)?.[1].toUpperCase();
  if (!name || !ext) return;
  return { id, name, file, ext, page: `https://chiptune.app/?play=${encodeURIComponent(id)}` };
}

/**
 * URL of a companion file named relative to a track. The folder listing gives the file's real spelling (MDX songs often
 * name their PDX in another case); without a listing match the name is used as written.
 */
async function findCompanion(fetcher: typeof fetch, trackUrl: string, name: string, ext: string): Promise<string> {
  const trackParts = new URL(trackUrl).pathname.slice('/music/'.length).split('/').map(decodeURIComponent);
  const parts = [...trackParts.slice(0, -1), ...name.split('/')];
  const folder = parts.slice(0, -1).join('/');
  const wanted = parts.join('/').toLowerCase();
  const listing = new URL('https://chiptune.app/api/browse');
  listing.searchParams.set('path', folder);
  try {
    const rows = JSON.parse(decoder.decode(await readLimited(await requestUpstream(fetcher, listing.href), MAX_DIRECTORY_BYTES)));
    const row = Array.isArray(rows) ? rows.find((entry) => entry?.type === 'file' && typeof entry.path === 'string'
      && entry.path.toLowerCase() === wanted) : undefined;
    const href = row && companionUrl(row.href, ext);
    if (href) return href;
  } catch (error) {
    if (error instanceof HttpError && error.status === 429) throw error;
  }
  const href = companionUrl(`https://gifx.co/music/${parts.map(encodeURIComponent).join('/')}`, ext);
  if (!href) throw new HttpError(400, 'Invalid companion name');
  return href;
}

function catalogFile(path: string | null): path is string {
  return !!path && path.length <= 1024
    && path.split('/').every((part) => part && part !== '.' && part !== '..' && !/[\\\x00-\x1f]/.test(part));
}

export function createWorker(fetcher: typeof fetch = fetch, clock: () => number = Date.now) {
  return {
    async fetch(request: Request, env: Env): Promise<Response> {
      const url = new URL(request.url);
      const onApp = url.pathname.startsWith('/api/');
      const suppliedOrigin = request.headers.get('Origin');
      const sameOrigin = suppliedOrigin === url.origin ||
        (!suppliedOrigin && request.headers.get('Sec-Fetch-Site') === 'same-origin');
      const origin = onApp && sameOrigin ? url.origin : suppliedOrigin;
      if (!origin || (onApp ? !sameOrigin : !env.ALLOWED_ORIGINS?.split(',').some((item) => item.trim() === origin))) {
        return reply(null, 403, { error: 'Origin not allowed' });
      }
      const route = onApp ? url.pathname.slice(4) : url.pathname;
      if (!['/search', '/track', '/audio', '/companion'].includes(route)) return reply(origin, 404, { error: 'Route not found' });
      if (request.method === 'OPTIONS') {
        const headers = responseHeaders(origin);
        headers.set('Access-Control-Allow-Methods', 'GET, OPTIONS');
        return new Response(null, { status: 204, headers });
      }
      if (request.method !== 'GET') return reply(origin, 405, { error: 'Method not allowed' });

      try {
        const isSearch = route === '/search';
        const limiter = route === '/audio' || route === '/companion' ? env.AUDIO_LIMIT : env.SEARCH_LIMIT;
        const ip = request.headers.get('CF-Connecting-IP') || 'local';
        if (!(await limiter.limit({ key: ip })).success) throw new HttpError(429, 'Too many requests. Try again shortly.', '60');
        const now = Math.floor(clock() / 1000);
        if (isSearch) {
          const rawQuery = url.searchParams.get('q')?.trim() ?? '';
          // The upstream full-text search treats punctuation inside tokens as syntax.
          const query = rawQuery.normalize('NFC').replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim();
          if (query.length < 2 || rawQuery.length > 100) throw new HttpError(400, 'Search must contain 2 to 100 characters');
          const upstream = new URL('https://chiptune.app/api/search');
          upstream.search = new URLSearchParams({ query, limit: String(SEARCH_LIMIT) }).toString();
          const key = await signingKey(env.AUDIO_TICKET_SECRET);
          const data = JSON.parse(decoder.decode(await readLimited(await requestUpstream(fetcher, upstream.href), MAX_SEARCH_BYTES)));
          if (!Array.isArray(data?.items)) throw new HttpError(502, 'The source returned invalid search results');
          const matches = new Map<string, SearchItem>();
          for (const row of data.items.slice(0, SEARCH_LIMIT)) {
            const item = trackFromSearch(row);
            if (!item) continue;
            const href = audioUrl(row.href, item.ext);
            const existing = matches.get(item.id);
            if (existing && (existing.ticket || !href)) continue;
            if (href) item.ticket = await signTicket(key, { url: href, ext: item.ext, origin, expires: now + TICKET_SECONDS });
            matches.set(item.id, item);
          }
          const items = [...matches.values()];
          const total = Number.isSafeInteger(data.total) && data.total >= items.length ? data.total : items.length;
          return reply(origin, 200, { items, total });
        }

        if (route === '/track') {
          const id = url.searchParams.get('id');
          const file = url.searchParams.get('path');
          if (!id || !/^[\w-]{1,64}$/.test(id) || !catalogFile(file)) throw new HttpError(400, 'Invalid catalog reference');
          const upstream = new URL('https://chiptune.app/api/browse');
          upstream.searchParams.set('path', file.split('/').slice(0, -1).join('/'));
          const data = JSON.parse(decoder.decode(await readLimited(await requestUpstream(fetcher, upstream.href), MAX_DIRECTORY_BYTES)));
          if (!Array.isArray(data)) throw new HttpError(502, 'The source returned an invalid catalog directory');
          const row = data.find((entry) => entry?.type === 'file' && entry.songId === id && entry.path === file);
          const item = row && trackFromSearch({ song_id: row.songId, file: row.path });
          if (!item) throw new HttpError(404, 'The source could not find this track');
          const href = audioUrl(row.href, item.ext);
          if (href) {
            const key = await signingKey(env.AUDIO_TICKET_SECRET);
            item.ticket = await signTicket(key, { url: href, ext: item.ext, origin, expires: now + TICKET_SECONDS });
          }
          return reply(origin, 200, item);
        }

        const key = await signingKey(env.AUDIO_TICKET_SECRET);
        const ticket = await readTicket(key, url.searchParams.get('ticket'), origin, now);
        if (route === '/companion') {
          // A file the ticketed track names (PSF _lib, MDX PDX), looked up in the track's own folder.
          const name = url.searchParams.get('name');
          if (!catalogFile(name) || name.length > 255) throw new HttpError(400, 'Invalid companion name');
          const ext = name.match(/\.([a-z0-9]{1,12})$/i)?.[1].toUpperCase() ?? '';
          const href = await findCompanion(fetcher, ticket.url, name, ext);
          const data = await readLimited(await requestUpstream(fetcher, href), MAX_AUDIO_BYTES);
          if (!looksLikeAudio(new Uint8Array(data), ext)) throw new HttpError(502, 'The source did not return the expected companion file');
          const headers = responseHeaders(origin);
          headers.set('Content-Type', 'application/octet-stream');
          return new Response(data, { headers });
        }
        const data = await readLimited(await requestUpstream(fetcher, ticket.url), MAX_AUDIO_BYTES);
        if (!looksLikeAudio(new Uint8Array(data), ticket.ext)) throw new HttpError(502, 'The source did not return the expected audio format');
        const headers = responseHeaders(origin);
        headers.set('Content-Type', 'application/octet-stream');
        return new Response(data, { headers });
      } catch (error) {
        if (error instanceof HttpError) return reply(origin, error.status, { error: error.message }, error.retryAfter);
        return reply(origin, 502, { error: 'The music source is unavailable. Try again shortly.' });
      }
    },
  };
}

export default createWorker();
