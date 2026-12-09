// The benchmark uses the same two bundled N64 assets for split and standalone loads.
// LazyUSF applies ROM and save-state patches in order (see native/usf_glue.c).
function patches(data: ArrayBuffer): [Uint8Array, Uint8Array] {
  const view = new DataView(data);
  const end = 16 + view.getUint32(4, true);
  if (end > data.byteLength || view.getUint32(0, false) !== 0x50534621 || view.getUint32(8, true)) {
    throw new Error('Invalid PSF 0x21 fixture');
  }
  let at = 16;
  const section = () => {
    if (at + 4 > end) throw new Error('Truncated USF patch header');
    const marker = view.getUint32(at, false);
    at += 4;
    if (marker === 0) return new Uint8Array();
    if (marker !== 0x53523634) throw new Error('Invalid USF patch header');
    const start = at;
    while (at + 4 <= end) {
      const length = view.getUint32(at, true);
      if (!length) {
        const bytes = new Uint8Array(data, start, at - start);
        at += 4;
        return bytes;
      }
      at += 8 + length;
    }
    throw new Error('Truncated USF patch data');
  };
  return [section(), section()];
}

export function standaloneUsf(library: ArrayBuffer, mini: ArrayBuffer): ArrayBuffer {
  const base = patches(library);
  const overlay = patches(mini);
  const patchSize = 16 + [...base, ...overlay].reduce((size, data) => size + data.length, 0);
  const tags = new TextEncoder().encode('[TAG]title=Title Theme (standalone)\nlength=3:41\nfade=5\n');
  const data = new Uint8Array(16 + patchSize + tags.length);
  const view = new DataView(data.buffer);
  view.setUint32(0, 0x50534621);
  view.setUint32(4, patchSize, true);
  let at = 16;
  for (const index of [0, 1] as const) {
    view.setUint32(at, 0x53523634);
    at += 4;
    data.set(base[index], at);
    at += base[index].length;
    data.set(overlay[index], at);
    at += overlay[index].length + 4; // Zero-length terminator.
  }
  data.set(tags, at);
  return data.buffer;
}
