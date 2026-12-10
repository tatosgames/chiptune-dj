import type { Track } from '../dj/player';
import { FORMATS } from '../formats/registry';
import { Library } from '../library/library';
import { standaloneUsf } from './standalone-usf';

export interface BenchmarkFixture {
  track: Track;
  format: string;
  profile: string;
  source: string;
  expectedRenderAhead: boolean;
  assetUrl?: string;
}

export interface ArcadeAssetTiming {
  readMs: number;
  bytes?: number;
  resource: {
    responseStartMs: number | null;
    responseBodyMs: number | null;
    transferBytes: number;
    encodedBytes: number;
    serviceWorker: boolean;
    deliveryType: string | null;
  } | null;
}

/** Times the real library read, including an in-memory cache hit when there is no new resource entry. */
export function observeArcadeFixture(fixture: BenchmarkFixture, observe: (timing: ArcadeAssetTiming) => void): Track {
  const { track, assetUrl } = fixture;
  const href = assetUrl && new URL(assetUrl, document.baseURI).href;
  return {
    ...track,
    async getData(priority) {
      const start = performance.now();
      let bytes: number | undefined;
      try {
        const data = await track.getData(priority);
        bytes = data.byteLength;
        return data;
      } finally {
        const readMs = performance.now() - start;
        const latest = href ? performance.getEntriesByName(href, 'resource').at(-1) as
          (PerformanceResourceTiming & { deliveryType?: string }) | undefined
          : undefined;
        const entry = latest && latest.startTime >= start ? latest : undefined;
        observe({ readMs, bytes, resource: entry ? {
          responseStartMs: entry.responseStart > 0 ? entry.responseStart - entry.startTime : null,
          responseBodyMs: entry.responseStart > 0 ? entry.responseEnd - entry.responseStart : null,
          transferBytes: entry.transferSize,
          encodedBytes: entry.encodedBodySize,
          serviceWorker: entry.workerStart > 0,
          deliveryType: entry.deliveryType || null,
        } : null });
      }
    },
  };
}

interface FixtureSpec {
  id: string;
  format: string;
  profile?: string;
  renderAhead?: boolean;
}

// Use stable catalog IDs so a catalog reorder never changes what is measured.
const bundled: readonly FixtureSpec[] = [
  { id: 'xzKMQWH8', format: 'MOD' },
  { id: 'U8Rmw0mQ', format: 'XM' },
  { id: 'ihmizr8O', format: 'S3M' },
  { id: 'fAoCSxsc', format: 'IT' },
  { id: 'HoDKbagP', format: 'MIDI' },
  { id: 'Q27KW0a2', format: 'MUS' },
  { id: '8CYRJ7c3', format: 'NSF' },
  { id: '1eG2ztSk', format: 'NSFE' },
  { id: 'H4MxOWEo', format: 'SPC' },
  { id: 'qC4xOlFh', format: 'GBS' },
  { id: 'JpGvFlP4', format: 'VGM', profile: 'uncompressed-vgm', renderAhead: true },
  { id: 'RJIu_sw9', format: 'VGZ', profile: 'mega-drive', renderAhead: true },
  { id: 'UP-rFRcC', format: 'VGZ', profile: 'mega-drive-second', renderAhead: true },
  { id: 'uLmZj1Ta', format: 'VGZ', profile: 'arcade' },
  { id: 'mNPTLT9T', format: 'AY' },
  { id: 'GJKK5QYE', format: 'MINIUSF', profile: 'n64', renderAhead: true },
  { id: '8ZIxNWVJ', format: 'MINIGSF', profile: 'gba', renderAhead: true },
  { id: 'm92YDS9V', format: 'NSFE', profile: 'vrc7', renderAhead: true },
  { id: '93W__Ek1', format: 'SID' },
  { id: 'XTOLmYU2', format: 'V2M' },
];

// Exact upstream files and the license are in public/benchmark/libxmp/ATTRIBUTION.txt.
const legacyTrackerSamples: readonly [format: string, file: string][] = [
  ['MTM', 'TEMPO.MTM'],
  ['STM', 'st22_tempo.stm'],
  ['669', 'play_669_low_freq.669'],
  ['FAR', 'far_effect1.far'],
  ['MED', 'med_hold_ff1_om300.med'],
  ['MMD0', 'med_hold_ff1_om300.med'],
  ['MMD1', 'med_retrig_500.mmd1'],
  ['MMD2', 'extsample.mmd2'],
  ['MMD3', 'instruments.mmd3'],
  ['ULT', 'ult_effectF.ult'],
  ['PTM', 'pattern_loop_ptm.ptm'],
  ['MDL', 'PERIOD.MDL'],
  ['DBM', 'dbm_smpl_setpan.dbm'],
  ['AMF', 'format_dsmi_pan.amf'],
  ['GDM', 'small.gdm'],
  ['IMF', 'imf_smpl_setpan.imf'],
  ['RTM', 'rtm_misc.rtm'],
  ['FNK', 'fnk_smpl_setpan.fnk'],
  ['LIQ', 'liq_smpl_setpan.liq'],
];

