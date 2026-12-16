import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

vi.mock('momai:sdk', () => ({ default: {} }))

import { Sidebar } from '../src/components/Sidebar'
import { EmailSettings } from '../src/components/EmailSettings'
import { EmailAvatar } from '../src/components/EmailAvatar'
import {
  GMAIL_PALETTE,
  GMAIL_PALETTE_FALLBACK,
  gmailPaletteColor
} from '../src/services/gmail-palette'
import { DEFAULT_EMAIL_SETTINGS } from '../src/services/settings'

describe('shared Gmail palette (UI-18)', () => {
  it('exposes the 26-letter Gmail palette with a blue fallback', () => {
    expect(Object.keys(GMAIL_PALETTE)).toHaveLength(26)
    expect(GMAIL_PALETTE.A).toBe('#1A73E8')
    expect(GMAIL_PALETTE.Z).toBe('#E8710A')
    expect(gmailPaletteColor('alice')).toBe(GMAIL_PALETTE.A)
    expect(gmailPaletteColor('Zoe')).toBe(GMAIL_PALETTE.Z)
    expect(gmailPaletteColor('?')).toBe(GMAIL_PALETTE_FALLBACK)
    expect(gmailPaletteColor(undefined)).toBe(GMAIL_PALETTE_FALLBACK)
  })

  it('paints sender avatars from the shared palette', () => {
    const markup = renderToStaticMarkup(
      createElement(EmailAvatar, { name: 'Alice', address: 'alice@gmail.com' })
    )
    expect(markup).toContain(`background-color:${GMAIL_PALETTE.A}`)
  })
})

describe('Sidebar theme tokens (UI-17)', () => {
  it('renders compose/active folder with semantic tokens, no Gmail hexes', () => {
    const markup = renderToStaticMarkup(
      createElement(Sidebar, {
        folders: [{ path: 'INBOX', name: 'Inbox', role: 'inbox', unreadCount: 2, totalCount: 5 }],
        activeFolder: 'INBOX',
        onSelectFolder: () => {},
        onOpenCompose: () => {}
      })
    )

    expect(markup).not.toContain('#C2E7FF')
    expect(markup).not.toContain('#001d35')
    expect(markup).not.toContain('#D3E3FD')
    expect(markup).not.toContain('#0b57d0')
    expect(markup).toContain('bg-info')
    expect(markup).toContain('bg-info/15')
    expect(markup).toContain('text-info')
  })
})

describe('EmailSettings toggle (UI-18)', () => {
  it('renders the ON toggle with bg-info instead of error red', () => {
    const markup = renderToStaticMarkup(
      createElement(EmailSettings, {
        accountEmail: 'me@example.com',
        providerName: 'Gmail',
        unreadCount: 3,
        windowHours: 48,
        settings: DEFAULT_EMAIL_SETTINGS,
        syncing: false,
        onChange: () => {},
        onSync: () => {},
        onBack: () => {}
      })
    )

    expect(markup).toContain('bg-info border-info')
    expect(markup).not.toContain('bg-error border-error')
  })
})
