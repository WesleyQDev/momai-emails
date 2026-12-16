import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('momai:sdk', () => ({
  default: {
    api: {
      post: vi.fn().mockResolvedValue({ data: { ok: true, messageId: '<msg@example.com>' } })
    }
  }
}))

import EmailShareCard, { mapShareFilesToAttachments } from '../src/share'
import { getGlobalSdk, setGlobalSdk } from './helpers/globals'

const originalSdk = getGlobalSdk()

afterEach(() => {
  setGlobalSdk(originalSdk)
})

function setLocale(locale: string): void {
  setGlobalSdk({ i18n: { getLocale: () => locale, onLocaleChange: () => () => {} } })
}

describe('share payload attachment mapping (UI-06)', () => {
  it('maps dataUrl files to content and preserves filename/contentType', () => {
    expect(
      mapShareFilesToAttachments([
        {
          name: 'photo.png',
          mimeType: 'image/png',
          dataUrl: 'data:image/png;base64,AAAA',
          path: 'C:\\tmp\\ignored.png'
        }
      ])
    ).toEqual([
      {
        filename: 'photo.png',
        contentType: 'image/png',
        content: 'data:image/png;base64,AAAA'
      }
    ])
  })

  it('maps path-only files and ignores files with neither path nor dataUrl', () => {
    expect(
      mapShareFilesToAttachments([
        { name: 'report.pdf', mimeType: 'application/pdf', path: 'C:\\docs\\report.pdf' },
        { name: 'empty.txt' }
      ])
    ).toEqual([
      {
        filename: 'report.pdf',
        contentType: 'application/pdf',
        path: 'C:\\docs\\report.pdf'
      }
    ])
  })

  it('handles missing lists and falls back to a safe filename', () => {
    expect(mapShareFilesToAttachments(undefined)).toEqual([])
    expect(mapShareFilesToAttachments([{ name: '  ', dataUrl: 'data:text/plain;base64,QQ==' }])).toEqual([
      { filename: 'anexo', content: 'data:text/plain;base64,QQ==' }
    ])
  })
})

describe('share card rendering (UI-06)', () => {
  it('renders localized copy for the active locale and exposes onClose', () => {
    setLocale('en-US')
    const markup = renderToStaticMarkup(
      createElement(EmailShareCard, {
        payload: {
          text: 'Hello there',
          files: [
            { name: 'one.pdf', path: 'C:\\one.pdf' },
            { name: 'two.pdf', path: 'C:\\two.pdf' }
          ]
        },
        onClose: () => {},
        onBack: () => {}
      })
    )

    expect(markup).toContain('Share via email')
    expect(markup).toContain('To:')
    expect(markup).toContain('Subject:')
    expect(markup).toContain('Message:')
    expect(markup).toContain('value="Shared via MomAI"')
    expect(markup).toContain('2 files attached')
    expect(markup).toContain('aria-label="Close"')
    expect(markup).toContain('Send Email')
    expect(markup).not.toContain('Compartilhar por e-mail')
    expect(markup).not.toContain('127.0.0.1')
  })

  it('renders Portuguese copy for pt-BR', () => {
    setLocale('pt-BR')
    const markup = renderToStaticMarkup(
      createElement(EmailShareCard, {
        payload: { text: 'Olá' },
        onClose: () => {},
        onBack: () => {}
      })
    )

    expect(markup).toContain('Compartilhar por e-mail')
    expect(markup).toContain('Para:')
    expect(markup).toContain('Enviar E-mail')
    expect(markup).toContain('aria-label="Fechar"')
  })
})
