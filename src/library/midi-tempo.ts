export interface TempoRange {
  min: number;
  max: number;
}

/** Reads explicit Set Tempo events in a Standard MIDI File, including RIFF RMID. */
export function readMidiTempo(data: ArrayBuffer): TempoRange | undefined {
  const bytes = midiBytes(data);
  if (!bytes) return;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 14 || view.getUint32(0) !== 0x4d546864) return;
  const headerEnd = 8 + view.getUint32(4);
  const format = view.getUint16(8);
  const trackCount = view.getUint16(10);
  if (headerEnd < 14 || headerEnd > bytes.length || format > 2 || !trackCount) return;

  const tempos: number[] = [];
  let conductorTempoCount = 0;
  let invalidNoteTrack = false;
  let start = headerEnd;
  let tracksRead = 0;
  while (tracksRead < trackCount && start + 8 <= bytes.length) {
    const type = view.getUint32(start);
    const end = start + 8 + view.getUint32(start + 4);
    if (end > bytes.length) return;
    if (type === 0x4d54726b) {
      if (!readTrackTempo(bytes, start + 8, end, tempos)) {
        // A valid format-1 conductor track can supply the tempo even if a note track is malformed.
        if (format !== 1 || !conductorTempoCount) return;
        invalidNoteTrack = true;
      }
      if (tracksRead === 0) conductorTempoCount = tempos.length;
      tracksRead++;
    }
    start = end;
  }
  if (tracksRead !== trackCount || !tempos.length) return;
  if (invalidNoteTrack) tempos.length = conductorTempoCount;

  let min = Infinity;
  let max = -Infinity;
  for (const tempo of tempos) {
    const bpm = 60_000_000 / tempo;
    min = Math.min(min, bpm);
    max = Math.max(max, bpm);
  }
  return { min, max };
}

function midiBytes(data: ArrayBuffer): Uint8Array | undefined {
  const view = new DataView(data);
  if (view.byteLength < 12 || view.getUint32(0) !== 0x52494646) return new Uint8Array(data);
  if (view.getUint32(8) !== 0x524d4944) return;
  const end = 8 + view.getUint32(4, true);
  if (end > view.byteLength) return;
  for (let offset = 12; offset + 8 <= end;) {
    const type = view.getUint32(offset);
    const length = view.getUint32(offset + 4, true);
    const start = offset + 8;
    const next = start + length + (length % 2);
    if (next > end) return;
    if (type === 0x64617461) return new Uint8Array(data, start, length);
    offset = next;
  }
}

function readTrackTempo(bytes: Uint8Array, start: number, end: number, tempos: number[]): boolean {
  let offset = start;
  let runningStatus = 0;
  function readVariableLength() {
    let value = 0;
    for (let count = 0; count < 4 && offset < end; count++) {
      const byte = bytes[offset++];
      value = value * 128 + (byte & 0x7f);
      if (byte < 0x80) return value;
    }
    return -1;
  }

  while (offset < end) {
    if (readVariableLength() < 0 || offset >= end) return false;
    const status = bytes[offset] < 0x80 ? runningStatus : bytes[offset++];
    if (status >= 0x80 && status < 0xf0) {
      runningStatus = status;
      const length = (status & 0xe0) === 0xc0 ? 1 : 2;
      if (offset + length > end) return false;
      for (let i = 0; i < length; i++) {
        if (bytes[offset++] >= 0x80) return false;
      }
      continue;
    }

    runningStatus = 0;
    if (status !== 0xff && status !== 0xf0 && status !== 0xf7) return false;
    if (status === 0xff && offset >= end) return false;
    const type = status === 0xff ? bytes[offset++] : 0;
    const length = readVariableLength();
    if (length < 0 || offset + length > end) return false;
    if (type === 0x2f) return length === 0;
    if (type === 0x51 && length === 3) {
      const tempo = (bytes[offset] << 16) | (bytes[offset + 1] << 8) | bytes[offset + 2];
      if (tempo > 0) tempos.push(tempo);
    }
    offset += length;
  }
  return true;
}
