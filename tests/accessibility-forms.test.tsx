import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

vi.mock('momai:sdk', () => ({ default: {} }))
vi.mock('../src/components/ContextMenu', () => ({ default: () => null }))
vi.mock('../src/services/pdf-preview', () => ({ renderPdfFirstPageToDataUrl: vi.fn(async () => null) }))
vi.mock('../src/services/api', () => ({
  emailApi: {
    getAttachmentPreview: vi.fn(async () => ({ ok: false })),
    getNotificationPrefs: vi.fn(async () => ({ ok: true })),
    getRememberedPassword: vi.fn(async () => ({ ok: false })),
    getAvatar: vi.fn(async () => ({ ok: false }))
  }
}))

import { EmailList } from '../src/components/EmailList'
import { EmailComposer } from '../src/components/EmailComposer'
import { EmailReader } from '../src/components/EmailReader'
import { AttachmentBadge } from '../src/components/AttachmentBadge'
import { EmailsHeader } from '../src/components/EmailsHeader'
import { EmailSettings } from '../src/components/EmailSettings'
import { DEFAULT_EMAIL_SETTINGS } from '../src/services/settings'
import { detectProviderFromEmail, getProviderServerPreset } from '../src/services/providers'

const message = {
  id: 'p1',
  uid: 1,
  messageId: 'm1',
  folder: 'INBOX',
  subject: 'Assunto principal',
  from: { name: 'Ada', address: 'ada@example.com' },
  to: [{ name: 'Bob', address: 'bob@example.com' }],
  date: '2026-09-22',
  timestamp: Date.now(),
  read: true,
  starred: false,
  snippet: 'hi',
  text: 'hi there'
}

const testAccount = {
  id: 'acc-1',
  name: 'Me',
  email: 'me@example.com',
  provider: 'gmail' as const,
  imap: { host: 'imap.gmail.com', port: 993, secure: true },
  smtp: { host: 'smtp.gmail.com', port: 465, secure: true },
  createdAt: 0,
  updatedAt: 0,
  active: true,
  status: 'connected' as const
}

const testFolders = [
  { path: 'INBOX', name: 'Inbox', role: 'inbox' as const, unreadCount: 0, totalCount: 0 },
  { path: 'Archive', name: 'Archive', role: 'archive' as const, unreadCount: 0, totalCount: 0 }
]

describe('accessible list rows and controls (UI-24, UI-25, UI-36)', () => {
  it('exposes a real row activation button, labelled controls and focus-within actions', () => {
    const markup = renderToStaticMarkup(
      createElement(EmailList, {
        messages: [message],
        loading: false,
        activeFolder: 'INBOX',
        selectedEmailId: null,
        activeCategory: 'primary',
        onCategoryChange: () => {},
        onRefresh: () => {},
        onSelectEmail: () => {},
        onToggleStarred: () => {},
        onMarkRead: () => {},
        onMarkUnread: () => {},
        onDelete: () => {},
        onBatchDelete: () => {},
        onBatchMarkRead: () => {},
        onReply: () => {}
      })
    )

    expect(markup).toContain('aria-label="Abrir e-mail: Assunto principal"')
    expect(markup).toContain('aria-label="Selecionar e-mail: Assunto principal"')
    expect(markup).toContain('aria-label="Favoritar"')
    expect(markup).toContain('group-focus-within:flex')
    expect(markup).toContain('aria-label="Atualizar pasta"')
  })

  it('uses onChange only for the row checkbox and keeps ports as strings in Connect', () => {
    const listSource = readFileSync(
      fileURLToPath(new URL('../src/components/EmailList.tsx', import.meta.url)),
      'utf8'
    )
    const connectSource = readFileSync(
      fileURLToPath(new URL('../src/components/ConnectAccountView.tsx', import.meta.url)),
      'utf8'
    )

    expect(listSource).not.toContain('onChange={() => {}}')
    expect(connectSource).not.toContain('Number(e.target.value)')
    expect(connectSource).toContain("const [imapPort, setImapPort] = useState('993')")
    expect(connectSource).toContain("const [smtpPort, setSmtpPort] = useState('587')")
    expect(connectSource).toContain('autoComplete="email"')
    expect(connectSource).toContain('autoComplete="current-password"')
    expect(connectSource).toContain('htmlFor="connect-email"')
    expect(connectSource).toContain('htmlFor="connect-password"')
    expect(connectSource).toContain("t('connect.showPassword')")
    expect(connectSource).toContain("t('connect.hidePassword')")
  })

  it('renders Connect server presets with secure/TLS flags for both selection and detection', () => {
    const preset = getProviderServerPreset('outlook')
    expect(preset).toEqual({
      imapHost: 'outlook.office365.com',
      imapPort: '993',
      imapSecure: true,
      smtpHost: 'smtp-mail.outlook.com',
      smtpPort: '587',
      smtpSecure: false,
      smtpRequireTLS: true
    })
    expect(getProviderServerPreset(detectProviderFromEmail('me@outlook.com'))).toEqual(preset)
  })
})

