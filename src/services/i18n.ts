// src/services/i18n.ts
// Extension locale resolution and translation helpers.
// Uses sdk.i18n when available, with direct fallback to the host locale
// stored in localStorage, so the UI keeps working even if the SDK surface
// does not expose the i18n module yet.

import { useCallback, useSyncExternalStore } from 'react'
import type { MomAISDK } from 'momai:sdk'
import ptBRDict from '../locales/pt-BR.json'
import enUSDict from '../locales/en-US.json'
import esDict from '../locales/es.json'
import deDict from '../locales/de.json'
import frDict from '../locales/fr.json'
import itDict from '../locales/it.json'

export type ExtensionLocale = 'pt-BR' | 'en-US' | 'es' | 'de' | 'fr' | 'it'

type Dictionary = Record<string, string>

// Host contract limitation (UI-27): locale APIs (`translate`, category/folder
// formatting, `useExtensionLocale`) are synchronous during first render and
// inside `onLocaleChange` callbacks, and the host exposes no synchronous
// locale preload. Splitting the six dictionaries into async chunks would
// either block startup on a top-level await or return raw keys until the
// chunk arrives; keep them static until the host supports async locale loading.
const DICTIONARIES: Record<ExtensionLocale, Dictionary> = {
  'pt-BR': ptBRDict as Dictionary,
  'en-US': enUSDict as Dictionary,
  es: esDict as Dictionary,
  de: deDict as Dictionary,
  fr: frDict as Dictionary,
  it: itDict as Dictionary
}

const DEFAULT_LOCALE: ExtensionLocale = 'pt-BR'

export function normalizeLocale(value?: string | null): ExtensionLocale {
  if (!value) return DEFAULT_LOCALE
  const normalized = value.trim()
  if (normalized in DICTIONARIES) return normalized as ExtensionLocale
  if (normalized === 'pt_BR') return 'pt-BR'
  if (normalized === 'en_US') return 'en-US'
  const lower = normalized.toLowerCase()
  if (lower.startsWith('pt')) return 'pt-BR'
  if (lower.startsWith('en')) return 'en-US'
  if (lower.startsWith('es')) return 'es'
  if (lower.startsWith('de')) return 'de'
  if (lower.startsWith('fr')) return 'fr'
  if (lower.startsWith('it')) return 'it'
  return DEFAULT_LOCALE
}

function readSdk(): MomAISDK | null {
  try {
    // The host exposes the public SDK instance on the global object (the
    // bundle maps `momai:sdk` to the same instance in production).
    return globalThis.MomAISDK ?? null
  } catch {
    return null
  }
}

export function getExtensionLocale(): ExtensionLocale {
  try {
    const sdk = readSdk()
    const fromSdk = sdk?.i18n?.getLocale()
    if (typeof fromSdk === 'string' && fromSdk) return normalizeLocale(fromSdk)
  } catch {
    // Fall through to host storage below.
  }
  try {
    if (typeof window !== 'undefined') {
      const fromWindow = window.__MOMAI_LOCALE__
      if (typeof fromWindow === 'string' && fromWindow) return normalizeLocale(fromWindow)
      const stored = window.localStorage?.getItem('momai_locale')
      if (stored) return normalizeLocale(stored)
      if (window.navigator?.language) return normalizeLocale(window.navigator.language)
    }
  } catch {
    // Keep default locale.
  }
  return DEFAULT_LOCALE
}

export function translate(locale: ExtensionLocale, key: string, vars?: Record<string, string | number>): string {
  const dict = DICTIONARIES[locale] ?? DICTIONARIES[DEFAULT_LOCALE]
  let text = dict[key]
  if (typeof text !== 'string') {
    warnMissingKey(locale, key)
    const fallback = DICTIONARIES[DEFAULT_LOCALE][key]
    text = typeof fallback === 'string' ? fallback : key
  }
  if (vars) {
    for (const [varKey, varValue] of Object.entries(vars)) {
      text = text.replaceAll(`{${varKey}}`, String(varValue))
    }
  }
  return text
}

