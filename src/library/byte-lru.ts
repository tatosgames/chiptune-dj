export interface CacheStats {
  entries: number;
  bytes: number;
  hits: number;
  misses: number;
  evictions: number;
}

/** Keeps the least recently used entry first and enforces both limits on insert. */
export class ByteLru<Key, Value> {
  private readonly items = new Map<Key, { value: Value; bytes: number }>();
  private bytes = 0;
  private hits = 0;
  private misses = 0;
  private evictions = 0;

  constructor(private readonly maxEntries: number, private readonly maxBytes: number,
    private readonly sizeOf: (value: Value) => number) {}

  has(key: Key): boolean {
    return this.items.has(key);
  }

  get(key: Key): Value | undefined {
    const item = this.items.get(key);
    if (!item) {
      this.misses++;
      return;
    }
    this.hits++;
    this.items.delete(key);
    this.items.set(key, item);
    return item.value;
  }

  set(key: Key, value: Value): boolean {
    const bytes = this.sizeOf(value);
    if (bytes > this.maxBytes) return false;
    this.delete(key);
    this.items.set(key, { value, bytes });
    this.bytes += bytes;
    for (const oldest of this.items.keys()) {
      if (this.items.size <= this.maxEntries && this.bytes <= this.maxBytes) break;
      this.delete(oldest);
      this.evictions++;
    }
    return true;
  }

  delete(key: Key): void {
    this.bytes -= this.items.get(key)?.bytes ?? 0;
    this.items.delete(key);
  }

  stats(visit?: (value: Value) => void): CacheStats {
    if (visit) for (const { value } of this.items.values()) visit(value);
    return { entries: this.items.size, bytes: this.bytes, hits: this.hits, misses: this.misses, evictions: this.evictions };
  }
}
