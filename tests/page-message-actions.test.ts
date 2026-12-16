import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { EmailFolder, EmailMessage } from '../src/services/types'

const deleteEmail = vi.fn()
const markAsRead = vi.fn()
const markAsUnread = vi.fn()
const toggleStarred = vi.fn()
const moveEmail = vi.fn()
const listEmails = vi.fn()
const badgeClear = vi.fn()

vi.mock('momai:sdk', () => ({
  default: { badge: { clear: (...args: any[]) => badgeClear(...args) } }
}))

vi.mock('../src/services/api', () => ({
  emailApi: {
    deleteEmail: (...args: any[]) => deleteEmail(...args),
    markAsRead: (...args: any[]) => markAsRead(...args),
    markAsUnread: (...args: any[]) => markAsUnread(...args),
    toggleStarred: (...args: any[]) => toggleStarred(...args),
    moveEmail: (...args: any[]) => moveEmail(...args),
    listEmails: (...args: any[]) => listEmails(...args)
  }
}))

import { LruMap } from '../src/services/lru'
import { useMessageActions } from '../src/hooks/useMessageActions'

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

const folder = (path: string, role: EmailFolder['role']): EmailFolder => ({
  path,
  name: path,
  role,
  unreadCount: 1,
  totalCount: 2
})

function createActions(overrides: Record<string, any> = {}) {
  let messages: EmailMessage[] = overrides.messages ?? [
    message('1'),
    message('2'),
    message('3', { read: true })
  ]
  let folders: EmailFolder[] = overrides.folders ?? [folder('INBOX', 'inbox'), folder('Trash', 'trash')]
  const selectedEmail = overrides.selectedEmail ?? messages[0]
  let selected: EmailMessage | null = selectedEmail
  const folderCache = new LruMap<string, EmailMessage[]>(50)
  folderCache.set('acc:INBOX', [...messages])
  const bodyCache = new LruMap<string, EmailMessage>(50)
  const setSelected = vi.fn((updater: any) => {
    selected = typeof updater === 'function' ? updater(selected) : updater
  })
  const reportActionError = vi.fn()

  const actions = useMessageActions({
    activeAccountId: 'acc',
    activeFolder: 'INBOX',
    activeFolderRef: { current: 'INBOX' },
    folders,
    messages,
    selectedEmail,
    viewingFavorites: false,
    showCategoryTabs: true,
    folderCacheRef: { current: folderCache },
    emailBodyCacheRef: { current: bodyCache },
    setMessages: (updater: any) => {
      messages = typeof updater === 'function' ? updater(messages) : updater
    },
    setFolders: (updater: any) => {
      folders = typeof updater === 'function' ? updater(folders) : updater
    },
    setSelectedEmail: setSelected,
    loadEmailsRef: { current: async () => {} },
    reportActionError,
    ...overrides
  })

  return {
    actions,
    reportActionError,
    setSelected,
    folderCache,
    bodyCache,
    get messages() {
      return messages
    },
    get folders() {
      return folders
    },
    get selected() {
      return selected
    }
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  deleteEmail.mockResolvedValue({ ok: true })
  markAsRead.mockResolvedValue({ ok: true })
  markAsUnread.mockResolvedValue({ ok: true })
  toggleStarred.mockResolvedValue({ ok: true })
  moveEmail.mockResolvedValue({ ok: true })
  listEmails.mockResolvedValue({ ok: true, messages: [] })
})

describe('unified optimistic message patches', () => {
  it('marking unread from the reader updates list/cache and clears selection once', async () => {
    const ctx = createActions({
      messages: [message('1', { read: true })],
      selectedEmail: message('1', { read: true })
    })
    await ctx.actions.handleMarkUnread('1')

    expect(ctx.messages[0].read).toBe(false)
    expect(ctx.selected).toBeNull()
    expect(ctx.folderCache.get('acc:INBOX')?.[0].read).toBe(false)
    expect(ctx.setSelected).toHaveBeenCalledTimes(1)
    expect(markAsUnread).toHaveBeenCalledWith('1', 'INBOX', 'acc')
  })

  it('toggle starred patches list, selected email, active cache and origin cache', async () => {
    const ctx = createActions({ messages: [message('1', { starred: false })], selectedEmail: message('1') })
    await ctx.actions.handleToggleStarred('1', false)

    expect(ctx.messages[0].starred).toBe(true)
    expect(ctx.selected?.starred).toBe(true)
    expect(ctx.folderCache.get('acc:INBOX')?.[0].starred).toBe(true)
    expect(badgeClear).not.toHaveBeenCalled()
    expect(toggleStarred).toHaveBeenCalledWith('1', true, 'INBOX', 'acc')
  })

  it('single failures surface through the action error notice', async () => {
    deleteEmail.mockResolvedValue({ ok: false, error: 'boom' })
    const ctx = createActions()
    await ctx.actions.handleDelete('1')
    await Promise.resolve()
    expect(ctx.reportActionError).toHaveBeenCalledTimes(1)
  })
})

describe('batch message actions', () => {
  it('reports failures once when part of a batch fails', async () => {
    deleteEmail.mockImplementation(async (id: string) => (id === '2' ? { ok: false } : { ok: true }))
    const ctx = createActions()
    await ctx.actions.handleBatchDelete(['1', '2'])
    expect(ctx.messages.map((m) => m.id)).toEqual(['3'])
    expect(deleteEmail).toHaveBeenCalledTimes(2)
    expect(ctx.reportActionError).toHaveBeenCalledTimes(1)
  })

  it('does not report when the whole batch succeeds', async () => {
    const ctx = createActions()
    await ctx.actions.handleBatchMarkRead(['1', '2'])
    expect(ctx.messages.every((m) => m.read)).toBe(true)
    expect(ctx.reportActionError).not.toHaveBeenCalled()
  })
})
