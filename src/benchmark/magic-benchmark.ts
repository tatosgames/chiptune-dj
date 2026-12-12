import type { Player, Track } from '../dj/player';
import type { CollectionTrack } from '../library/collection';
import type { Library, MagicAudio } from '../library/library';
import { MagicDownloads } from '../library/magic-downloads';
import { MagicMix, MAGIC_MIX_SIZE } from '../library/magic-mix';
import { OnlineLibrary } from '../library/online';
import type { BenchmarkFixture } from './fixtures';

interface MagicBenchmark {
  player: Player;
  library: Library;
  fixtures: BenchmarkFixture[];
  start(track: Track): Promise<unknown>;
  signal: AbortSignal;
  data: Record<string, unknown>;
  status(text: string): void;
  progress(fraction: number): void;
}

export async function runMagicBenchmark({ player, library, fixtures, start, signal, data, status, progress }: MagicBenchmark): Promise<void> {
  const xm = fixtures.find(({ format }) => format === 'XM')?.track;
  const gsf = fixtures.find(({ format }) => format === 'MINIGSF')?.track;
  if (!xm || !gsf) throw new Error('Missing Magic Mix audio fixtures');

  const tracks: CollectionTrack[] = Array.from({ length: MAGIC_MIX_SIZE }, (_, index) => {
    const ext = index < 2 ? 'MINIGSF' : 'XM';
    return { id: `chiptune:mix-${index}`, name: `Offline track ${index + 1}`, ext,
      source: 'catalog', playable: true, description: `Benchmark/${ext}/mix-${index}.${ext.toLowerCase()}` };
  });
  const requests = { track: 0, audio: 0, companion: 0 };
  const saved = new Map<string, MagicAudio>();
  const pauseMs = 1000;
  let limitedAt: number | undefined;
  let resumedAt: number | undefined;
  let deckFetchedAt: number | undefined;
  const online = new OnlineLibrary({ base: '/api', backgroundIntervalMs: 200, cacheBudget: library.audioCacheBudget, fetcher: async (input) => {
    signal.throwIfAborted();
    const url = new URL(String(input), location.origin);
    const route = url.pathname.split('/').at(-1);
    const id = url.searchParams.get('id');
    const ticket = url.searchParams.get('ticket');
    if (route === 'track') {
      requests.track++;
      if (id === 'mix-0') {
        if (limitedAt === undefined) {
          limitedAt = performance.now();
          return new Response(null, { status: 429, headers: { 'Retry-After': '1', 'X-Rate-Limit-Source': 'worker' } });
        }
        resumedAt ??= performance.now();
      }
      return Response.json({ ticket: id, file: url.searchParams.get('path') });
    }
    if (route === 'audio') {
      requests.audio++;
      if (ticket === 'deck-next') deckFetchedAt ??= performance.now();
      return new Response(ticket === 'mix-0' || ticket === 'mix-1' ? gsfBytes : xmBytes);
    }
    if (route === 'companion') {
      requests.companion++;
      const bank = banks[url.searchParams.get('name') ?? ''];
      return new Response(bank, { status: bank ? 200 : 404 });
    }
    throw new Error(`Unexpected Magic Mix request: ${url.pathname}`);
  } });
  const downloads = new MagicDownloads({
    magicAudioKeys: async () => [], readMagicAudio: async (key) => saved.get(key),
    saveMagicAudio: async (key, audio) => { saved.set(key, audio); },
  }, online, () => undefined, () => {}, () => player.playing, library.audioCacheBudget);
  const snapshot = (phase: 'cold' | 'crossfade' | 'downloaded' | 'stopped' | 'replayed', cycle?: number) => {
    const buffers = new Set<ArrayBuffer>();
    const caches = {
      library: library.cacheStats(buffers),
      ...online.cacheStats(buffers),
      magicMix: downloads.cacheStats(buffers),
    };
    let uniqueBytes = 0;
    for (const buffer of buffers) uniqueBytes += buffer.byteLength;
    const logicalBytes = Object.values(caches).reduce((total, cache) => total + cache.bytes, 0);
    return { phase, cycle, caches, logicalBytes, uniqueBytes, uniqueBuffers: buffers.size };
  };
  const cacheSnapshots = [snapshot('cold')];
  data.cacheSnapshots = cacheSnapshots;

  const [xmBytes, gsfBytes, banks = {}] = await Promise.all([xm.getData(), gsf.getData(), gsf.getCompanions?.()]);
  if (!Object.keys(banks).length) throw new Error('Missing shared MiniGSF companion fixture');
  const mix = new MagicMix({ sampleMagicMix: async () => tracks }, downloads, {
    changed() {}, save() {}, measured: (track) => track, reference: () => undefined,
    online: () => true, queuedIds: () => [],
  });
  const remote: CollectionTrack = { id: 'chiptune:deck-next', name: 'Incoming deck', ext: 'XM',
    playable: true, source: 'online', ticket: 'deck-next' };
  const getAudio: NonNullable<Track['getAudio']> = async (priority) => {
    const { data, companions } = await downloads.prepare(remote, priority === 'high' ? 'high' : 'normal', signal);
    return [data, companions];
  };
  const incoming: Track = { ...xm, id: remote.id, name: remote.name, getAudio, getData: async () => (await getAudio('high'))[0] };
  const wait = async (check: () => boolean, timeout: number, label: string) => {
    const deadline = performance.now() + timeout;
    while (!check()) {
      signal.throwIfAborted();
      if (performance.now() >= deadline) throw new Error(label);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  };
  await mix.restore(tracks);
  await start(xm);
  let nextReadyAt: number | undefined;
  let crossfadeAt: number | undefined;
  let completedAt: number | undefined;
  let savedAtCrossfade: number | undefined;
  let downloadFinished: number | undefined;
  const started = performance.now();
  const unsubscribe = player.onChange(() => {
    if (player.nextReady) nextReadyAt ??= performance.now();
    if (player.mix?.phase === 'fading' && crossfadeAt === undefined) {
      crossfadeAt = performance.now();
      savedAtCrossfade = saved.size;
      cacheSnapshots.push(snapshot('crossfade'));
    }
    if (crossfadeAt !== undefined && player.track?.id === incoming.id && !player.mix) completedAt ??= performance.now();
    downloads.playbackChanged();
  });
  const showProgress = setInterval(() => {
    if (saved.size === tracks.length) downloadFinished ??= performance.now();
    progress(saved.size / tracks.length);
    status(`${saved.size}/${tracks.length} saved · ${completedAt ? 'Crossfade complete' : 'Auto DJ playback'}`);
  }, 100);
  try {
    mix.action('download');
    await wait(() => limitedAt !== undefined, 5000, 'Fixture did not throttle the background lookup');
    const nextRequested = performance.now();
    player.setAutoDj(true);
    player.setPlaylist([xm, incoming]);
    await wait(() => player.nextReady || !!player.mix, 10000, 'Auto DJ did not ready the incoming deck');
    data.deckReadyMs = Math.round((nextReadyAt ?? performance.now()) - nextRequested);
    if (!player.mix) player.startMix('beat');
    await wait(() => completedAt !== undefined, 30000, 'Auto DJ crossfade did not complete');
    player.setAutoDj(false);
    await wait(() => !mix.view().downloading, 45000, 'Magic Mix download did not finish');
    const deckFetchedDuringLookupPause = deckFetchedAt !== undefined && resumedAt !== undefined && deckFetchedAt < resumedAt;
    const lookupRetryMs = limitedAt !== undefined && resumedAt !== undefined ? Math.round(resumedAt - limitedAt) : null;
    Object.assign(data, { deckFetchedDuringLookupPause, lookupRetryMs });
    data.crossfadeMs = Math.round(completedAt! - crossfadeAt!);
    data.savedAtCrossfade = savedAtCrossfade;
    if (!deckFetchedDuringLookupPause || (lookupRetryMs ?? 0) < pauseMs || savedAtCrossfade === tracks.length) {
      throw new Error('The deck did not progress independently of the background lookup pause');
    }
    if (requests.companion !== Object.keys(banks).length) throw new Error('Shared companions were requested more than once');
    if (saved.size !== tracks.length) throw new Error('Magic Mix did not save every fixture');
    downloadFinished ??= performance.now();
    cacheSnapshots.push(snapshot('downloaded'));
  } finally {
    clearInterval(showProgress);
    unsubscribe();
    mix.action('cancel');
    Object.assign(data, { requests, savedTracks: saved.size, expectedTracks: tracks.length,
      injected429: limitedAt === undefined ? 0 : 1, totalDownloadMs: Math.round((downloadFinished ?? performance.now()) - started) });
  }

  // Replay the local fixture after recording the download and crossfade timings.
  for (let cycle = 1; cycle <= 2; cycle++) {
    signal.throwIfAborted();
    player.stop();
    await wait(() => !player.playing, 3000, 'Player did not stop before cache replay');
    cacheSnapshots.push(snapshot('stopped', cycle));
    await start(xm);
    cacheSnapshots.push(snapshot('replayed', cycle));
  }
}
