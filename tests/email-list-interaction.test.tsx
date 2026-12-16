// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('momai:sdk', () => ({ default: {} }))
vi.mock('../src/components/ContextMenu', () => ({ default: () => null }))
vi.mock('../src/services/pdf-preview', () => ({ renderPdfFirstPageToDataUrl: vi.fn(async () => null) }))

import { EmailList } from '../src/components/EmailList'
import type { EmailMessage } from '../src/services/types'
import { setGlobalLocale, setGlobalSdk } from './helpers/globals'

function makeMessage(overrides: Partial<EmailMessage> = {}): EmailMessage {
  return {
    id: '1',
    uid: 1,
    messageId: '<m1@example.com>',
    folder: 'INBOX',
    subject: 'Hello',
    from: { name: 'Ada', address: 'ada@example.com' },
    to: [{ name: 'Bob', address: 'bob@example.com' }],
    date: '2026-09-22T10:00:00.000Z',
    timestamp: Date.parse('2026-09-22T10:00:00.000Z'),
    read: true,
    starred: false,
    snippet: 'hi',
    text: 'hi there',
    ...overrides
  }
}

const primaryMessage = makeMessage({
  id: 'p1',
  messageId: '<mp1@example.com>',
  subject: 'Primary subject',
  from: { name: 'Ada', address: 'ada@example.com' },
  category: 'primary'
})
const unreadPrimary = makeMessage({
  id: 'p2',
  uid: 2,
  messageId: '<mp2@example.com>',
  subject: 'Unread primary',
  from: { name: 'Grace', address: 'grace@example.com' },
  read: false,
  category: 'primary'
})
const promoMessage = makeMessage({
  id: 'pr1',
  uid: 3,
  messageId: '<mpr1@example.com>',
  subject: 'Promotional subject',
  from: { name: 'Store', address: 'marketing@store.example.com' },
  category: 'promotions'
})

function makeProps() {
  return {
    messages: [primaryMessage, unreadPrimary, promoMessage],
    loading: false,
    activeFolder: 'INBOX',
    selectedEmailId: null,
    onRefresh: vi.fn(),
    onSelectEmail: vi.fn(),
    onToggleStarred: vi.fn(),
    onMarkRead: vi.fn(),
    onMarkUnread: vi.fn(),
    onDelete: vi.fn(),
    onBatchDelete: vi.fn(),
    onBatchMarkRead: vi.fn(),
    activeCategory: 'primary' as const,
    onCategoryChange: vi.fn()
  }
}

function renderList(overrides: Partial<ReturnType<typeof makeProps>> = {}) {
  const props = { ...makeProps(), ...overrides }
  return { ...render(<EmailList {...props} />), props }
}

describe('EmailList interactions', () => {
  beforeEach(() => {
    setGlobalLocale('en-US')
  })

  afterEach(() => {
    setGlobalSdk(undefined)
    cleanup()
  })

  it('activates a row through a focusable native button without selecting on star click', () => {
    const { props } = renderList()

    const rowButton = screen.getByRole('button', { name: 'Open email: Primary subject' })
    expect(rowButton.tagName).toBe('BUTTON')
    expect(rowButton.getAttribute('type')).toBe('button')
    rowButton.focus()
    expect(document.activeElement).toBe(rowButton)

    fireEvent.click(rowButton)
    expect(props.onSelectEmail).toHaveBeenCalledTimes(1)
    expect(props.onSelectEmail).toHaveBeenCalledWith(primaryMessage)

    fireEvent.click(screen.getAllByRole('button', { name: 'Star' })[0])
    expect(props.onToggleStarred).toHaveBeenCalledWith('p1', false)
    expect(props.onSelectEmail).toHaveBeenCalledTimes(1)
  })

  it('toggles per-row selection and runs batch actions on the selected ids only', () => {
    const { props } = renderList()

    fireEvent.click(screen.getByRole('checkbox', { name: 'Select email: Primary subject' }))
    expect(screen.getByText('1 selected')).toBeTruthy()

    // The batch toolbar comes before the row hover actions in DOM order.
    fireEvent.click(screen.getAllByRole('button', { name: 'Mark as read' })[0])
    expect(props.onBatchMarkRead).toHaveBeenCalledWith(['p1'])
    expect(screen.queryByText('1 selected')).toBeNull()

    fireEvent.click(screen.getByRole('checkbox', { name: 'Select all' }))
    expect(screen.getByText('2 selected')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Delete selected' }))
    expect(props.onBatchDelete).toHaveBeenCalledWith(['p1', 'p2'])
  })

  it('filters unread messages with the toolbar toggle', () => {
    const { props } = renderList()

    fireEvent.click(screen.getByRole('button', { name: 'Unread' }))
    expect(screen.queryByText('Primary subject')).toBeNull()
    expect(screen.getByText('Unread primary')).toBeTruthy()
    expect(props.onSelectEmail).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Unread' }))
    expect(screen.getByText('Primary subject')).toBeTruthy()
  })

  it('switches categories through the controlled parent and clears stale selection', () => {
    const { props, rerender } = renderList()

    fireEvent.click(screen.getByRole('checkbox', { name: 'Select email: Primary subject' }))
    expect(screen.getByText('1 selected')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: /Promotions/ }))
    expect(props.onCategoryChange).toHaveBeenCalledWith('promotions')

    rerender(<EmailList {...props} activeCategory="promotions" />)
    expect(screen.getByText('Promotional subject')).toBeTruthy()
    expect(screen.queryByText('Primary subject')).toBeNull()
    expect(screen.queryByText('1 selected')).toBeNull()
  })
})
