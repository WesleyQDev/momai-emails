// @vitest-environment jsdom
import type { ComponentProps } from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('momai:sdk', () => ({ default: {} }))

import { EmailReader } from '../src/components/EmailReader'
import type { EmailMessage } from '../src/services/types'
import { setGlobalLocale, setGlobalSdk } from './helpers/globals'

function makeEmail(overrides: Partial<EmailMessage> = {}): EmailMessage {
  return {
    id: '1',
    uid: 1,
    messageId: '<m1@example.com>',
    folder: 'INBOX',
    subject: 'Links',
    from: { name: 'Ada', address: 'ada@example.com' },
    to: [{ name: 'Bob', address: 'bob@example.com' }],
    date: '2026-09-22T10:00:00.000Z',
    timestamp: 1790071200000,
    read: true,
    starred: false,
    snippet: 'hi',
    text: 'https://example.com/primeiro e https://example.org/segundo',
    ...overrides
  }
}

function renderReader(
  email: EmailMessage,
  overrides: Partial<ComponentProps<typeof EmailReader>> = {}
) {
  return render(
    <EmailReader
      email={email}
      loading={false}
      onBack={() => {}}
      onReply={() => {}}
      onForward={() => {}}
      onDelete={() => {}}
      onMarkUnread={() => {}}
      onQuickSendReply={async () => true}
      {...overrides}
    />
  )
}

describe('EmailReader linkifier interaction', () => {
  beforeEach(() => {
    setGlobalLocale('en-US')
  })

  afterEach(() => {
    vi.restoreAllMocks()
    setGlobalSdk(undefined)
    cleanup()
  })

  it('renders every URL as an anchor and opens it safely on click', () => {
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null)
    const { rerender } = renderReader(makeEmail())

    const first = screen.getByRole('link', { name: 'https://example.com/primeiro' })
    const second = screen.getByRole('link', { name: 'https://example.org/segundo' })
    expect(first.getAttribute('href')).toBe('https://example.com/primeiro')
    expect(second.getAttribute('href')).toBe('https://example.org/segundo')

    fireEvent.click(first)
    expect(openSpy).toHaveBeenCalledWith(
      'https://example.com/primeiro',
      '_blank',
      'noopener,noreferrer'
    )

    fireEvent.click(second)
    expect(openSpy).toHaveBeenCalledWith(
      'https://example.org/segundo',
      '_blank',
      'noopener,noreferrer'
    )

    // Re-rendering a different body must not carry regex state over.
    rerender(
      <EmailReader
        email={makeEmail({ text: 'https://a.co/x depois' })}
        loading={false}
        onBack={() => {}}
        onReply={() => {}}
        onForward={() => {}}
        onDelete={() => {}}
        onMarkUnread={() => {}}
        onQuickSendReply={async () => true}
      />
    )
    expect(screen.getByRole('link', { name: 'https://a.co/x' }).getAttribute('href')).toBe(
      'https://a.co/x'
    )
  })

  it('expands a collapsed thread message, fetches it and collapses again on header click', () => {
    const onSelectThreadEmail = vi.fn()
    const older = makeEmail({
      id: '1',
      uid: 1,
      messageId: '<older@example.com>',
      subject: 'Thread',
      from: { name: 'Bob', address: 'bob@example.com' },
      snippet: 'Older snippet',
      text: 'Older body text'
    })
    const latest = makeEmail({
      id: '2',
      uid: 2,
      messageId: '<latest@example.com>',
      subject: 'Thread',
      from: { name: 'Ada', address: 'ada@example.com' },
      snippet: 'Latest snippet',
      text: 'Latest body text'
    })

    renderReader(latest, {
      threadMessages: [older, latest],
      onSelectThreadEmail
    })

    // Latest starts expanded, older starts collapsed.
    expect(screen.getByText('Latest body text')).toBeTruthy()
    expect(screen.queryByText('Older body text')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: /Bob/ }))
    expect(onSelectThreadEmail).toHaveBeenCalledWith(older)
    expect(screen.getByText('Older body text')).toBeTruthy()

    // Clicking the expanded message header collapses it again.
    fireEvent.click(screen.getByText('Bob'))
    expect(screen.queryByText('Older body text')).toBeNull()
  })
})
