import { describe, expect, it, vi } from 'vitest'
import {
  formatFolderName,
  getCategoryInfo,
  normalizeLocale,
  translate
} from '../src/services/i18n'
import { getLocalizedProvider, getLocalizedProviders } from '../src/services/providers'
import ptBR from '../src/locales/pt-BR.json'
import enUS from '../src/locales/en-US.json'

type Dictionary = Record<string, string>

describe('i18n dictionaries and helpers (UI-22, UI-23)', () => {
  it('uses the JSON locale dictionaries for folders and categories in every locale', () => {
    expect(formatFolderName('INBOX', undefined, 'en-US')).toBe('Inbox')
    expect(formatFolderName('Rascunhos', undefined, 'en-US')).toBe('Drafts')
    expect(formatFolderName('[Gmail]/Todos os E-mails', undefined, 'pt-BR')).toBe('Todos os E-mails')
    expect(formatFolderName('Itens Excluídos', undefined, 'pt-BR')).toBe('Lixeira')
    expect(formatFolderName('Enviados', undefined, 'es')).toBe('Enviados')
    expect(getCategoryInfo('promotions', 'en-US')).toEqual({
      label: 'Promotions',
      description: 'Deals, news and marketing email'
    })
    expect(getCategoryInfo('promotions', 'pt-BR')).toEqual({
      label: 'Promoções',
      description: 'Ofertas, novidades e e-mails de marketing'
    })
    expect(getCategoryInfo('unknown', 'en-US')).toEqual({ label: 'unknown', description: '' })
  })

  it('normalizes locale aliases and keeps the default fallback', () => {
    expect(normalizeLocale('pt_BR')).toBe('pt-BR')
    expect(normalizeLocale('en_US')).toBe('en-US')
    expect(normalizeLocale('de-DE')).toBe('de')
    expect(normalizeLocale('fr')).toBe('fr')
    expect(normalizeLocale('it-IT')).toBe('it')
    expect(normalizeLocale(undefined)).toBe('pt-BR')
  })

  it('falls back safely and warns once per missing key in development', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const key = 'test.missing.translation.key'
      expect(translate('en-US', key)).toBe(key)
      expect(translate('en-US', key)).toBe(key)
      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn.mock.calls[0][0]).toContain(key)
    } finally {
      warn.mockRestore()
    }
  })

  it('keeps canonical share and autocomplete-delete keys without duplicate aliases', () => {
    const pt = ptBR as Dictionary
    const en = enUS as Dictionary
    for (const dict of [pt, en]) {
      expect(dict['list.share']).toBeTruthy()
      expect(dict['page.share']).toBeUndefined()
      expect(dict['contextMenu.share']).toBeUndefined()
      expect(dict['composer.autofill.delete']).toBeTruthy()
      expect(dict['composer.menu.deleteRecipient']).toBeUndefined()
      expect(dict['connect.title']).toBeTruthy()
      expect(dict['notifications.unknownSender']).toBeTruthy()
      expect(dict['notifications.noSubject']).toBeTruthy()
    }
  })

  it('localizes provider name, description and app-password label per locale', () => {
    const custom = getLocalizedProvider('custom', 'en-US')
    expect(custom.name).toBe('Custom (SMTP/IMAP)')
    expect(custom.description).toBe('Manually configure any corporate or private IMAP and SMTP server.')
    expect(custom.appPasswordDocLabel).toBe('Manual Server Setup')
    const esYahoo = getLocalizedProviders('es').yahoo
    expect(esYahoo.description).not.toBe(getLocalizedProvider('yahoo', 'pt-BR').description)
  })
})
