export interface CacheStats {
  entries: number;
  bytes: number;
  hits: number;
  misses: number;
  evictions: number;
}

interface BudgetEntry {
  bytes: number;
  evict(): void;
}

/** Counts logical payload bytes across evictable caches in one library session. */
export class SharedByteBudget {
  private readonly entries = new Set<BudgetEntry>();
  private bytes = 0;

  constructor(readonly maxBytes: number) {}

  add(entry: BudgetEntry): void {
    this.entries.add(entry);
    this.bytes += entry.bytes;
    for (const oldest of this.entries) {
      if (this.bytes <= this.maxBytes) break;
      oldest.evict();
    }
  }

  touch(entry: BudgetEntry): void {
    if (this.entries.delete(entry)) this.entries.add(entry);
  }

  delete(entry: BudgetEntry): void {
    if (this.entries.delete(entry)) this.bytes -= entry.bytes;
  }
}

export function audioCacheBudgetBytes(deviceMemory?: number): number {
  return (deviceMemory !== undefined && deviceMemory <= 4 ? 24 : 48) * 1024 * 1024;
}

/** Keeps the least recently used entry first and enforces both limits on insert. */
export class ByteLru<Key, Value> {
  private readonly items = new Map<Key, BudgetEntry & { value: Value }>();
  private bytes = 0;
  private hits = 0;
  private misses = 0;
  private evictions = 0;

  constructor(private readonly maxEntries: number, private readonly maxBytes: number,
    private readonly sizeOf: (value: Value) => number, private readonly budget?: SharedByteBudget) {}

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
    this.budget?.touch(item);
    return item.value;
  }

  set(key: Key, value: Value): boolean {
    const bytes = this.sizeOf(value);
    if (bytes > this.maxBytes || (this.budget && bytes > this.budget.maxBytes)) return false;
    this.delete(key);
    const item = { value, bytes, evict: () => this.evict(key) };
    this.items.set(key, item);
    this.bytes += bytes;
    for (const oldest of this.items.keys()) {
      if (this.items.size <= this.maxEntries && this.bytes <= this.maxBytes) break;
      this.evict(oldest);
    }
    if (!this.items.has(key)) return false;
    this.budget?.add(item);
    return this.items.has(key);
  }

  delete(key: Key): void {
    const item = this.items.get(key);
    if (!item) return;
    this.bytes -= item.bytes;
    this.budget?.delete(item);
    this.items.delete(key);
  }

  private evict(key: Key): void {
    this.delete(key);
    this.evictions++;
  }

  stats(visit?: (value: Value) => void): CacheStats {
    if (visit) for (const { value } of this.items.values()) visit(value);
    return { entries: this.items.size, bytes: this.bytes, hits: this.hits, misses: this.misses, evictions: this.evictions };
  }
}