async function fetchFixture(file: string): Promise<ArrayBuffer> {
  const res = await fetch(`${import.meta.env.BASE_URL}benchmark/${file}`, { signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`${file}: HTTP ${res.status}`);
  return res.arrayBuffer();
}

function fileFixture(
  format: string, file: string, name: string,
  options: { companion?: string; profile?: string; renderAhead?: boolean; ext?: string; source?: string } = {},
): BenchmarkFixture {
  const { companion } = options;
  return {
    format,
    profile: options.profile ?? format.toLowerCase(),
    source: options.source ?? `Generated fixture: ${file}`,
    expectedRenderAhead: options.renderAhead ?? false,
    track: {
      id: `benchmark:${format}:${file}`,
      name,
      ext: options.ext ?? file.split('.').at(-1)!.toUpperCase(),
      source: 'set',
      getData: () => fetchFixture(file),
      ...(companion ? { getCompanions: async () => ({ [companion]: await fetchFixture(companion) }) } : {}),
    },
  };
}

export async function loadBenchmarkFixtures(library = new Library()): Promise<{ samples: BenchmarkFixture[]; missingFormats: string[] }> {
  const assets = new Map<string, string>();
  const catalog = new Map((await library.catalogTracks((id, url) => assets.set(id, url)))
    .filter((track) => track.playable).map((track) => [track.id, track]));
  const samples = bundled.flatMap(({ id, format, profile, renderAhead }): BenchmarkFixture[] => {
    const track = catalog.get(`chiptune:${id}`);
    if (!track) return [];
    return [{
      track: { ...track, id: `benchmark:${id}`, source: 'set' },
      format,
      profile: profile ?? format.toLowerCase(),
      source: `Bundled catalog: ${id}`,
      expectedRenderAhead: renderAhead ?? false,
      assetUrl: assets.get(track.id),
    }];
  });
  const n64 = catalog.get('chiptune:GJKK5QYE');
  const getLibrary = n64?.getCompanions;
  if (n64 && getLibrary) {
    let prepared: Promise<ArrayBuffer> | undefined;
    samples.push({
      format: 'USF', profile: 'n64-standalone', source: 'Bundled catalog: GJKK5QYE patches in one USF', expectedRenderAhead: true,
      track: {
        id: 'benchmark:standalone-usf', source: 'set', name: `${n64.name} (standalone)`, ext: 'USF',
        getData: () => prepared ??= Promise.all([getLibrary(), n64.getData()]).then(([companions, mini]) =>
          standaloneUsf(companions['NUS-NSME-USA.usflib'], mini)),
      },
    });
  }
  samples.push(
    fileFixture('MDX', 'scale.mdx', 'Sharp X68000 scale and sample', { companion: 'TEST.PDX' }),
    fileFixture('GSF', 'six-channels.gsf', 'Game Boy Advance six channels', { renderAhead: true }),
    fileFixture('SID', 'three-songs.sid', 'Commodore 64 three subsongs', { profile: 'sid-subsongs' }),
    fileFixture('NSF', 'vrc7.nsf', 'NES VRC7 test tone', { profile: 'vrc7-nsf', renderAhead: true }),
    fileFixture('GYM', 'psg.gym', 'Mega Drive PSG scale'),
    fileFixture('KSS', 'psg.kss', 'MSX PSG test tone'),
    fileFixture('HES', 'psg.hes', 'PC Engine PSG test tone'),
    fileFixture('SAP', 'pokey.sap', 'Atari POKEY test tone'),
    fileFixture('MIDI', 'sequence.rmi', 'RIFF MIDI sequence', { profile: 'riff-midi' }),
    fileFixture('OKT', 'arpeggio.okt', 'Oktalyzer sine arpeggio'),
    fileFixture('OKTA', 'arpeggio.okt', 'Oktalyzer sine arpeggio (OKTA alias)', { ext: 'OKTA' }),
    fileFixture('PSM', 'arpeggio.psm', 'MASI sine arpeggio'),
    fileFixture('UMX', 'arpeggio.umx', 'XM sine arpeggio in an Unreal package'),
    fileFixture('MGT', 'arpeggio.mgt', 'Megatracker sine arpeggio'),
    fileFixture('STX', 'arpeggio.stx', 'Scream Tracker STX sine arpeggio'),
    fileFixture('SYM', 'arpeggio.sym', 'Digital Symphony sine arpeggio'),
  );
  for (const [format, file] of legacyTrackerSamples) {
    samples.push(fileFixture(format, `libxmp/${file}`, `${format} regression sample`, {
      ext: format, source: `libxmp 4.7.4 regression fixture: ${file}`,
    }));
  }
  const covered = new Set(samples.map(({ format }) => format));
  const missingFormats = FORMATS.filter(({ id, companionFile }) => !companionFile && !covered.has(id)).map(({ id }) => id);
  return { samples, missingFormats };
}
