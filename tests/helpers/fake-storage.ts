// Shared typed fakes for the two storage shapes used by the extension:
// the async host storage IPC and the synchronous DOM localStorage.

export interface FakeHostStorage {
  map: Map<string, unknown>
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
  delete(key: string): Promise<void>
}

export function createFakeHostStorage(initial: Record<string, unknown> = {}): FakeHostStorage {
  const map = new Map<string, unknown>(Object.entries(initial))
  return {
    map,
    async get(key: string) {
      return map.has(key) ? map.get(key) : null
    },
    async set(key: string, value: unknown) {
      map.set(key, value)
    },
    async delete(key: string) {
      map.delete(key)
    }
  }
}

export interface FakeLocalStorageOptions {
  quota?: number
  initial?: Record<string, string>
}

/** In-memory implementation of the DOM Storage contract with optional quota. */
export function createFakeLocalStorage(options: FakeLocalStorageOptions = {}): Storage {
  const data = new Map<string, string>(Object.entries(options.initial ?? {}))
  const quota = options.quota ?? Number.POSITIVE_INFINITY
  const usedChars = () => Array.from(data.values()).reduce((total, value) => total + value.length, 0)

  return {
    get length() {
      return data.size
    },
    key: (index: number) => Array.from(data.keys())[index] ?? null,
    getItem: (key: string) => (data.has(key) ? (data.get(key) as string) : null),
    setItem: (key: string, value: string) => {
      const next = String(value)
      const current = data.get(key)
      const delta = next.length - (current ? current.length : 0)
      if (usedChars() + delta > quota) {
        const error = new Error('QuotaExceededError')
        error.name = 'QuotaExceededError'
        throw error
      }
      data.set(key, next)
    },
    removeItem: (key: string) => {
      data.delete(key)
    },
    clear: () => {
      data.clear()
    }
  }
}

export function getGlobalLocalStorage(): Storage | undefined {
  return (globalThis as { localStorage?: Storage }).localStorage
}

/** Defines/removes globalThis.localStorage without `as any` casts. */
export function setGlobalLocalStorage(value: Storage | undefined): void {
  Object.defineProperty(globalThis, 'localStorage', {
    value,
    configurable: true,
    writable: true
  })
}
