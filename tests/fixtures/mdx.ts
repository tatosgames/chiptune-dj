/** Builds a small MDX song (one FM track playing a C major scale, one ADPCM hit) and its PDX bank, for tests. */
export function writeTestMdx(pdxName = 'TEST.PDX', options: { tempo?: number; fmTrack?: number[] } = {}): { mdx: Uint8Array; pdx: Uint8Array } {
  const head = [...new TextEncoder().encode('Test song'), 0x0d, 0x0a, 0x1a, ...new TextEncoder().encode(pdxName), 0];
  const base = head.length;
  // Voice 0: algorithm 7 (four carriers), only operator 4 audible, fast attack, full sustain.
  const voice = [0, 0x07, 0x0f, 1, 1, 1, 1, 127, 127, 127, 0, 0x1f, 0x1f, 0x1f, 0x1f, 0, 0, 0, 0, 0, 0, 0, 0, 0x0f, 0x0f, 0x0f, 0x0f];
  const scale = [0, 2, 4, 5, 7, 9, 11, 12].flatMap((step) => [0x80 + 45 + step, 47]); // o4c (MIDI 60) upwards
  const fm = options.fmTrack ?? [0xff, options.tempo ?? 200, 0xfd, 0, 0xfc, 3, 0xfb, 15, ...scale, 0xf1, 0x00, 0x00];
  const pcm = [0xfc, 3, 0xfb, 15, 0x80, 47, 0x7f, 0x80, 47, 0xf1, 0x00, 0x00];
  const empty = [0xf1, 0x00, 0x00];
  const tracks = [fm, ...Array.from({ length: 7 }, () => empty), pcm];
  const table = 2 + tracks.length * 2;
  const offsets: number[] = [];
  let at = table;
  for (const t of tracks) { offsets.push(at); at += t.length; }
  const voiceOffset = at;
  const body = [voiceOffset >> 8, voiceOffset & 255, ...offsets.flatMap((o) => [o >> 8, o & 255]), ...tracks.flat(), ...voice];
  const mdx = Uint8Array.from([...head, ...body]);
  if (mdx[base] !== voiceOffset >> 8) throw new Error('bad layout');
  // PDX: 96 entries of (offset, length) big-endian, then one 4000-byte ADPCM sample of noise.
  const sample = Uint8Array.from({ length: 4000 }, (_, i) => (i * 73 + 17) & 0xff);
  const pdx = new Uint8Array(96 * 8 + sample.length);
  const view = new DataView(pdx.buffer);
  view.setUint32(0, 96 * 8);
  view.setUint32(4, sample.length);
  pdx.set(sample, 96 * 8);
  return { mdx, pdx };
}
