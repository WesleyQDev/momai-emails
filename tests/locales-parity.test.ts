import { describe, expect, it } from 'vitest'
import ptBR from '../src/locales/pt-BR.json'
import enUS from '../src/locales/en-US.json'
import es from '../src/locales/es.json'
import de from '../src/locales/de.json'
import fr from '../src/locales/fr.json'
import itDict from '../src/locales/it.json'

type Dictionary = Record<string, string>

const LOCALES: Record<string, Dictionary> = {
  'pt-BR': ptBR as Dictionary,
  'en-US': enUS as Dictionary,
  es: es as Dictionary,
  de: de as Dictionary,
  fr: fr as Dictionary,
  it: itDict as Dictionary
}

const REFERENCE_KEYS = Object.keys(LOCALES['pt-BR']).sort()

function placeholders(value: string): string[] {
  return [...value.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort()
}

describe('locale dictionaries parity (6 locales)', () => {
  it.each(Object.keys(LOCALES))('%s has exactly the pt-BR key set', (locale) => {
    expect(Object.keys(LOCALES[locale]).sort()).toEqual(REFERENCE_KEYS)
  })

  it.each(Object.keys(LOCALES))('%s has no empty or non-string values', (locale) => {
    for (const [key, value] of Object.entries(LOCALES[locale])) {
      expect(typeof value, `${locale} ${key}`).toBe('string')
      expect(value.trim(), `${locale} ${key}`).not.toBe('')
    }
  })

  it.each(Object.keys(LOCALES))('%s keeps the same placeholders as pt-BR per key', (locale) => {
    for (const key of REFERENCE_KEYS) {
      expect(placeholders(LOCALES[locale][key]), `${locale} ${key}`).toEqual(
        placeholders(LOCALES['pt-BR'][key])
      )
    }
  })
})
