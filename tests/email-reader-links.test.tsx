import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

vi.mock('momai:sdk', () => ({ default: {} }))

import { EmailReader } from '../src/components/EmailReader'

const makeEmail = (text: string) => ({
  id: '1',
  uid: 1,
  messageId: 'm1',
  folder: 'INBOX',
  subject: 'Links',
  from: { name: 'Ada', address: 'ada@example.com' },
  to: [{ name: 'Bob', address: 'bob@example.com' }],
  date: '2026-09-22',
  timestamp: Date.now(),
  read: true,
  starred: false,
  snippet: 'hi',
  text
})

const renderReader = (text: string) =>
  renderToStaticMarkup(
    createElement(EmailReader, {
      email: makeEmail(text),
      loading: false,
      onBack: () => {},
      onReply: () => {},
      onForward: () => {},
      onDelete: () => {},
      onMarkUnread: () => {},
      onQuickSendReply: async () => true
    } as any)
  )

describe('EmailReader plain-text linkifier', () => {
  it('linkifies every URL in the body, not only alternating ones', () => {
    const markup = renderReader(
      'Veja https://example.com/primeiro e depois https://example.org/segundo para detalhes.'
    )

    expect(markup).toContain('href="https://example.com/primeiro"')
    expect(markup).toContain('href="https://example.org/segundo"')
  })

  it('keeps linkifying on a second render (no regex lastIndex carryover)', () => {
    const text = 'Um https://a.example/1 dois https://b.example/2 três https://c.example/3 fim'
    renderReader(text)
    const markup = renderReader(text)

    expect(markup).toContain('href="https://a.example/1"')
    expect(markup).toContain('href="https://b.example/2"')
    expect(markup).toContain('href="https://c.example/3"')
  })

  it('linkifies a short leading URL after a previous body ended with a long URL', () => {
    // Pins cross-render behaviour: linkification must not depend on any
    // regex state carried over from the previous body.
    renderReader('veja https://example.com/um-caminho-bem-longo-para-ocupar')
    const markup = renderReader('https://a.co/x depois')

    expect(markup).toContain('href="https://a.co/x"')
  })

  it('linkifies a URL at the very start of the body', () => {
    const markup = renderReader('https://start.example/inicio texto depois')

    expect(markup).toContain('href="https://start.example/inicio"')
  })
})
