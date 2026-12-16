// src/services/storage.ts
// Shared key-value storage contract and helpers used by the UI services.
// Services accept an optional store so tests and non-browser runtimes can
// inject an isolated implementation without touching global localStorage.

export interface KeyValueStore {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

export interface MemoryStore extends KeyValueStore {
  keys(): string[]
}

export function createMemoryStore(): MemoryStore {
  const data = new Map<string, string>()
  return {
    getItem: (key) => (data.has(key) ? data.get(key) ?? null : null),
    setItem: (key, value) => {
      data.set(key, value)
    },
    removeItem: (key) => {
      data.delete(key)
    },
    keys: () => Array.from(data.keys())
  }
}

function resolveBrowserStorage(): KeyValueStore | null {
  try {
    const candidate = typeof globalThis !== 'undefined' ? (globalThis as { localStorage?: unknown }).localStorage : null
    if (candidate && typeof (candidate as KeyValueStore).getItem === 'function') {
      return candidate as KeyValueStore
    }
  } catch {
    // Access to localStorage can throw in restricted contexts.
  }
  try {
    if (typeof window !== 'undefined') {
      const candidate = window.localStorage
      if (candidate && typeof candidate.getItem === 'function') return candidate
    }
  } catch {
    // Fall through to the in-memory fallback.
  }
  return null
}

let sharedMemory: KeyValueStore | null = null

/**
 * Returns the active browser storage when available, otherwise a shared
 * in-memory store (tests, workers and restricted renderer contexts).
 * Resolution happens on every call so tests can swap the global mock.
 */
export function defaultStore(): KeyValueStore {
  const browser = resolveBrowserStorage()
  if (browser) return browser
  if (!sharedMemory) sharedMemory = createMemoryStore()
  return sharedMemory
}

/**
 * Lists the keys of a store. Uses the optional `keys()` extension when
 * present (memory store), then the legacy Storage `length`/`key(index)` API.
 */
export function listStoreKeys(store: KeyValueStore): string[] {
  try {
    const enumerable = store as KeyValueStore & {
      keys?: () => string[]
      length?: number
      key?: (index: number) => string | null
    }
    if (typeof enumerable.keys === 'function') {
      const keys = enumerable.keys()
      return Array.isArray(keys) ? keys : []
    }
    if (typeof enumerable.key === 'function') {
      const keys: string[] = []
      const length = typeof enumerable.length === 'number' ? enumerable.length : 0
      for (let index = 0; index < length; index += 1) {
        const key = enumerable.key(index)
        if (key) keys.push(key)
      }
      return keys
    }
  } catch {
    // Enumeration is best effort; callers treat storage as unavailable.
  }
  return []
}

/** Removes only keys matching the prefix, never clearing the whole store. */
export function removeStoreKeysWithPrefix(store: KeyValueStore, prefix: string): void {
  try {
    for (const key of listStoreKeys(store)) {
      if (key.startsWith(prefix)) store.removeItem(key)
    }
  } catch {
    // Removal is best effort.
  }
}
