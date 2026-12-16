import { describe, it, expect, afterEach } from 'vitest'
import {
  createMemoryStore,
  defaultStore,
  listStoreKeys,
  removeStoreKeysWithPrefix,
  type KeyValueStore
} from '../src/services/storage'
import { emailStorageCache } from '../src/services/cache'
import type { EmailMessage, PublicEmailAccount } from '../src/services/types'
import { getGlobalLocalStorage, setGlobalLocalStorage } from './helpers/fake-storage'

const originalLocalStorage = getGlobalLocalStorage()

afterEach(() => {
  setGlobalLocalStorage(originalLocalStorage)
})

function legacyStorageMock(initial: Record<string, string> = {}): KeyValueStore & {
  length: number
  key: (index: number) => string | null
} & Pick<Storage, 'clear'> {
  const data = new Map<string, string>(Object.entries(initial))
  return {
    get length() {
      return data.size
    },
    getItem: (key) => (data.has(key) ? (data.get(key) as string) : null),
    setItem: (key, value) => {
      data.set(key, value)
    },
    removeItem: (key) => {
      data.delete(key)
    },
    clear: () => {
      data.clear()
    },
    key: (index) => Array.from(data.keys())[index] ?? null
  }
}

function makeEmail(overrides: Partial<EmailMessage> = {}): EmailMessage {
  return {
    id: '1',
    uid: 1,
    messageId: '<1@example.com>',
    folder: 'INBOX',
    subject: 'Subject',
    from: { name: 'Sender', address: 'sender@example.com' },
    to: [{ name: 'Me', address: 'me@example.com' }],
    date: new Date().toISOString(),
    timestamp: Date.now(),
    read: false,
    starred: false,
    snippet: '',
    ...overrides
  }
}

describe('shared key-value storage', () => {
  it('createMemoryStore round-trips values and enumerates keys', () => {
    const store = createMemoryStore()
    expect(store.getItem('missing')).toBeNull()
    store.setItem('empty', '')
    store.setItem('a', '1')
    expect(store.getItem('empty')).toBe('')
    expect(store.getItem('a')).toBe('1')
    expect(listStoreKeys(store)).toEqual(['empty', 'a'])

    store.removeItem('empty')
    expect(store.getItem('empty')).toBeNull()
    expect(listStoreKeys(store)).toEqual(['a'])
  })

  it('defaultStore uses browser localStorage when it is available', () => {
    const mock = legacyStorageMock()
    setGlobalLocalStorage(mock)
    expect(defaultStore()).toBe(mock)
  })

  it('defaultStore falls back to a shared memory store without localStorage', () => {
    setGlobalLocalStorage(undefined)
    const first = defaultStore()
    first.setItem('momai_test_fallback_key', 'value')
    expect(defaultStore()).toBe(first)
    expect(defaultStore().getItem('momai_test_fallback_key')).toBe('value')
    first.removeItem('momai_test_fallback_key')
  })

  it('lists keys through the legacy Storage length/key API', () => {
    const legacy = legacyStorageMock({ first: '1', second: '2' })
    expect(listStoreKeys(legacy).sort()).toEqual(['first', 'second'])
  })

  it('removes only keys matching a prefix', () => {
    const store = createMemoryStore()
    store.setItem('keep', '1')
    store.setItem('prefix_a', '1')
    store.setItem('prefix_b', '1')
    removeStoreKeysWithPrefix(store, 'prefix_')
    expect(listStoreKeys(store)).toEqual(['keep'])
  })

  it('lets the persistent cache use an injected store without touching localStorage', () => {
    setGlobalLocalStorage(undefined)
    const store = createMemoryStore()
    emailStorageCache.setEmailBody('acc_1', '1', makeEmail({ text: 'body' }), store)
    expect(emailStorageCache.getEmailBody('acc_1', '1', store)?.text).toBe('body')
    expect(listStoreKeys(store)).toContain('momai_emails_v1_body_acc_1_1')

    const accountsStore = createMemoryStore()
    const account: PublicEmailAccount = {
      id: 'acc_1',
      name: 'Me',
      email: 'me@example.com',
      provider: 'gmail',
      imap: { host: 'imap.gmail.com', port: 993, secure: true },
      smtp: { host: 'smtp.gmail.com', port: 465, secure: true },
      createdAt: 0,
      updatedAt: 0,
      active: true,
      status: 'connected'
    }
    emailStorageCache.setAccounts([account], accountsStore)
    expect(emailStorageCache.getAccounts(accountsStore)).toEqual([account])
    expect(accountsStore.getItem('momai_emails_v1_accounts')).not.toBeNull()
  })

  it('evicts old body entries inside an injected memory store on quota errors', () => {
    let used = 0
    const data = new Map<string, string>()
    const store: KeyValueStore & { keys(): string[] } = {
      getItem: (key) => (data.has(key) ? (data.get(key) as string) : null),
      setItem: (key, value) => {
        const next = used - (data.get(key)?.length ?? 0) + value.length
        if (next > 1200) {
          const error = new Error('QuotaExceededError')
          error.name = 'QuotaExceededError'
          throw error
        }
        data.set(key, value)
        used = next
      },
      removeItem: (key) => {
        used -= data.get(key)?.length ?? 0
        data.delete(key)
      },
      keys: () => Array.from(data.keys())
    }

    emailStorageCache.setEmailBody('acc_1', 'a', makeEmail({ id: 'a', text: 'a'.repeat(500) }), store)
    emailStorageCache.setEmailBody('acc_1', 'b', makeEmail({ id: 'b', text: 'b'.repeat(500) }), store)

    expect(emailStorageCache.getEmailBody('acc_1', 'b', store)?.text?.length).toBe(500)
    expect(emailStorageCache.getEmailBody('acc_1', 'a', store)).toBeNull()
  })
})
