import { describe, it, expect, beforeEach, vi } from 'vitest'
import {
  archiveMessageKey,
  setArchiveOrigin,
  getArchiveOrigin,
  clearArchiveOrigin,
  clearAllArchiveOriginsForTests
} from '../src/services/archive-origins'

describe('archive origins', () => {
  beforeEach(() => {
    clearAllArchiveOriginsForTests()
  })

  it('prefers the stable message id over the temporary uid', () => {
    expect(archiveMessageKey('<abc@mail>', '123')).toBe('<abc@mail>')
    expect(archiveMessageKey('', '123')).toBe('123')
    expect(archiveMessageKey(null, null)).toBeNull()
  })

  it('remembers where an archived message came from', () => {
    setArchiveOrigin('acc1', '<abc@mail>', 'INBOX')
    expect(getArchiveOrigin('acc1', '<abc@mail>')).toBe('INBOX')
  })

  it('forgets the origin after restore', () => {
    setArchiveOrigin('acc1', '<abc@mail>', 'INBOX')
    clearArchiveOrigin('acc1', '<abc@mail>')
    expect(getArchiveOrigin('acc1', '<abc@mail>')).toBeNull()
  })

  it('scopes the test cleanup to archive-origin keys without clearing storage', () => {
    const data = new Map<string, string>([['momai_emails_v1_accounts', '[{"id":"acc1"}]']])
    const clear = vi.fn()
    const mock = {
      get length() {
        return data.size
      },
      key: (index: number) => Array.from(data.keys())[index] ?? null,
      getItem: (key: string) => (data.has(key) ? (data.get(key) as string) : null),
      setItem: (key: string, value: string) => {
        data.set(key, value)
      },
      removeItem: (key: string) => {
        data.delete(key)
      },
      clear
    }
    const globalStore = globalThis as { localStorage?: unknown }
    const previous = globalStore.localStorage
    try {
      globalStore.localStorage = mock
      setArchiveOrigin('acc1', '<abc@mail>', 'INBOX')
      expect(data.has('momai_emails_v1_archive_origins_acc1')).toBe(true)

      clearAllArchiveOriginsForTests()

      expect(data.has('momai_emails_v1_archive_origins_acc1')).toBe(false)
      expect(data.get('momai_emails_v1_accounts')).toBe('[{"id":"acc1"}]')
      expect(clear).not.toHaveBeenCalled()
    } finally {
      globalStore.localStorage = previous
    }
  })
})
