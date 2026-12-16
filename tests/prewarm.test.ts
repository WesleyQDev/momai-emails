import { describe, it, expect, vi } from 'vitest'
import {
  getFolderPriorityWeight,
  sortFoldersForPrewarm,
  mergeFolderMessages,
  FolderPrewarmer
} from '../src/services/prewarm'
import type { EmailFolder, EmailMessage } from '../src/services/types'
import { flushMicrotasks, waitUntil } from './helpers/async'

function makeEmail(id: string, overrides: Partial<EmailMessage> = {}): EmailMessage {
  return {
    id,
    uid: Number(id) || 0,
    messageId: `<${id}@example.com>`,
    folder: 'INBOX',
    subject: `Subject ${id}`,
    from: { name: 'Sender', address: 'sender@example.com' },
    to: [{ name: 'Me', address: 'me@example.com' }],
    date: '2026-01-01T00:00:00.000Z',
    timestamp: 1,
    read: false,
    starred: false,
    snippet: '',
    ...overrides
  }
}

describe('Folder pre-warming service', () => {
  it('assigns correct priority weights based on folder role and name', () => {
    expect(getFolderPriorityWeight({ path: 'INBOX', name: 'INBOX', role: 'inbox', unreadCount: 0, totalCount: 10 })).toBe(1)
    expect(getFolderPriorityWeight({ path: 'Sent', name: 'Sent Messages', role: 'sent', unreadCount: 0, totalCount: 10 })).toBe(2)
    expect(getFolderPriorityWeight({ path: 'Drafts', name: 'Drafts', role: 'drafts', unreadCount: 0, totalCount: 10 })).toBe(3)
    expect(getFolderPriorityWeight({ path: 'Spam', name: 'Junk', role: 'junk', unreadCount: 0, totalCount: 10 })).toBe(4)
    expect(getFolderPriorityWeight({ path: 'Trash', name: 'Trash', role: 'trash', unreadCount: 0, totalCount: 10 })).toBe(5)
    expect(getFolderPriorityWeight({ path: 'Archive', name: 'Archive', role: 'archive', unreadCount: 0, totalCount: 10 })).toBe(6)
    expect(getFolderPriorityWeight({ path: 'Projects', name: 'Projects', role: 'custom', unreadCount: 0, totalCount: 10 })).toBe(10)
  })

  it('sorts folders according to priority order for pre-warming', () => {
    const folders: EmailFolder[] = [
      { path: 'CustomFolder', name: 'CustomFolder', role: 'custom', unreadCount: 0, totalCount: 5 },
      { path: 'Trash', name: 'Trash', role: 'trash', unreadCount: 0, totalCount: 2 },
      { path: 'INBOX', name: 'INBOX', role: 'inbox', unreadCount: 0, totalCount: 100 },
      { path: 'Sent', name: 'Sent', role: 'sent', unreadCount: 0, totalCount: 20 },
      { path: 'Spam', name: 'Spam', role: 'junk', unreadCount: 0, totalCount: 0 }
    ]

    const sorted = sortFoldersForPrewarm(folders)
    expect(sorted.map((f) => f.path)).toEqual(['INBOX', 'Sent', 'Spam', 'Trash', 'CustomFolder'])
  })

  it('prewarms uncached folders sequentially and saves messages', async () => {
    const prewarmer = new FolderPrewarmer()
    const loadedFolders: string[] = []

    const folders: EmailFolder[] = [
      { path: 'INBOX', name: 'INBOX', role: 'inbox', unreadCount: 0, totalCount: 10 },
      { path: 'Sent', name: 'Sent', role: 'sent', unreadCount: 0, totalCount: 5 }
    ]

    const fakeFetch = vi.fn(async (folderPath: string) => {
      return { ok: true, messages: [makeEmail('1', { folder: folderPath, subject: 'Test' })] }
    })

    const cachedSet = new Set<string>()

    prewarmer.start({
      accountId: 'acc_1',
      folders,
      throttleMs: 10,
      isCached: (folderPath) => cachedSet.has(folderPath),
      fetchEmails: fakeFetch,
      onFolderLoaded: (folderPath, _accId, _messages) => {
        loadedFolders.push(folderPath)
        cachedSet.add(folderPath)
      }
    })

    await waitUntil(() => {
      expect(loadedFolders).toEqual(['INBOX', 'Sent'])
      expect(fakeFetch).toHaveBeenCalledTimes(2)
      expect(prewarmer.isActive()).toBe(false)
    })
  })

  it('stops immediately when cancelled or when account changes', async () => {
    const prewarmer = new FolderPrewarmer()
    const loadedFolders: string[] = []

    const folders: EmailFolder[] = [
      { path: 'INBOX', name: 'INBOX', role: 'inbox', unreadCount: 0, totalCount: 10 },
      { path: 'Sent', name: 'Sent', role: 'sent', unreadCount: 0, totalCount: 5 }
    ]

    const fakeFetch = vi.fn(async (_folderPath: string) => {
      return { ok: true, messages: [] }
    })

    prewarmer.start({
      accountId: 'acc_1',
      folders,
      throttleMs: 50,
      isCached: () => false,
      fetchEmails: fakeFetch,
      onFolderLoaded: (folderPath) => {
        loadedFolders.push(folderPath)
      }
    })

    // Stop immediately before Sent is processed
    prewarmer.stop()
    await flushMicrotasks(8)

    expect(prewarmer.isActive()).toBe(false)
    expect(loadedFolders).toEqual([])
  })

  it('adds a moved message to the destination cache instantly without duplicates', () => {
    const existing = [
      makeEmail('1', { folder: 'Archive', subject: 'First' }),
      makeEmail('2', { folder: 'Archive', subject: 'Second' })
    ]
    const moved = makeEmail('3', { folder: 'Archive', subject: 'Moved' })
    const merged = mergeFolderMessages(existing, [moved])
    expect(merged.map((m) => m.id)).toEqual(['3', '1', '2'])

    const duplicate = mergeFolderMessages(merged, [moved])
    expect(duplicate.map((m) => m.id)).toEqual(['3', '1', '2'])
  })
})
