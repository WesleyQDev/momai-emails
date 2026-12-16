import { beforeEach, describe, expect, it, vi } from 'vitest'

const post = vi.fn()

vi.mock('momai:sdk', () => ({
  default: {
    api: {
      post: (...args: unknown[]) => post(...args)
    }
  }
}))

import { emailApi, executeCommand } from '../src/services/api'

describe('emailApi command boundary (SV-03)', () => {
  beforeEach(() => {
    post.mockReset()
  })

  it('unwraps SDK response data and types the list payload', async () => {
    post.mockResolvedValue({
      ok: true,
      data: {
        ok: true,
        messages: [
          {
            id: '1',
            uid: 1,
            messageId: 'm1',
            folder: 'INBOX',
            subject: 'Hello',
            from: { name: 'Ada', address: 'ada@example.com' },
            to: [],
            date: '2026-01-01',
            timestamp: 1,
            read: false,
            starred: false,
            snippet: ''
          }
        ],
        folder: 'INBOX',
        total: 1,
        hasMore: false
      }
    })

    const res = await emailApi.listEmails('INBOX', 'acc_1', 30)

    expect(post).toHaveBeenCalledWith('/extensions/momai-emails/command', {
      toolName: 'list_emails',
      args: {
        folder: 'INBOX',
        accountId: 'acc_1',
        limit: 30,
        unreadOnly: false,
        offset: 0,
        includeCategories: true,
        category: undefined
      },
      timeoutMs: 45000
    })
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.messages[0].subject).toBe('Hello')
      expect(res.total).toBe(1)
    }
  })

  it('returns an honest failure object instead of casting errors to the success type', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      post.mockRejectedValue({ response: { data: { error: 'sessão expirada' } } })

      const res = await executeCommand<{ ok: true; folders: [] }>('list_folders')

      expect(res).toEqual({ ok: false, error: 'sessão expirada' })
      expect('folders' in res).toBe(false)
    } finally {
      consoleError.mockRestore()
    }
  })

  it('keeps accepting a bare command payload when the SDK does not wrap it', async () => {
    post.mockResolvedValue({ ok: true, messageId: '<sent@example.com>' })

    const res = await emailApi.sendEmail({
      to: 'to@example.com',
      subject: 'Hi',
      body: 'Hello'
    })

    expect(res).toEqual({ ok: true, messageId: '<sent@example.com>' })
  })

  it('does not expose unused dead command wrappers (UI-33)', () => {
    expect('testAccount' in emailApi).toBe(false)
    expect('replyEmail' in emailApi).toBe(false)
    expect('forwardEmail' in emailApi).toBe(false)
    expect('removeAvatar' in emailApi).toBe(false)
  })
})
