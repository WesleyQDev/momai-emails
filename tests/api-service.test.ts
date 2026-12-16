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

  it('forwards the command timeout and args to the SDK', async () => {
    post.mockResolvedValue({ data: { ok: true, folders: [] } })

    const res = await executeCommand<{ ok: true; folders: [] }>(
      'list_folders',
      { accountId: 'acc_1' },
      1234
    )

    expect(res).toEqual({ ok: true, folders: [] })
    expect(post).toHaveBeenCalledWith('/extensions/momai-emails/command', {
      toolName: 'list_folders',
      args: { accountId: 'acc_1' },
      timeoutMs: 1234
    })
  })

  it('uses the per-method timeout configured for slow commands', async () => {
    post.mockResolvedValue({ data: { ok: true, folders: [] } })

    await emailApi.listFolders('acc_1')
    expect(post).toHaveBeenLastCalledWith('/extensions/momai-emails/command', {
      toolName: 'list_folders',
      args: { accountId: 'acc_1' },
      timeoutMs: 45000
    })

    post.mockResolvedValue({ data: { ok: true, path: '/tmp/doc.pdf' } })
    await emailApi.openAttachment({ messageId: '10', filename: 'doc.pdf' })
    expect(post).toHaveBeenLastCalledWith('/extensions/momai-emails/command', {
      toolName: 'open_attachment',
      args: { messageId: '10', filename: 'doc.pdf' },
      timeoutMs: 60000
    })
  })

  it('passes through worker-level { ok: false } failures without throwing', async () => {
    post.mockResolvedValue({
      data: { ok: false, error: 'not found', errorCode: 'not_found', retryable: false }
    })

    const res = await executeCommand<{ ok: true }>('read_email', { messageId: '1' })

    expect(res).toEqual({
      ok: false,
      error: 'not found',
      errorCode: 'not_found',
      retryable: false
    })
    expect(res.ok).toBe(false)
  })

  it('rejects invalid worker payloads instead of trusting the cast', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    const invalidResponses: unknown[] = [null, undefined, {}, { ok: 'true' }, { data: { ok: 1 } }]

    for (const response of invalidResponses) {
      post.mockResolvedValue(response)
      const res = await executeCommand<{ ok: true }>('list_accounts')
      expect(res).toEqual({ ok: false, error: 'invalid_worker_response' })
    }
    expect(consoleError).toHaveBeenCalledTimes(invalidResponses.length)
  })

  it('extracts server error messages in priority order and falls back to the thrown value', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    const cases: Array<{ rejection: unknown; expected: string }> = [
      {
        rejection: { response: { data: { error: 'server error', message: 'generic message' } } },
        expected: 'server error'
      },
      {
        rejection: { response: { data: { message: 'generic message' } }, message: 'Error: boom' },
        expected: 'generic message'
      },
      { rejection: new Error('Error: network down'), expected: 'Error: network down' },
      { rejection: 'plain failure', expected: 'plain failure' }
    ]

    for (const { rejection, expected } of cases) {
      post.mockRejectedValue(rejection)
      const res = await executeCommand<{ ok: true }>('mark_as_read', { messageId: '1' })
      expect(res).toEqual({ ok: false, error: expected })
    }
    expect(consoleError).toHaveBeenCalledWith(
      '[momai-emails:api] Command mark_as_read failed:',
      'plain failure'
    )
  })
})
