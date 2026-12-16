import { describe, expect, it, vi } from 'vitest'

vi.mock('../src/services/api', () => ({
  emailApi: {
    listEmails: vi.fn()
  }
}))

import { emailApi } from '../src/services/api'
import type { EmailMessage } from '../src/services/types'
import { fetchUnreadWidgetEmails, formatWidgetSender } from '../src/widgets/services/emailWidgets'

const listEmailsMock = vi.mocked(emailApi.listEmails)

function makeMessage(index: number): EmailMessage {
  return {
    id: String(index),
    uid: index,
    messageId: `<${index}@example.com>`,
    folder: 'INBOX',
    subject: `Subject ${index}`,
    from: { name: `Sender ${index}`, address: `s${index}@example.com` },
    to: [{ name: 'Me', address: 'me@example.com' }],
    date: '2026-10-06T10:00:00.000Z',
    timestamp: 1,
    read: false,
    starred: false,
    snippet: 'preview'
  }
}

describe('widget sender formatting', () => {
  it('renders the sender name or address instead of [object Object]', () => {
    expect(formatWidgetSender({ name: 'Ana Ribeiro', address: 'ana@example.com' })).toBe('Ana Ribeiro')
    expect(formatWidgetSender({ name: '', address: 'ana@example.com' })).toBe('ana@example.com')
    expect(formatWidgetSender('raw@example.com')).toBe('raw@example.com')
    expect(formatWidgetSender(null)).toBe('Unknown')
  })
})

describe('fetchUnreadWidgetEmails', () => {
  it('honors the requested limit and reports the server total', async () => {
    const messages = Array.from({ length: 5 }, (_, index) => makeMessage(index + 1))
    listEmailsMock.mockResolvedValue({ ok: true, messages, folder: 'INBOX', total: 42 })

    const result = await fetchUnreadWidgetEmails('acc_1', 'INBOX', 3)

    expect(result.rows).toHaveLength(3)
    expect(result.total).toBe(42)
    expect(result.rows[0].from).toBe('Sender 1')
    expect('date' in result.rows[0]).toBe(false)
    expect(emailApi.listEmails).toHaveBeenCalledWith('INBOX', 'acc_1', 3, true, 0, false)
  })

  it('surfaces { ok: false } backend responses as errors instead of an empty inbox', async () => {
    listEmailsMock.mockResolvedValue({ ok: false, error: 'Nenhuma conta de e-mail encontrada.' })

    await expect(fetchUnreadWidgetEmails('acc_1', 'INBOX', 5)).rejects.toThrow(
      'Nenhuma conta de e-mail encontrada.'
    )

    listEmailsMock.mockResolvedValue({ ok: false })
    await expect(fetchUnreadWidgetEmails('acc_1', 'INBOX', 5)).rejects.toThrow()
  })

  it('uses localized sender and subject fallbacks for missing fields', async () => {
    const malformed = {
      ok: true,
      total: 1,
      messages: [{ id: '1', from: null, subject: null, snippet: '' }]
    } as unknown as Awaited<ReturnType<typeof emailApi.listEmails>>
    listEmailsMock.mockResolvedValue(malformed)

    const result = await fetchUnreadWidgetEmails('acc_1', 'INBOX', 5, {
      sender: 'Desconhecido',
      subject: '(Sem assunto)'
    })

    expect(result.rows[0].from).toBe('Desconhecido')
    expect(result.rows[0].subject).toBe('(Sem assunto)')
  })
})
