import { describe, expect, it } from 'vitest'
import {
  PROVIDERS,
  detectProviderFromEmail,
  getLocalizedProvider,
  getLocalizedProviders,
  getProviderServerPreset,
  type ProviderId
} from '../src/services/providers'
import { translate, type ExtensionLocale } from '../src/services/i18n'

const PROVIDER_IDS: ProviderId[] = ['gmail', 'outlook', 'hotmail', 'yahoo', 'custom']
const NON_PT_LOCALES: ExtensionLocale[] = ['en-US', 'es', 'de', 'fr', 'it']

describe('provider detection', () => {
  it.each<[string, ProviderId]>([
    ['user@gmail.com', 'gmail'],
    ['user@googlemail.com', 'gmail'],
    ['user@outlook.com', 'outlook'],
    ['user@live.com', 'outlook'],
    ['user@msn.com', 'outlook'],
    ['user@hotmail.com', 'hotmail'],
    ['user@yahoo.com', 'yahoo'],
    ['user@yahoo.com.br', 'yahoo'],
    ['user@ymail.com', 'yahoo'],
    ['user@fakegmail.com', 'custom'],
    ['user@hotmail.com.evil.test', 'custom'],
    ['user@sub.yahoo.com', 'custom'],
    ['USER@GMAIL.COM', 'gmail'],
    ['  user@Outlook.COM  ', 'outlook'],
    ['not-an-email', 'custom'],
    ['', 'custom']
  ])('maps %s to %s', (email, expected) => {
    expect(detectProviderFromEmail(email)).toBe(expected)
  })
})

describe('provider server presets', () => {
  it.each(PROVIDER_IDS)('derives string ports and TLS defaults for %s', (id) => {
    const preset = PROVIDERS[id]
    expect(getProviderServerPreset(id)).toEqual({
      imapHost: preset.imap.host,
      imapPort: String(preset.imap.port),
      imapSecure: preset.imap.secure,
      smtpHost: preset.smtp.host,
      smtpPort: String(preset.smtp.port),
      smtpSecure: preset.smtp.secure,
      smtpRequireTLS: preset.smtp.requireTLS ?? true
    })
  })

  it('keeps SSL/TLS flags distinct between SSL providers and STARTTLS providers', () => {
    expect(getProviderServerPreset('gmail')).toMatchObject({
      imapSecure: true,
      smtpSecure: true,
      smtpRequireTLS: true
    })
    expect(getProviderServerPreset('outlook')).toMatchObject({
      imapSecure: true,
      smtpSecure: false,
      smtpRequireTLS: true
    })
    expect(getProviderServerPreset('custom')).toMatchObject({
      imapHost: '',
      smtpHost: '',
      smtpSecure: false,
      smtpRequireTLS: true
    })
  })
})

describe('provider localization', () => {
  it.each(PROVIDER_IDS)('localizes %s name, description and doc label for every locale', (id) => {
    const base = PROVIDERS[id]
    for (const locale of ['pt-BR', ...NON_PT_LOCALES] as ExtensionLocale[]) {
      const localized = getLocalizedProvider(id, locale)
      expect(localized.id).toBe(id)
      expect(localized.name).toBe(translate(locale, `providers.${id}.name`))
      expect(localized.description).toBe(translate(locale, `providers.${id}.description`))
      expect(localized.appPasswordDocLabel).toBe(translate(locale, `providers.${id}.docLabel`))
      expect(localized.name).toBeTruthy()
      expect(localized.description).toBeTruthy()
      expect(localized.appPasswordDocLabel).toBeTruthy()
    }
    // Localization must not mutate the pt-BR defaults used by the worker copy.
    expect(PROVIDERS[id]).toBe(base)
    expect(getLocalizedProvider(id, 'en-US').imap).not.toBe(base.imap)
    expect(getLocalizedProvider(id, 'en-US').imap).toEqual(base.imap)
  })

  it('returns localized entries for every provider and actually translates non-pt locales', () => {
    const en = getLocalizedProviders('en-US')
    expect(Object.keys(en).sort()).toEqual([...PROVIDER_IDS].sort())
    for (const id of PROVIDER_IDS) {
      expect(en[id].description).not.toBe(PROVIDERS[id].description)
    }
  })
})