describe('accessible dialogs, labels and attachment cards (UI-24, UI-25, UI-26, UI-36)', () => {
  it('labels the composer dialog, fields and editor', () => {
    const markup = renderToStaticMarkup(
      createElement(EmailComposer, {
        isOpen: true,
        accounts: [testAccount],
        activeAccountId: 'acc-1',
        onClose: () => {},
        onSend: async () => ({ ok: true })
      })
    )

    expect(markup).toContain('role="dialog"')
    expect(markup).toContain('aria-label="Nova Mensagem"')
    expect(markup).toContain('for="composer-from"')
    expect(markup).toContain('id="composer-from"')
    expect(markup).toContain('for="composer-to"')
    expect(markup).toContain('id="composer-to"')
    expect(markup).toContain('for="composer-subject"')
    expect(markup).toContain('id="composer-subject"')
    expect(markup).toContain('role="textbox"')
    expect(markup).toContain('aria-label="Corpo da mensagem"')
    expect(markup).toContain('aria-label="Anexar arquivos"')
    expect(markup).toContain('aria-label="Descartar rascunho"')
  })

  it('renders attachment cards with real keyboard-operable buttons and accessible names', () => {
    const markup = renderToStaticMarkup(
      createElement(AttachmentBadge, {
        attachment: { filename: 'foto.png', contentType: 'image/png', size: 2048 },
        variant: 'card',
        messageId: 'p1',
        onOpen: () => {},
        onSave: () => {}
      })
    )

    expect(markup).not.toContain('role="button"')
    expect(markup).toContain('aria-label="foto.png — Clique para abrir com o aplicativo padrão do computador"')
    expect(markup).toContain('aria-label="Abrir com o aplicativo padrão do computador"')
    expect(markup).toContain('aria-label="Fazer download / Salvar como..."')
    expect(markup).toContain('aria-label="Salvar como..."')
    expect(markup).toContain('group-focus-within/card:opacity-100')
  })

  it('labels icon-only reader toolbar actions and exposes the move menu semantics', () => {
    const markup = renderToStaticMarkup(
      createElement(EmailReader, {
        email: message,
        loading: false,
        onBack: () => {},
        onReply: () => {},
        onForward: () => {},
        onDelete: () => {},
        onMarkUnread: () => {},
        onQuickSendReply: async () => true,
        onToggleStarred: () => {},
        onMove: () => {},
        folders: testFolders
      })
    )

    expect(markup).toContain('aria-label="Voltar"')
    expect(markup).toContain('aria-label="Marcar como não lido"')
    expect(markup).toContain('aria-label="Excluir mensagem"')
    expect(markup).toContain('aria-haspopup="menu"')
    expect(markup).toContain('aria-expanded="false"')
  })

  it('keeps settings controls outside labels and exposes expanded profile state', () => {
    const settingsMarkup = renderToStaticMarkup(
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
    expect(settingsMarkup).not.toContain('<label')
    expect(settingsMarkup).toContain('aria-label="Voltar"')

    const headerMarkup = renderToStaticMarkup(
      createElement(EmailsHeader, {
        accounts: [
          {
            ...testAccount,
            id: 'gmail-1',
            name: 'Wesley',
            email: 'wesley@gmail.com'
          }
        ],
        activeAccountId: 'gmail-1',
        onSelectAccount: () => {},
        onOpenAddModal: () => {},
        onRemoveAccount: () => {},
        onOpenSettings: () => {}
      })
    )
    expect(headerMarkup).toContain('aria-expanded="false"')
    expect(headerMarkup).toContain('aria-label="Configurações"')
  })
})
