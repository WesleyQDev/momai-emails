// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { getExtensionLocale, normalizeLocale } from '../src/services/i18n'
import { setGlobalSdk } from './helpers/globals'

const originalNavigator = Object.getOwnPropertyDescriptor(window, 'navigator')

function setNavigatorLanguage(language: string): void {
  Object.defineProperty(window, 'navigator', {
    value: { language },
    configurable: true
  })
}

describe('getExtensionLocale host resolution', () => {
  beforeEach(() => {
    setGlobalSdk(undefined)
    Reflect.deleteProperty(window, '__MOMAI_LOCALE__')
    window.localStorage.clear()
    setNavigatorLanguage('en-US')
  })

  afterEach(() => {
    setGlobalSdk(undefined)
    Reflect.deleteProperty(window, '__MOMAI_LOCALE__')
    window.localStorage.clear()
    if (originalNavigator) Object.defineProperty(window, 'navigator', originalNavigator)
    else Reflect.deleteProperty(window, 'navigator')
  })

  it('prefers the SDK locale over window, localStorage and navigator', () => {
    setGlobalSdk({ i18n: { getLocale: () => 'de-AT', onLocaleChange: () => () => {} } })
    window.__MOMAI_LOCALE__ = 'fr-FR'
    window.localStorage.setItem('momai_locale', 'it-IT')
    setNavigatorLanguage('es-ES')

    expect(getExtensionLocale()).toBe('de')
  })

  it('falls through to window.__MOMAI_LOCALE__ when the SDK throws', () => {
    setGlobalSdk({
      i18n: {
        getLocale: () => {
          throw new Error('sdk unavailable')
        },
        onLocaleChange: () => () => {}
      }
    })
    window.__MOMAI_LOCALE__ = 'fr-CA'
    window.localStorage.setItem('momai_locale', 'it')

    expect(getExtensionLocale()).toBe('fr')
  })

  it('reads the host localStorage locale before navigator.language', () => {
    window.localStorage.setItem('momai_locale', 'es-MX')
    setNavigatorLanguage('de-DE')

    expect(getExtensionLocale()).toBe('es')
  })

  it('falls back to navigator.language and then pt-BR', () => {
    setNavigatorLanguage('it-IT')
    expect(getExtensionLocale()).toBe('it')

    setNavigatorLanguage('')
    expect(getExtensionLocale()).toBe('pt-BR')
  })

  it('normalizes an unsupported stored locale with the default fallback', () => {
    window.localStorage.setItem('momai_locale', 'ja-JP')
    expect(getExtensionLocale()).toBe('pt-BR')
    expect(normalizeLocale(getExtensionLocale())).toBe('pt-BR')
  })
})
