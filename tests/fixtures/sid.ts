/**
 * Original CC0 PSID with three songs: the init routine gets the song number in A and plays one triangle voice at
 * C4, E4 or A4 (frequency high byte from a table), full sustain.
 */
export function threeSongs(): Uint8Array {
  const body = [
    0xaa, // TAX
    0xbd, 0x27, 0x10, // LDA table,X
    0x8d, 0x01, 0xd4, // frequency high
    0xa9, 0x40, 0x8d, 0x00, 0xd4, // frequency low
    0xa9, 0x00, 0x8d, 0x05, 0xd4, // fast attack
    0xa9, 0xf0, 0x8d, 0x06, 0xd4, // sustain at full level
    0xa9, 0x11, 0x8d, 0x04, 0xd4, // triangle + gate
    0xa9, 0x0f, 0x8d, 0x18, 0xd4, // master volume
    0x60, // init done
    0xa9, 0x11, 0x8d, 0x04, 0xd4, 0x60, // play: rewrite triangle + gate every frame, as tunes do
    0x11, 0x16, 0x1d, // C4, E4 (about), A4
  ];
  const header = new Uint8Array(0x7c);
  const view = new DataView(header.buffer);
  header.set([0x50, 0x53, 0x49, 0x44]);
  view.setUint16(4, 2);
  view.setUint16(6, 0x7c);
  view.setUint16(8, 0x1000);
  view.setUint16(10, 0x1000);
  view.setUint16(12, 0x1021);
  view.setUint16(14, 3);
  view.setUint16(16, 1);
  header.set(new TextEncoder().encode('Three songs'), 22);
  view.setUint16(0x76, 0x14);
  return Uint8Array.from([...header, ...body]);
}

