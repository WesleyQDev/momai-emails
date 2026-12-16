import { describe, expect, it } from 'vitest'
import { LruMap, addToCappedSet, upsertCappedRecordEntry } from '../src/services/lru'
import { collectUnreadDecrements, runMessageBatch } from '../src/services/message-actions'
import type { EmailMessage } from '../src/services/types'

function message(id: string, overrides: Partial<EmailMessage> = {}): EmailMessage {
  return {
    id,
    uid: Number(id) || 1,
    messageId: `msg-${id}`,
    folder: 'INBOX',
    subject: `Subject ${id}`,
    from: { name: 'Ada', address: 'ada@example.com' },
    to: [{ name: 'Bob', address: 'bob@example.com' }],
    date: '2026-01-01T00:00:00.000Z',
    timestamp: 1,
    read: false,
    starred: false,
    snippet: '',
    ...overrides
  }
}

describe('LruMap bounded cache', () => {
  it('evicts the least recently used entry when full', () => {
    const cache = new LruMap<string, number>(2)
    cache.set('a', 1)
    cache.set('b', 2)
    expect(cache.get('a')).toBe(1) // touch a, now b is oldest
    cache.set('c', 3)
    expect(cache.has('b')).toBe(false)
    expect(cache.get('a')).toBe(1)
    expect(cache.get('c')).toBe(3)
    expect(cache.size).toBe(2)
  })

  it('refreshes existing keys and supports delete/clear', () => {
    const cache = new LruMap<string, string>(2)
    cache.set('a', '1')
    cache.set('b', '2')
    cache.set('a', '1b')
    cache.set('c', '3')
    expect(cache.has('b')).toBe(false)
    expect(cache.get('a')).toBe('1b')
    expect(cache.delete('a')).toBe(true)
    expect(cache.delete('a')).toBe(false)
    cache.set('d', '4')
    cache.clear()
    expect(cache.size).toBe(0)
  })

  it('caps module-level domain sets while keeping recent entries', () => {
    const seen = new Set<string>()
    for (let i = 0; i < 5; i += 1) addToCappedSet(seen, `domain${i}.com`, 3)
    expect([...seen]).toEqual(['domain2.com', 'domain3.com', 'domain4.com'])
    addToCappedSet(seen, 'domain4.com', 3)
    expect(seen.size).toBe(3)
  })

  it('bounds reader-loaded record entries while touching refreshed keys', () => {
    let state: { record: Record<string, string>; order: string[] } = { record: {}, order: [] }
    for (const id of ['10', '2', '3']) {
      state = upsertCappedRecordEntry(state.record, state.order, id, `body-${id}`, 2)
    }
    expect(Object.keys(state.record)).toEqual(['2', '3'])
    state = upsertCappedRecordEntry(state.record, state.order, '2', 'body-2b', 2)
    state = upsertCappedRecordEntry(state.record, state.order, '4', 'body-4', 2)
    expect(Object.keys(state.record)).toEqual(['2', '4'])
    expect(state.record['2']).toBe('body-2b')
  })
})

describe('message action batch helpers', () => {
  it('aggregates unread decrements per origin folder', () => {
    const messages = [
      message('1', { folder: 'INBOX', read: false }),
      message('2', { folder: 'INBOX', read: false }),
      message('3', { folder: 'Sent', read: false }),
      message('4', { folder: 'INBOX', read: true }),
      message('5', { folder: undefined as any, read: false })
    ]
    const deltas = collectUnreadDecrements(messages, ['1', '2', '3', '4', '5'], 'Trash')
    expect(deltas.get('INBOX')).toBe(-2)
    expect(deltas.get('Sent')).toBe(-1)
    expect(deltas.get('Trash')).toBe(-1)
  })

  it('counts rejected and thrown batch operations as failures', async () => {
    const failures = await runMessageBatch(['ok', 'rejected', 'thrown'], async (id) => {
      if (id === 'thrown') throw new Error('network')
      return id === 'ok'
    })
    expect(failures).toBe(2)
  })
})
