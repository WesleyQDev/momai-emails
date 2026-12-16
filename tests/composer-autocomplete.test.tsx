import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi, beforeEach } from 'vitest'

vi.mock('momai:sdk', () => ({ default: {} }))

import { EmailComposer } from '../src/components/EmailComposer'

describe('EmailComposer body autocomplete', () => {
  beforeEach(() => {
    try {
      localStorage.clear()
    } catch {}
  })

  it('renders EmailComposer component and contains contenteditable editor', () => {
    const markup = renderToStaticMarkup(
      createElement(EmailComposer, {
        isOpen: true,
        accounts: [
          {
            id: 'acc-1',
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
        ],
        activeAccountId: 'acc-1',
        onClose: vi.fn(),
        onSend: vi.fn().mockResolvedValue({ ok: true })
      })
    )

    expect(markup).toContain('contentEditable="true"')
    expect(markup).toContain('Nova Mensagem')
  })
})
