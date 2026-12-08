/**
 * A decoder's whole state as a copy of its WASM memory, so slow work (opening a file, emulating up to a seek target)
 * runs in a Web Worker and the audio thread only copies the result in. Every decoder here keeps its state in linear
 * memory (their only mutable global is the stack pointer, which is back at its base between calls), so the same module
 * instantiated elsewhere continues bit for bit from a copied memory.
 */
export interface EngineImage {
  memory: ArrayBuffer;
  /** Engine fields that live outside the memory (pointers, position, voice count). */
  state: Record<string, unknown>;
}

const PAGE = 65536;

/** Copies an image into a decoder's memory a piece at a time, so a 47 MB console image never stalls a quantum. */
export class Adoption {
  private offset = 0;

  constructor(private readonly target: WebAssembly.Memory, private readonly image: ArrayBuffer) {
    const missing = image.byteLength - target.buffer.byteLength;
    // A larger memory than the image is fine: the allocator in the image asks for more past the real end.
    if (missing > 0) target.grow(Math.ceil(missing / PAGE));
  }

  /** Copies up to `maxBytes`; true once the whole image is in place. */
  step(maxBytes: number): boolean {
    const end = Math.min(this.image.byteLength, this.offset + maxBytes);
    new Uint8Array(this.target.buffer, this.offset, end - this.offset).set(new Uint8Array(this.image, this.offset, end - this.offset));
    this.offset = end;
    return end >= this.image.byteLength;
  }
}

/**
 * A decoder instance larger than this is not kept in a worker for the next track (an N64 or GBA emulator holds tens
 * of megabytes). The worker says so in its answer and is closed, which frees the memory at once instead of when
 * the browser's garbage collector gets to it.
 */
export const KEEP_MAX_BYTES = 16 * 1024 * 1024;
