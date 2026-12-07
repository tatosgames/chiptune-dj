/**
 * Precomputes the key of every tracker and MIDI file in the bundled collection (public/song/catalog.json) with the
 * same engines and analysis the app runs after loading a track, and writes public/song/keys.json:
 * { "<file>": { "key": 0..23, "confidence": 0..1 } }. The library uses it to suggest matching songs before they
 * have been played. Run with `npm run catalog:keys` after adding files.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { XmpEngine } from '../src/audio/xmp-engine';
import { MidiEngine } from '../src/audio/midi-engine';
import type { TrackAnalysis } from '../src/dj/analysis';

const root = new URL('../public/', import.meta.url);
const catalog = JSON.parse(readFileSync(new URL('song/catalog.json', root), 'utf8')) as { tracks: { file?: string }[] };
const wasm = new WebAssembly.Module(readFileSync(new URL('xmp.wasm', root)));
const sf2 = readFileSync(new URL('soundfont/GXSCC_gm_033.sf2', root));
const bank = MidiEngine.parseBank(sf2.buffer.slice(sf2.byteOffset, sf2.byteOffset + sf2.byteLength) as ArrayBuffer);
const TRACKER = /\.(mod|xm|s3m|it|mtm|669|med|okt|stm|far|ult|amf|dsm|mdl|ptm|imf|psm)$/i;
const MIDI = /\.(mid|midi|rmi|smf|kar)$/i;

const keys: Record<string, { key: number; confidence: number }> = {};
let skipped = 0;
for (const { file } of catalog.tracks) {
  if (!file || !(TRACKER.test(file) || MIDI.test(file))) continue;
  try {
    const bytes = new Uint8Array(readFileSync(new URL(`song/${file}`, root)));
    const engine = MIDI.test(file) ? new MidiEngine(() => bank) : await XmpEngine.create(wasm);
    engine.load(bytes, 48000);
    const analysis: TrackAnalysis = engine.analyze();
    if (analysis.key) keys[file] = { key: analysis.key.key, confidence: Math.round(analysis.key.confidence * 100) / 100 };
    else skipped++;
  } catch (err) {
    skipped++;
    console.warn(`${file}: ${err instanceof Error ? err.message : err}`);
  }
}
const sorted = Object.fromEntries(Object.entries(keys).sort(([a], [b]) => a.localeCompare(b)));
writeFileSync(new URL('song/keys.json', root), JSON.stringify(sorted, null, 1) + '\n');
console.log(`keys.json: ${Object.keys(sorted).length} keys, ${skipped} without one`);
