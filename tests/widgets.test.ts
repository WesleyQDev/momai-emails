import { describe, expect, it, vi } from 'vitest'
import manifest from '../manifest.json'

vi.mock('momai:sdk', () => ({ default: {} }))

import EmailsUnreadWidget, {
  resolveUnreadAppearanceRowClass,
  resolveUnreadSizeLayout
} from '../src/widgets/unread'
import { getGlobalSdk, setGlobalSdk } from './helpers/globals'

describe('emails widgets manifest', () => {
  it('declares unread widget for the gallery', () => {
    const widgets = (manifest as any)?.ui?.widgets ?? []
    const types = widgets.map((w: any) => w.type)
    expect(types).toContain('momai-emails-unread-widget')
  })

  it('declares gallery setup pointing at list_accounts', () => {
    const widgets = (manifest as any)?.ui?.widgets ?? []
    const unread = widgets.find((w: any) => w.type === 'momai-emails-unread-widget')
    expect(unread?.setup?.mode).toBe('single')
    expect(unread?.setup?.optionsTool).toBe('list_accounts')
    expect(unread?.setup?.configField).toBe('accountId')
  })

  it('keeps transparency declared and localizes the widget copy in all 6 locales', () => {
    const unread = ((manifest as any)?.ui?.widgets ?? []).find(
      (w: any) => w.type === 'momai-emails-unread-widget'
    )
    expect(unread?.supportsTransparency).toBe(true)
    const locales = (manifest as any)?.locales ?? {}
    for (const locale of ['pt-BR', 'en-US', 'es', 'de', 'fr', 'it']) {
      const copy = locales[locale]?.widgets?.unread
      expect(typeof copy?.name, locale).toBe('string')
      expect(typeof copy?.description, locale).toBe('string')
      expect(Array.isArray(copy?.galleryPreview), locale).toBe(true)
    }
  })
})

describe('emails unread widget props contract (UI-34)', () => {
  it('resolves customization labels at open time instead of module load', () => {
    const original = getGlobalSdk()
    try {
      setGlobalSdk({ i18n: { getLocale: () => 'pt-BR', onLocaleChange: () => () => {} } })
      const customization = (EmailsUnreadWidget as typeof EmailsUnreadWidget & {
        customization: {
          title(): string
          options(): Array<{ label: string }>
        }
      }).customization
      expect(customization.title()).toBe('Personalizar não lidos')
      expect(customization.options()[0].label).toBe('Máximo de e-mails')

      setGlobalSdk({ i18n: { getLocale: () => 'en-US', onLocaleChange: () => () => {} } })
      expect(customization.title()).toBe('Customize unread')
      expect(customization.options()[0].label).toBe('Max emails')
    } finally {
      setGlobalSdk(original)
    }
  })

  it('honors appearance presets with transparent/accent row backgrounds', () => {
    expect(resolveUnreadAppearanceRowClass('transparent')).toContain('bg-transparent')
    expect(resolveUnreadAppearanceRowClass(undefined)).toContain('bg-bg/50')
    expect(resolveUnreadAppearanceRowClass('accent')).toContain('bg-accent/10')
  })

  it('honors size variants with distinct layout density', () => {
    const compact = resolveUnreadSizeLayout('compact_1x1')
    const expanded = resolveUnreadSizeLayout('expanded')
    expect(compact.showSnippet).toBe(false)
    expect(compact.root).not.toBe(expanded.root)
    expect(expanded.showSnippet).toBe(true)
  })
})