// Missing keys are reported once per locale/key in development. Production
// bundles keep the original key as a safe fallback without throwing.
const warnedMissingKeys = new Set<string>()

function isDevMode(): boolean {
  try {
    const meta = import.meta as ImportMeta & { env?: { DEV?: boolean } }
    if (meta.env && typeof meta.env.DEV === 'boolean') return meta.env.DEV
  } catch {
    // Ignore environments without import.meta.env (plain browser bundles).
  }
  const nodeEnv = (globalThis as { process?: { env?: { NODE_ENV?: string } } }).process?.env?.NODE_ENV
  if (typeof nodeEnv === 'string') return nodeEnv !== 'production'
  return false
}

function warnMissingKey(locale: ExtensionLocale, key: string): void {
  const signature = `${locale}:${key}`
  if (warnedMissingKeys.has(signature)) return
  warnedMissingKeys.add(signature)
  if (!isDevMode()) return
  try {
    console.warn(`[momai-emails] Missing translation key "${key}" for locale "${locale}"`)
  } catch {
    // Never let diagnostics break rendering.
  }
}

// Single external store shared by every component using useExtensionLocale.
// The host/SDK/window listeners are attached only while at least one component
// is subscribed, instead of one set per hook instance.
type LocaleListener = () => void

const localeListeners = new Set<LocaleListener>()
let cachedLocale: ExtensionLocale | null = null
let hostListenersAttached = false
let hostCleanups: Array<() => void> = []

function readSdkInstance(): MomAISDK | null {
  try {
    return readSdk()
  } catch {
    return null
  }
}

function notifyLocaleListeners(): void {
  for (const listener of Array.from(localeListeners)) {
    try {
      listener()
    } catch {
      // A broken subscriber must not prevent the others from updating.
    }
  }
}

function setCachedLocale(nextValue: string | null | undefined): void {
  const next = normalizeLocale(nextValue ?? getExtensionLocale())
  if (cachedLocale === next) return
  cachedLocale = next
  notifyLocaleListeners()
}

function attachHostLocaleListeners(): void {
  if (hostListenersAttached) return
  hostListenersAttached = true
  cachedLocale = getExtensionLocale()

  try {
    const sdk = readSdkInstance()
    if (sdk?.i18n?.onLocaleChange) {
      const off = sdk.i18n.onLocaleChange((next: string) => setCachedLocale(next))
      if (typeof off === 'function') hostCleanups.push(() => off())
    }
  } catch {
    // SDK locale subscription is optional.
  }

  if (typeof window === 'undefined') return
  const handleCustom = (event: Event) => {
    const detail = (event as CustomEvent<{ locale?: string }>).detail
    setCachedLocale(detail?.locale ?? window.__MOMAI_LOCALE__ ?? getExtensionLocale())
  }
  const handleStorage = (event: StorageEvent) => {
    if (event.key === 'momai_locale') setCachedLocale(event.newValue ?? getExtensionLocale())
  }
  window.addEventListener('momai:locale-changed', handleCustom)
  window.addEventListener('storage', handleStorage)
  hostCleanups.push(() => {
    window.removeEventListener('momai:locale-changed', handleCustom)
    window.removeEventListener('storage', handleStorage)
  })
}

function detachHostLocaleListeners(): void {
  if (!hostListenersAttached) return
  hostListenersAttached = false
  const cleanups = hostCleanups
  hostCleanups = []
  for (const cleanup of cleanups) {
    try {
      cleanup()
    } catch {
      // Ignore cleanup errors.
    }
  }
}

function subscribeLocale(listener: LocaleListener): () => void {
  const wasEmpty = localeListeners.size === 0
  localeListeners.add(listener)
  if (wasEmpty) {
    attachHostLocaleListeners()
  }
  return () => {
    localeListeners.delete(listener)
    if (localeListeners.size === 0) {
      detachHostLocaleListeners()
    }
  }
}

function getLocaleSnapshot(): ExtensionLocale {
  if (!hostListenersAttached || cachedLocale === null) {
    cachedLocale = getExtensionLocale()
  }
  return cachedLocale
}

