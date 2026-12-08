/**
 * Builds a small Doom MUS score for tests: a distortion guitar (program 30) playing C4, E4, G4, C5 for half a second
 * each (four times) over a kick on the percussion channel, then the end of the score.
 */
export function writeTestMus(): Uint8Array {
  const events: number[] = [
    0x40, 0x00, 30, // controller 0 (program change) on channel 0: program 30
  ];
  for (const note of [60, 64, 67, 72, 60, 64, 67, 72, 60, 64, 67, 72, 60, 64, 67, 72]) {
    events.push(0x1f, 36 | 0x80, 110); // percussion (channel 15): kick, velocity 110
    events.push(0x80 | 0x10, note | 0x80, 100, 70); // channel 0: play note, velocity 100, then wait 70 ticks (0.5 s)
    events.push(0x00, note); // release
    events.push(0x0f, 36); // release the kick
  }
  events.push(0x60); // score end
  const instruments = [30, 135];
  const start = 16 + instruments.length * 2;
  const header = new Uint8Array(start);
  const view = new DataView(header.buffer);
  header.set([0x4d, 0x55, 0x53, 0x1a]);
  view.setUint16(4, events.length, true);
  view.setUint16(6, start, true);
  view.setUint16(8, 1, true);
  view.setUint16(10, 0, true);
  view.setUint16(12, instruments.length, true);
  instruments.forEach((ins, i) => view.setUint16(16 + i * 2, ins, true));
  return Uint8Array.from([...header, ...events]);
}
