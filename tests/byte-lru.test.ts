import { describe, expect, it } from 'vitest';
import { ByteLru } from '../src/library/byte-lru';

const cacheOf = (entries = 2, bytes = 10) => new ByteLru<string, ArrayBuffer>(entries, bytes, (buffer) => buffer.byteLength);

describe('audio cache limits', () => {
  it('promotes only reads and keeps probes and diagnostic visits from changing order', () => {
    const cache = cacheOf();
    const a = new ArrayBuffer(2);
    const b = new ArrayBuffer(3);
    cache.set('a', a);
    cache.set('b', b);
    expect(cache.get('a')).toBe(a);
    expect(cache.has('b')).toBe(true);
    const visited: ArrayBuffer[] = [];
    cache.stats((buffer) => visited.push(buffer));
    expect(visited).toEqual([b, a]);
    cache.set('c', new ArrayBuffer(4));
    expect(cache.get('b')).toBeUndefined();
    expect(cache.stats()).toEqual({ entries: 2, bytes: 6, hits: 1, misses: 1, evictions: 1 });
  });

  it('subtracts replaced or deleted buffers and enforces the byte limit', () => {
    const cache = cacheOf(4);
    cache.set('a', new ArrayBuffer(6));
    cache.set('a', new ArrayBuffer(2));
    cache.set('b', new ArrayBuffer(4));
    cache.set('c', new ArrayBuffer(5));
    expect(cache.has('a')).toBe(false);
    expect(cache.stats()).toMatchObject({ entries: 2, bytes: 9, evictions: 1 });
    cache.delete('b');
    cache.delete('missing');
    expect(cache.stats()).toMatchObject({ entries: 1, bytes: 5, evictions: 1 });
  });

  it('rejects an oversized buffer before changing the current cache', () => {
    const cache = cacheOf();
    const kept = new ArrayBuffer(5);
    cache.set('a', kept);
    expect(cache.set('a', new ArrayBuffer(11))).toBe(false);
    expect(cache.get('a')).toBe(kept);
    expect(cache.stats()).toMatchObject({ entries: 1, bytes: 5, evictions: 0 });
  });
});
