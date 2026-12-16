// src/services/lru.ts
// Small bounded cache helpers used by in-memory UI caches so long sessions
// cannot grow them without limit.

// Caps are intentionally generous: they only bound pathological growth, while
// keeping the SWR / instant-open behavior intact for normal mailbox usage.
export const MAX_FOLDER_CACHE_ENTRIES = 120
export const MAX_EMAIL_BODY_CACHE_ENTRIES = 80
export const MAX_READER_LOADED_MESSAGES = 25
export const MAX_AVATAR_DOMAIN_ENTRIES = 200

/**
 * Map with a maximum number of entries that evicts the least recently used
 * entry. Map preserves insertion order, so a hit moves the entry to the end.
 */
export class LruMap<K, V> {
  private readonly entries = new Map<K, V>()

  constructor(private readonly maxEntries: number) {
    if (!Number.isFinite(maxEntries) || maxEntries < 1) {
      throw new Error('LruMap maxEntries must be a positive number')
    }
  }

  get size(): number {
    return this.entries.size
  }

  get(key: K): V | undefined {
    if (!this.entries.has(key)) return undefined
    const value = this.entries.get(key) as V
    this.entries.delete(key)
    this.entries.set(key, value)
    return value
  }

  has(key: K): boolean {
    if (!this.entries.has(key)) return false
    const value = this.entries.get(key) as V
    this.entries.delete(key)
    this.entries.set(key, value)
    return true
  }

  set(key: K, value: V): this {
    if (this.entries.has(key)) this.entries.delete(key)
    this.entries.set(key, value)
    this.evictOverflow()
    return this
  }

  delete(key: K): boolean {
    return this.entries.delete(key)
  }

  clear(): void {
    this.entries.clear()
  }

  keys(): IterableIterator<K> {
    return this.entries.keys()
  }

  values(): IterableIterator<V> {
    return this.entries.values()
  }

  entriesIterator(): IterableIterator<[K, V]> {
    return this.entries.entries()
  }

  private evictOverflow(): void {
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value
      if (oldest === undefined) break
      this.entries.delete(oldest)
    }
  }
}

/** Adds a value to a Set keeping at most `maxEntries` (FIFO by insertion). */
export function addToCappedSet<T>(set: Set<T>, value: T, maxEntries: number): void {
  if (set.has(value)) return
  set.add(value)
  while (set.size > maxEntries) {
    const oldest = set.values().next().value
    if (oldest === undefined) break
    set.delete(oldest)
  }
}

/**
 * Inserts/updates an entry in a Record while tracking recency through an
 * explicit key order (plain objects cannot preserve insertion order for
 * numeric-like ids). Evicts the oldest keys beyond `maxEntries`.
 */
export function upsertCappedRecordEntry<K extends string, V>(
  record: Record<K, V>,
  order: K[],
  key: K,
  value: V,
  maxEntries: number
): { record: Record<K, V>; order: K[] } {
  const nextOrder = order.filter((existing) => existing !== key)
  nextOrder.push(key)
  const nextRecord: Record<string, V> = { ...record, [key]: value }
  while (nextOrder.length > maxEntries) {
    const oldest = nextOrder.shift()
    if (oldest !== undefined) delete nextRecord[oldest]
  }
  return { record: nextRecord as Record<K, V>, order: nextOrder }
}
