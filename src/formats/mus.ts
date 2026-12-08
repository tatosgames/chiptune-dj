/**
 * Doom's MUS music (DMX sound library) converted to a Standard MIDI File, so the MIDI engine plays it with everything
 * it offers (channel strips, roles, key, Auto DJ analysis). Same mapping as the classic mus2mid: MUS channel 15 is
 * percussion (MIDI channel 10), the others take the remaining MIDI channels in order of first use; 140 ticks a second.
 */
import { AppError } from '../errors';

const CONTROLLERS = [0, 0, 1, 7, 10, 11, 91, 93, 64, 67]; // MUS controller -> MIDI CC (0 is program change)
const SYSTEM = [120, 123, 126, 127, 121]; // MUS system events 10..14 -> MIDI CC (sounds off, notes off, mono, poly, reset)
/** 70 ticks per quarter at 500000 us per quarter: 140 ticks per second, the MUS clock. */
const DIVISION = 70;

export function isMus(bytes: Uint8Array): boolean {
  return bytes.length >= 16 && bytes[0] === 0x4d && bytes[1] === 0x55 && bytes[2] === 0x53 && bytes[3] === 0x1a;
}

export function musToMidi(bytes: Uint8Array): Uint8Array {
  if (!isMus(bytes)) throw new AppError('CORRUPT_FILE', 'This MUS file could not be opened');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const length = view.getUint16(4, true);
  const start = view.getUint16(6, true);
  if (start >= bytes.length) throw new AppError('CORRUPT_FILE', 'This MUS file could not be opened');
  const end = Math.min(bytes.length, start + (length || bytes.length));

  const out: number[] = [];
  const channelMap = new Array<number>(16).fill(-1);
  const velocity = new Array<number>(16).fill(127);
  let nextChannel = 0;
  let delay = 0;
  const varLen = (value: number) => {
    const groups = [value & 0x7f];
    while ((value >>= 7) > 0) groups.unshift((value & 0x7f) | 0x80);
    out.push(...groups);
  };
  const event = (...data: number[]) => {
    varLen(delay);
    delay = 0;
    out.push(...data);
  };
  const midiChannel = (mus: number) => {
    if (mus === 15) return 9;
    if (channelMap[mus] < 0) {
      if (nextChannel === 9) nextChannel++;
      channelMap[mus] = Math.min(15, nextChannel++);
      // A new channel starts at full volume, like the DMX library.
      event(0xb0 | channelMap[mus], 7, 127);
    }
    return channelMap[mus];
  };
  // Tempo: 500000 us per quarter note.
  event(0xff, 0x51, 3, 0x07, 0xa1, 0x20);

  let p = start;
  let done = false;
  while (p < end && !done) {
    const descriptor = bytes[p++];
    const type = (descriptor >> 4) & 7;
    const mus = descriptor & 15;
    const ch = type === 6 ? 0 : midiChannel(mus);
    switch (type) {
      case 0: // release note
        event(0x80 | ch, bytes[p++] & 0x7f, 64);
        break;
      case 1: { // play note, optional velocity
        const note = bytes[p++];
        if (note & 0x80) velocity[mus] = bytes[p++] & 0x7f;
        event(0x90 | ch, note & 0x7f, velocity[mus]);
        break;
      }
      case 2: { // pitch wheel, 128 = centre
        const bend = bytes[p++] * 64;
        event(0xe0 | ch, bend & 0x7f, (bend >> 7) & 0x7f);
        break;
      }
      case 3: { // system event
        const cc = SYSTEM[bytes[p++] - 10];
        if (cc !== undefined) event(0xb0 | ch, cc, 0);
        break;
      }
      case 4: { // controller
        const controller = bytes[p++];
        const value = Math.min(127, bytes[p++]);
        if (controller === 0) event(0xc0 | ch, value);
        else if (controller < CONTROLLERS.length) event(0xb0 | ch, CONTROLLERS[controller], value);
        break;
      }
      case 5: // end of measure
        break;
      case 6: // score end
        done = true;
        break;
      default:
        throw new AppError('CORRUPT_FILE', 'This MUS file has an unknown event', { details: { offset: p - 1, type } });
    }
    if (descriptor & 0x80 && !done) {
      let time = 0;
      for (let i = 0; i < 4 && p < end; i++) {
        const b = bytes[p++];
        time = (time << 7) | (b & 0x7f);
        if (!(b & 0x80)) break;
      }
      delay += time;
    }
  }
  event(0xff, 0x2f, 0);

  const header = [0x4d, 0x54, 0x68, 0x64, 0, 0, 0, 6, 0, 0, 0, 1, DIVISION >> 8, DIVISION & 0xff];
  const size = out.length;
  return Uint8Array.from([
    ...header, 0x4d, 0x54, 0x72, 0x6b, (size >>> 24) & 0xff, (size >>> 16) & 0xff, (size >>> 8) & 0xff, size & 0xff, ...out,
  ]);
}
