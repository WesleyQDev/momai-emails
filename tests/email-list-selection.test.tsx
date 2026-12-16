import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

vi.mock('momai:sdk', () => ({ default: {} }))
vi.mock('../src/components/ContextMenu', () => ({ default: () => null }))
vi.mock('../src/services/pdf-preview', () => ({ renderPdfFirstPageToDataUrl: vi.fn(async () => null) }))

import { EmailList, pruneSelectedIds } from '../src/components/EmailList'

const makeMessage = (overrides: Record<string, any>) => ({
  id: '1',
  uid: 1,
  messageId: 'm1',
  folder: 'INBOX',
  subject: 'Hello',
  from: { name: 'Ada', address: 'ada@example.com' },
  to: [{ name: 'Bob', address: 'bob@example.com' }],
  date: '2026-09-22',
  timestamp: Date.now(),
  read: true,
  starred: false,
  snippet: 'hi',
  text: 'hi there',
  ...overrides
})

const primaryMessage = makeMessage({
  id: 'p1',
  messageId: 'mp1',
  subject: 'Assunto principal',
  category: 'primary'
})
const promoMessage = makeMessage({
  id: 'pr1',
  uid: 2,
  messageId: 'mpr1',
  subject: 'Assunto promocional',
  from: { name: 'Loja', address: 'marketing@loja.example.com' },
  category: 'promotions'
})

const baseProps = {
  loading: false,
  activeFolder: 'INBOX',
  selectedEmailId: null,
  onRefresh: () => {},
  onSelectEmail: () => {},
  onToggleStarred: () => {},
  onMarkRead: () => {},
  onMarkUnread: () => {},
  onDelete: () => {},
  onBatchDelete: () => {},
  onBatchMarkRead: () => {}
}

describe('EmailList controlled category', () => {
  it('shows only the messages of the category owned by the parent', () => {
    const markup = renderToStaticMarkup(
      createElement(EmailList, {
        ...baseProps,
        messages: [primaryMessage, promoMessage],
        activeCategory: 'promotions',
        onCategoryChange: () => {}
      } as any)
    )

    expect(markup).toContain('Assunto promocional')
    expect(markup).not.toContain('Assunto principal')
  })

  it('follows the parent when it switches back to primary', () => {
    const markup = renderToStaticMarkup(
      createElement(EmailList, {
        ...baseProps,
        messages: [primaryMessage, promoMessage],
        activeCategory: 'primary',
        onCategoryChange: () => {}
      } as any)
    )

    expect(markup).toContain('Assunto principal')
    expect(markup).not.toContain('Assunto promocional')
  })
})

describe('pruneSelectedIds', () => {
  it('drops selected ids that left the set (e.g. after a new search)', () => {
    const selected = new Set(['p1', 'pr1'])
    expect([...pruneSelectedIds(selected, [promoMessage])]).toEqual(['pr1'])
  })

  it('keeps the whole selection when the list only grows (load more)', () => {
    const selected = new Set(['p1'])
    expect([...pruneSelectedIds(selected, [primaryMessage, promoMessage])]).toEqual(['p1'])
  })

  it('keeps an empty selection empty', () => {
    expect(pruneSelectedIds(new Set(), [primaryMessage]).size).toBe(0)
  })
})
