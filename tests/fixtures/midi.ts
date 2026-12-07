/**
 * Builds a small format-1 MIDI file: 120 BPM, 4/4, tempo change to 150 BPM at bar 5,
 * square lead (ch 1, 8ths), synth bass (ch 2, quarters), drums (ch 10). 8 bars.
 */
export function writeTestMidi(initialTempoUs = 500000): Uint8Array {
  const PPQ = 480;
  const vlq = (n: number) => {
    const out = [n & 0x7f];
    n >>= 7;
    while (n) {
      out.unshift((n & 0x7f) | 0x80);
      n >>= 7;
    }
    return out;
  };
  const u32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
  const track = (events: [number, number[]][]) => {
    const data: number[] = [];
    for (const [delta, bytes] of events) data.push(...vlq(delta), ...bytes);
    data.push(0, 0xff, 0x2f, 0);
    return [0x4d, 0x54, 0x72, 0x6b, ...u32(data.length), ...data];
  };
  const tempo = (us: number) => [0xff, 0x51, 3, (us >> 16) & 255, (us >> 8) & 255, us & 255];
  const conductor: [number, number[]][] = [[0, tempo(initialTempoUs)], [0, [0xff, 0x58, 4, 4, 2, 24, 8]], [PPQ * 16, tempo(400000)]];
  const melody = (ch: number, prog: number, notes: number[], step: number) => {
    const ev: [number, number[]][] = [[0, [0xc0 | ch, prog]]];
    for (const n of notes) ev.push([0, [0x90 | ch, n, 100]], [step, [0x80 | ch, n, 0]]);
    return ev;
  };
  const rep = (a: number[], k: number) => Array.from({ length: k }, () => a).flat();
  const drums: [number, number[]][] = [];
  for (let i = 0; i < 32; i++) {
    drums.push([0, [0x99, 36, 127]], [PPQ / 2, [0x89, 36, 0]], [0, [0x99, 42, 80]], [PPQ / 2, [0x89, 42, 0]]);
  }
  const header = [0x4d, 0x54, 0x68, 0x64, ...u32(6), 0, 1, 0, 4, PPQ >> 8, PPQ & 255];
  return new Uint8Array([
    ...header,
    ...track(conductor),
    ...track(melody(0, 80, rep([60, 64, 67, 72], 16), PPQ / 2)),
    ...track(melody(1, 38, rep([36, 36, 43, 41], 8), PPQ)),
    ...track(drums),
  ]);
}