export function useExtensionLocale(): { locale: ExtensionLocale; t: (key: string, vars?: Record<string, string | number>) => string } {
  const locale = useSyncExternalStore(subscribeLocale, getLocaleSnapshot, getLocaleSnapshot)
  const t = useCallback((key: string, vars?: Record<string, string | number>) => translate(locale, key, vars), [locale])
  return { locale, t }
}

const FOLDER_KEY_BY_NAME: Record<string, string> = {
  inbox: 'folders.inbox',
  'all mail': 'folders.all',
  all: 'folders.all',
  'todos os e-mails': 'folders.all',
  drafts: 'folders.drafts',
  draft: 'folders.drafts',
  rascunhos: 'folders.drafts',
  important: 'folders.important',
  importantes: 'folders.important',
  'sent mail': 'folders.sent',
  sent: 'folders.sent',
  'sent messages': 'folders.sent',
  enviados: 'folders.sent',
  'itens enviados': 'folders.sent',
  spam: 'folders.spam',
  junk: 'folders.spam',
  'lixo eletrônico': 'folders.spam',
  starred: 'folders.starred',
  'com estrela': 'folders.starred',
  trash: 'folders.trash',
  bin: 'folders.trash',
  'deleted items': 'folders.trash',
  'itens excluídos': 'folders.trash',
  lixeira: 'folders.trash',
  archive: 'folders.archive',
  arquivo: 'folders.archive'
}

const FOLDER_KEY_BY_ROLE: Record<string, string> = {
  inbox: 'folders.inbox',
  all: 'folders.all',
  allmail: 'folders.all',
  drafts: 'folders.drafts',
  important: 'folders.important',
  sent: 'folders.sent',
  junk: 'folders.spam',
  spam: 'folders.spam',
  starred: 'folders.starred',
  trash: 'folders.trash',
  archive: 'folders.archive'
}

function lookupTranslation(locale: ExtensionLocale, key: string): string | undefined {
  const dict = DICTIONARIES[locale]
  const direct = dict?.[key]
  if (typeof direct === 'string') return direct
  const fallback = DICTIONARIES[DEFAULT_LOCALE][key]
  return typeof fallback === 'string' ? fallback : undefined
}

export function getCategoryInfo(id: string, locale: ExtensionLocale = DEFAULT_LOCALE): { label: string; description: string } {
  const normalized = (id || '').toLowerCase()
  const label = lookupTranslation(locale, `categories.${normalized}.label`)
  const description = lookupTranslation(locale, `categories.${normalized}.description`)
  if (label !== undefined || description !== undefined) {
    return { label: label ?? id, description: description ?? '' }
  }
  return { label: id, description: '' }
}

/**
 * Format folder name for user-facing UI in the active locale.
 */
export function formatFolderName(name: string, role?: string, locale: ExtensionLocale = DEFAULT_LOCALE): string {
  if (!name) return ''
  const cleanName = name.replace(/^\[Gmail\]\/?/i, '').trim()
  const lower = cleanName.toLowerCase()

  const keyByName = FOLDER_KEY_BY_NAME[lower]
  if (keyByName) return translate(locale, keyByName)

  if (role) {
    const roleKey = FOLDER_KEY_BY_ROLE[role.toLowerCase()]
    if (roleKey) return translate(locale, roleKey)
  }

  return cleanName
}

export function formatListDate(timestamp: number, locale: ExtensionLocale = DEFAULT_LOCALE): string {
  if (!timestamp) return ''
  const msgDate = new Date(timestamp)
  const today = new Date()
  const isToday =
    msgDate.getDate() === today.getDate() &&
    msgDate.getMonth() === today.getMonth() &&
    msgDate.getFullYear() === today.getFullYear()
  if (isToday) {
    return msgDate.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })
  }
  return msgDate.toLocaleDateString(locale, { day: '2-digit', month: 'short' })
}

export function formatFullDate(timestamp: number, locale: ExtensionLocale = DEFAULT_LOCALE): string {
  if (!timestamp) return ''
  return new Date(timestamp).toLocaleString(locale, {
    weekday: 'short',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  })
}
