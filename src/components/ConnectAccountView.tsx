// src/components/ConnectAccountView.tsx
// Full-page provider selection and account connection view with autocomplete and right-click deletion

import React, { useState, useEffect, useRef } from 'react'
import {
  ArrowLeftIcon,
  CheckCircleIcon,
  ExclamationCircleIcon,
  ArrowTopRightOnSquareIcon,
  EyeIcon,
  EyeSlashIcon,
  TrashIcon,
  UserIcon
} from '@heroicons/react/24/outline'
import { GmailIcon, OutlookIcon, YahooIcon, CustomMailIcon } from './ProviderIcons'
import { PROVIDERS, ProviderId, detectProviderFromEmail, getLocalizedProvider, getProviderServerPreset } from '../services/providers'
import { useExtensionLocale, type ExtensionLocale } from '../services/i18n'
import { emailApi } from '../services/api'
import { clampMenuPosition } from './overlay-root'
import { loadEmailSettings, saveEmailSettings } from '../services/settings'
import type { AddAccountPayload, AddAccountServerConfig } from '../services/types'

interface ConnectAccountViewProps {
  onSave: (data: AddAccountPayload) => Promise<{ ok: boolean; error?: string }>
  onCancel?: () => void
  canCancel?: boolean
}

interface AutofillProfile {
  id: string
  email: string
  name?: string
  provider: ProviderId
  /** Whether the password was saved encrypted in the worker when connecting. */
  rememberPassword?: boolean
  imap?: AddAccountServerConfig
  smtp?: AddAccountServerConfig
  savedAt: number
}

function parseAutofillServerConfig(value: unknown): AddAccountServerConfig | undefined {
  if (!value || typeof value !== 'object') return undefined
  const record = value as Record<string, unknown>
  const config: AddAccountServerConfig = {}
  if (typeof record.host === 'string') config.host = record.host
  if (typeof record.port === 'number') config.port = record.port
  if (typeof record.secure === 'boolean') config.secure = record.secure
  if (typeof record.requireTLS === 'boolean') config.requireTLS = record.requireTLS
  if (typeof record.user === 'string') config.user = record.user
  return config
}

const AUTOFILL_KEY = 'momai_emails_autofill_v1'

function getSavedProfiles(): AutofillProfile[] {
  try {
    const raw = localStorage.getItem(AUTOFILL_KEY)
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    // Security migration: older versions stored the account password in plain
    // text here. Strip it and persist the cleaned list.
    let strippedPassword = false
    const profiles: AutofillProfile[] = []
    for (const entry of parsed) {
      if (!entry || typeof entry !== 'object') continue
      const record = entry as Record<string, unknown>
      if (typeof record.password === 'string' && record.password.length > 0) strippedPassword = true
      if (typeof record.id !== 'string' || typeof record.email !== 'string') continue
      const provider =
        typeof record.provider === 'string' && record.provider in PROVIDERS
          ? (record.provider as ProviderId)
          : 'custom'
      profiles.push({
        id: record.id,
        email: record.email,
        name: typeof record.name === 'string' ? record.name : undefined,
        provider,
        rememberPassword:
          typeof record.rememberPassword === 'boolean' ? record.rememberPassword : undefined,
        imap: parseAutofillServerConfig(record.imap),
        smtp: parseAutofillServerConfig(record.smtp),
        savedAt: typeof record.savedAt === 'number' ? record.savedAt : Date.now()
      })
    }
    if (strippedPassword) {
      try {
        localStorage.setItem(AUTOFILL_KEY, JSON.stringify(profiles))
      } catch {
        // Cleanup is best effort; the password is still dropped from memory.
      }
    }
    return profiles
  } catch {
    return []
  }
}

function saveAutofillProfile(profile: Omit<AutofillProfile, 'id' | 'savedAt'>): AutofillProfile[] {
  try {
    const existing = getSavedProfiles()
    const filtered = existing.filter((p) => p.email.toLowerCase() !== profile.email.toLowerCase())
    const newEntry: AutofillProfile = {
      ...profile,
      id: `af_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      savedAt: Date.now()
    }
    const updated = [newEntry, ...filtered].slice(0, 10)
    localStorage.setItem(AUTOFILL_KEY, JSON.stringify(updated))
    return updated
  } catch {
    return []
  }
}

function deleteAutofillProfile(id: string): AutofillProfile[] {
  try {
    const existing = getSavedProfiles()
    const updated = existing.filter((p) => p.id !== id)
    localStorage.setItem(AUTOFILL_KEY, JSON.stringify(updated))
    return updated
  } catch {
    return []
  }
}

type FaqInlineNode =
  | { type: 'text'; text: string }
  | { type: 'strong'; text: string }
  | { type: 'code'; text: string }
  | { type: 'link'; text: string; href: string }

const FAQ_INLINE_PATTERN = /(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\(https?:\/\/[^\s)]+\))/g
const FAQ_LINK_PATTERN = /^\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)$/

function parseFaqInline(text: string): FaqInlineNode[] {
  const nodes: FaqInlineNode[] = []
  let lastIndex = 0
  FAQ_INLINE_PATTERN.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = FAQ_INLINE_PATTERN.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push({ type: 'text', text: text.slice(lastIndex, match.index) })
    }
    const token = match[0]
    if (token.startsWith('**') && token.endsWith('**') && token.length > 4) {
      nodes.push({ type: 'strong', text: token.slice(2, -2) })
    } else if (token.startsWith('`') && token.endsWith('`') && token.length > 2) {
      nodes.push({ type: 'code', text: token.slice(1, -1) })
    } else {
      const linkMatch = FAQ_LINK_PATTERN.exec(token)
      if (linkMatch) {
        nodes.push({ type: 'link', text: linkMatch[1], href: linkMatch[2] })
      } else {
        nodes.push({ type: 'text', text: token })
      }
    }
    lastIndex = match.index + token.length
  }
  if (lastIndex < text.length) {
    nodes.push({ type: 'text', text: text.slice(lastIndex) })
  }
  return nodes
}

function renderFaqInline(text: string, keyPrefix: string): React.ReactNode[] {
  return parseFaqInline(text).map((node, index) => {
    const key = `${keyPrefix}-${index}`
    if (node.type === 'strong') {
      return (
        <strong key={key} className="text-text">
          {node.text}
        </strong>
      )
    }
    if (node.type === 'code') {
      return (
        <span key={key} className="font-mono text-text">
          {node.text}
        </span>
      )
    }
    if (node.type === 'link') {
      return (
        <a
          key={key}
          href={node.href}
          target="_blank"
          rel="noopener noreferrer"
          className="text-accent underline inline-flex items-center gap-0.5 font-medium"
        >
          {node.text}
          <ArrowTopRightOnSquareIcon className="w-3 h-3" />
        </a>
      )
    }
    return <React.Fragment key={key}>{node.text}</React.Fragment>
  })
}

interface GmailFaqStep {
  id: string
  titleKey: string
  titleMutedKey?: string
  titleAfterKey?: string
  itemKeys: readonly string[]
  guideKey: string
  tipLabelKey?: string
  tipKey?: string
}

const GMAIL_FAQ_STEPS: readonly GmailFaqStep[] = [
  {
    id: 'step1',
    titleKey: 'connect.gmailFaq.step1TitleBefore',
    titleMutedKey: 'connect.gmailFaq.step1TitleMuted',
    titleAfterKey: 'connect.gmailFaq.step1TitleAfter',
    itemKeys: [
      'connect.gmailFaq.step1Item1',
      'connect.gmailFaq.step1Item2',
      'connect.gmailFaq.step1Item3'
    ],
    guideKey: 'connect.gmailFaq.step1Guide',
    tipLabelKey: 'connect.gmailFaq.step1TipLabel',
    tipKey: 'connect.gmailFaq.step1Tip'
  },
  {
    id: 'step2',
    titleKey: 'connect.gmailFaq.step2Title',
    itemKeys: [
      'connect.gmailFaq.step2Item1',
      'connect.gmailFaq.step2Item2',
      'connect.gmailFaq.step2Item3'
    ],
    guideKey: 'connect.gmailFaq.step2Guide'
  }
]

export const ConnectAccountView: React.FC<ConnectAccountViewProps> = ({
  onSave,
  onCancel,
  canCancel = false
}) => {
  const { locale, t } = useExtensionLocale()
  const [selectedProvider, setSelectedProvider] = useState<ProviderId | null>(null)

  // Form states (ordered: Email -> Password -> Display Name)
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [name, setName] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [rememberCredentials, setRememberCredentials] = useState(true)
  const [notifyOnNewEmails, setNotifyOnNewEmails] = useState(false)

  // Custom IMAP/SMTP fields. Ports stay as strings until submit so clearing
  // the field does not silently become 0.
  const [imapHost, setImapHost] = useState('')
  const [imapPort, setImapPort] = useState('993')
  const [imapSecure, setImapSecure] = useState(true)
  const [smtpHost, setSmtpHost] = useState('')
  const [smtpPort, setSmtpPort] = useState('587')
  const [smtpSecure, setSmtpSecure] = useState(false)
  const [smtpRequireTLS, setSmtpRequireTLS] = useState(true)

  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [success, setSuccess] = useState(false)

  // Autocomplete / autofill states
  const [savedProfiles, setSavedProfiles] = useState<AutofillProfile[]>([])
  const [showAutofill, setShowAutofill] = useState(false)
  const [contextMenu, setContextMenu] = useState<{ visible: boolean; x: number; y: number; profileId: string } | null>(null)
  const emailInputRef = useRef<HTMLInputElement>(null)
  const autofillRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    setSavedProfiles(getSavedProfiles())
    // Reflect the real worker preference (the old checkbox wrote a localStorage
    // key nobody read, so it never controlled notifications).
    let cancelled = false
    emailApi
      .getNotificationPrefs()
      .then((res) => {
        if (!cancelled && res?.ok && typeof res.notificationsEnabled === 'boolean') {
          setNotifyOnNewEmails(res.notificationsEnabled)
        }
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [])

  // Close autofill and context menu on outside click
  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (
        autofillRef.current &&
        !autofillRef.current.contains(e.target as Node) &&
        emailInputRef.current &&
        !emailInputRef.current.contains(e.target as Node)
      ) {
        setShowAutofill(false)
      }
      setContextMenu(null)
    }
    document.addEventListener('click', handleClickOutside)
    return () => document.removeEventListener('click', handleClickOutside)
  }, [])

  // Single source for applying a provider preset, including secure/STARTTLS
  // flags, shared by the provider grid and email auto-detection.
  const applyProviderPreset = (provId: ProviderId) => {
    if (!PROVIDERS[provId]) return
    const next = getProviderServerPreset(provId)
    setImapHost(next.imapHost)
    setImapPort(next.imapPort)
    setImapSecure(next.imapSecure)
    setSmtpHost(next.smtpHost)
    setSmtpPort(next.smtpPort)
    setSmtpSecure(next.smtpSecure)
    setSmtpRequireTLS(next.smtpRequireTLS)
  }

  const handleSelectProvider = (provId: ProviderId) => {
    setSelectedProvider(provId)
    setError(null)
    applyProviderPreset(provId)
  }

  const handleEmailChange = (newEmail: string) => {
    setEmail(newEmail)
    setShowAutofill(true)
    if (selectedProvider === 'custom') {
      const detected = detectProviderFromEmail(newEmail)
      if (detected && detected !== 'custom') {
        applyProviderPreset(detected)
      }
    }
  }

  // Handle selecting an autocomplete suggestion
  const handleSelectSuggestion = async (profile: AutofillProfile) => {
    setEmail(profile.email)
    if (profile.name) setName(profile.name)
    if (profile.imap) {
      if (profile.imap.host) setImapHost(profile.imap.host)
      if (profile.imap.port) setImapPort(String(profile.imap.port))
      if (typeof profile.imap.secure === 'boolean') setImapSecure(profile.imap.secure)
    }
    if (profile.smtp) {
      if (profile.smtp.host) setSmtpHost(profile.smtp.host)
      if (profile.smtp.port) setSmtpPort(String(profile.smtp.port))
      if (typeof profile.smtp.secure === 'boolean') setSmtpSecure(profile.smtp.secure)
      if (typeof profile.smtp.requireTLS === 'boolean') setSmtpRequireTLS(profile.smtp.requireTLS)
    }
    setShowAutofill(false)
    const rememberPassword = profile.rememberPassword === true
    setRememberCredentials(rememberPassword)
    if (!rememberPassword) return
    // The password never lives in localStorage: it is fetched from the
    // worker's encrypted store, which survives disconnecting the account.
    try {
      const res = await emailApi.getRememberedPassword(profile.email)
      if (res?.ok && typeof res.password === 'string' && res.password) {
        setPassword(res.password)
      }
    } catch {
      // Best effort; the user can still type the password manually.
    }
  }

  // Handle right-click on an autofill item to show context menu
  const handleItemContextMenu = (e: React.MouseEvent, profileId: string) => {
    e.preventDefault()
    e.stopPropagation()
    // Clamp to the viewport so the menu never overflows the right/bottom
    // edge when the user right-clicks near a corner.
    const viewport =
      typeof window !== 'undefined'
        ? { width: window.innerWidth, height: window.innerHeight }
        : { width: e.clientX, height: e.clientY }
    const position = clampMenuPosition(e.clientX, e.clientY, viewport)
    setContextMenu({
      visible: true,
      x: position.x,
      y: position.y,
      profileId
    })
  }

  // Delete autofill entry
  const handleDeleteSuggestion = (id: string, e?: React.MouseEvent) => {
    if (e) {
      e.stopPropagation()
      e.preventDefault()
    }
    const profile = savedProfiles.find((p) => p.id === id)
    const updated = deleteAutofillProfile(id)
    setSavedProfiles(updated)
    setContextMenu(null)
    if (profile?.email) {
      // Removing the saved entry also forgets the stored password.
      void emailApi.forgetRememberedPassword(profile.email)
    }
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!selectedProvider) return
    setError(null)
    setLoading(true)

    try {
      const payload: AddAccountPayload = {
        name: name.trim() || email.split('@')[0],
        email: email.trim(),
        // Clear the password field exactly as typed (app passwords may contain
        // significant spaces); only the email/name are trimmed.
        password,
        provider: selectedProvider,
        rememberPassword: rememberCredentials
      }

      if (selectedProvider === 'custom') {
        payload.imap = {
          host: imapHost.trim(),
          port: Number(imapPort),
          secure: imapSecure
        }
        payload.smtp = {
          host: smtpHost.trim(),
          port: Number(smtpPort),
          secure: smtpSecure,
          requireTLS: smtpRequireTLS
        }
      }

      const res = await onSave(payload)
      if (!res.ok) {
        setError(res.error || t('connect.errorFallback'))
      } else {
        // Autofill keeps only non-secret fields in localStorage (address,
        // name, servers). The password itself is stored encrypted by the
        // worker; `rememberPassword` only records whether it should be
        // fetched when this entry is selected again.
        const updated = saveAutofillProfile({
          email: email.trim(),
          name: name.trim(),
          provider: selectedProvider,
          rememberPassword: rememberCredentials,
          imap: selectedProvider === 'custom' ? payload.imap : undefined,
          smtp: selectedProvider === 'custom' ? payload.smtp : undefined
        })
        setSavedProfiles(updated)

        // Persist the native-notification choice in the worker, where the
        // background poller actually emits notifications, and mirror it in the
        // shared settings so the page does not overwrite it on next launch.
        try {
          await emailApi.setNotificationPrefs({ notificationsEnabled: notifyOnNewEmails })
          saveEmailSettings({ ...loadEmailSettings(), notificationsEnabled: notifyOnNewEmails })
        } catch {}

        setSuccess(true)
      }
    } catch (err: unknown) {
      const message =
        err && typeof err === 'object' && 'message' in err && typeof err.message === 'string'
          ? err.message
          : ''
      setError(message || t('connect.unexpected'))
    } finally {
      setLoading(false)
    }
  }

  // 1. STEP 1: Provider selection grid (matching the user design)
  if (!selectedProvider) {
    return (
      <div className="w-full h-full flex flex-col items-center justify-center p-6 bg-bg text-text select-none animate-fade-in relative">
        {canCancel && onCancel && (
          <button
            type="button"
            onClick={onCancel}
            className="absolute top-6 left-6 flex items-center gap-2 px-3 py-1.5 rounded-lg border border-border text-xs text-text-muted hover:text-text hover:bg-card transition-all"
          >
            <ArrowLeftIcon className="w-3.5 h-3.5" />
            <span>{t('connect.backToInbox')}</span>
          </button>
        )}

        {/* Header Title */}
        <div className="text-center mb-10">
          <h1 className="text-3xl md:text-4xl font-extrabold tracking-tight text-text mb-2 font-sans">
            {t('connect.title')}
          </h1>
          <p className="text-xs text-text-muted max-w-sm mx-auto">
            {t('connect.subtitle')}
          </p>
        </div>

        {/* 2x2 Grid of Providers */}
        <div className="grid grid-cols-2 gap-5 w-full max-w-md">
          {/* Gmail */}
          <button
            type="button"
            onClick={() => handleSelectProvider('gmail')}
            className="group flex flex-col items-center justify-center p-8 rounded-2xl border-2 border-border bg-card/60 hover:bg-card hover:border-accent hover:shadow-glass-md transition-all duration-200 hover:-translate-y-1"
          >
            <div className="w-20 h-20 flex items-center justify-center mb-2 group-hover:scale-110 transition-transform duration-200">
              <GmailIcon className="w-16 h-16" />
            </div>
            <span className="text-sm font-semibold text-text group-hover:text-accent transition-colors">
              Gmail
            </span>
          </button>

          {/* Outlook */}
          <button
            type="button"
            onClick={() => handleSelectProvider('outlook')}
            className="group flex flex-col items-center justify-center p-8 rounded-2xl border-2 border-border bg-card/60 hover:bg-card hover:border-accent hover:shadow-glass-md transition-all duration-200 hover:-translate-y-1"
          >
            <div className="w-20 h-20 flex items-center justify-center mb-2 group-hover:scale-110 transition-transform duration-200">
              <OutlookIcon className="w-16 h-16" />
            </div>
            <span className="text-sm font-semibold text-text group-hover:text-accent transition-colors">
              Outlook
            </span>
          </button>

          {/* Yahoo */}
          <button
            type="button"
            onClick={() => handleSelectProvider('yahoo')}
            className="group flex flex-col items-center justify-center p-8 rounded-2xl border-2 border-border bg-card/60 hover:bg-card hover:border-accent hover:shadow-glass-md transition-all duration-200 hover:-translate-y-1"
          >
            <div className="w-20 h-20 flex items-center justify-center mb-2 group-hover:scale-110 transition-transform duration-200">
              <YahooIcon className="w-16 h-16" />
            </div>
            <span className="text-sm font-semibold text-text group-hover:text-accent transition-colors">
              Yahoo!
            </span>
          </button>

          {/* Outros */}
          <button
            type="button"
            onClick={() => handleSelectProvider('custom')}
            className="group flex flex-col items-center justify-center p-8 rounded-2xl border-2 border-border bg-card/60 hover:bg-card hover:border-accent hover:shadow-glass-md transition-all duration-200 hover:-translate-y-1"
          >
            <div className="w-20 h-20 flex items-center justify-center mb-2 group-hover:scale-110 transition-transform duration-200 text-text">
              <CustomMailIcon className="w-16 h-16" />
            </div>
            <span className="text-sm font-semibold text-text group-hover:text-accent transition-colors">
              {t('connect.other')}
            </span>
          </button>
        </div>
      </div>
    )
  }

  // 2. STEP 2: Full-screen connection view (no nested card in card)
  const preset = getLocalizedProvider(selectedProvider, locale)
  const providerNames: Record<ProviderId, string> = {
    gmail: t('providers.gmail.name'),
    outlook: t('providers.outlookFull'),
    hotmail: t('providers.hotmail.name'),
    yahoo: t('providers.yahoo.name'),
    custom: t('providers.customFull')
  }

  // Filter autofill suggestions for email input
  const suggestions = savedProfiles.filter((p) => {
    if (selectedProvider && selectedProvider !== 'custom' && p.provider !== selectedProvider) {
      const detected = detectProviderFromEmail(p.email)
      if (detected !== selectedProvider) return false
    }
    if (!email.trim()) return true
    return (
      p.email.toLowerCase().includes(email.toLowerCase()) ||
      (p.name && p.name.toLowerCase().includes(email.toLowerCase()))
    )
  })

  return (
    <div className="w-full h-full flex flex-col bg-bg text-text overflow-y-auto p-6 md:p-10 animate-fade-in relative">
      <div className="w-full max-w-2xl mx-auto flex-1 flex flex-col justify-start space-y-6">
        {/* Top Header & Navigation */}
        <div className="flex items-center justify-between pb-4 border-b border-border">
          <button
            type="button"
            onClick={() => setSelectedProvider(null)}
            className="inline-flex items-center gap-2 text-xs font-medium text-text-muted hover:text-text px-3 py-1.5 rounded-lg border border-border bg-card hover:bg-input transition-colors"
          >
            <ArrowLeftIcon className="w-4 h-4" />
            <span>{t('connect.back')}</span>
          </button>

          <div className="flex items-center gap-3">
            <span className="text-xs font-bold text-text uppercase tracking-wider">
              {providerNames[selectedProvider]}
            </span>
            <div className="w-8 h-8 rounded-lg bg-card border border-border flex items-center justify-center p-1">
              {selectedProvider === 'gmail' && <GmailIcon className="w-6 h-6" />}
              {selectedProvider === 'outlook' && <OutlookIcon className="w-6 h-6" />}
              {selectedProvider === 'yahoo' && <YahooIcon className="w-6 h-6" />}
              {selectedProvider === 'custom' && <CustomMailIcon className="w-6 h-6 text-text" />}
            </div>
          </div>
        </div>

        {/* Title */}
        <div>
          <h2 className="text-2xl font-bold text-text">
            {t('connect.formTitle', { provider: providerNames[selectedProvider] })}
          </h2>
          <p className="text-xs text-text-muted mt-1">
            {preset.description}
          </p>
        </div>

        {/* Error Notification */}
        {error && (
          <div className="p-3.5 rounded-xl bg-input/60 border border-border text-xs text-text flex items-start gap-2.5">
            <ExclamationCircleIcon className="w-4 h-4 text-accent shrink-0 mt-0.5" />
            <div>
              <p className="font-semibold">{t('connect.errorTitle')}</p>
              <p className="text-text-muted mt-0.5">{error}</p>
            </div>
          </div>
        )}

        {/* Success Notification */}
        {success && (
          <div className="p-3.5 rounded-xl bg-input/60 border border-accent/40 text-xs text-text flex items-center gap-2.5">
            <CheckCircleIcon className="w-4 h-4 text-accent shrink-0" />
            <div>
              <p className="font-semibold text-accent">{t('connect.successTitle')}</p>
              <p className="text-text-muted mt-0.5">{t('connect.successSubtitle')}</p>
            </div>
          </div>
        )}

        {/* Form: 1. Email -> 2. Password -> 3. Display Name */}
        <form onSubmit={handleSubmit} className="space-y-4">
          {/* 1. Email with Autocomplete Dropdown */}
          <div className="relative">
            <label htmlFor="connect-email" className="block text-xs font-semibold text-text mb-1.5">
              {t('connect.email')}
            </label>
            <input
              ref={emailInputRef}
              id="connect-email"
              type="email"
              required
              autoComplete="email"
              placeholder={t(
                selectedProvider === 'gmail'
                  ? 'connect.emailPlaceholder.gmail'
                  : selectedProvider === 'outlook' || selectedProvider === 'hotmail'
                    ? 'connect.emailPlaceholder.outlook'
                    : selectedProvider === 'yahoo'
                      ? 'connect.emailPlaceholder.yahoo'
                      : 'connect.emailPlaceholder.custom'
              )}
              value={email}
              onFocus={() => setShowAutofill(true)}
              onChange={(e) => handleEmailChange(e.target.value)}
              className="w-full px-4 py-2.5 rounded-xl bg-input border border-border text-xs text-text placeholder:text-text-muted outline-none focus:outline-none focus:border-accent"
            />

            {/* Autocomplete Dropdown */}
            {showAutofill && suggestions.length > 0 && (
              <div
                ref={autofillRef}
                className="absolute left-0 right-0 top-full mt-1.5 z-50 bg-card border border-border rounded-xl shadow-glass-lg overflow-hidden py-1 max-h-56 overflow-y-auto animate-fade-in"
              >
                {suggestions.map((item) => (
                  <div
                    key={item.id}
                    onContextMenu={(e) => handleItemContextMenu(e, item.id)}
                    className="group relative flex items-center justify-between hover:bg-input transition-colors text-xs select-none"
                  >
                    <button
                      type="button"
                      onClick={() => void handleSelectSuggestion(item)}
                      className="flex flex-1 min-w-0 items-center gap-2.5 px-3.5 py-2.5 text-left cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent"
                    >
                      <div className="flex items-center gap-2.5 truncate">
                        <div className="w-6 h-6 rounded-full bg-sidebar flex items-center justify-center shrink-0 border border-border/60">
                          <UserIcon className="w-3.5 h-3.5 text-text-muted" />
                        </div>
                        <div className="truncate">
                          <span className="font-medium text-text block truncate">{item.email}</span>
                          {item.name && (
                            <span className="text-[10px] text-text-muted block truncate">{item.name}</span>
                          )}
                        </div>
                      </div>
                    </button>

                    <div className="flex items-center gap-2 shrink-0 pr-3.5">
                      <button
                        type="button"
                        onClick={(e) => handleDeleteSuggestion(item.id, e)}
                        title={t('connect.autofill.delete')}
                        aria-label={t('connect.autofill.delete')}
                        className="p-1 rounded-md text-text-muted hover:text-accent hover:bg-sidebar transition-colors opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-info"
                      >
                        <TrashIcon className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* 2. Password with generous left padding */}
          <div>
            <div className="flex items-center justify-between mb-1.5">
              <label htmlFor="connect-password" className="block text-xs font-semibold text-text">
                {t('connect.password')}
              </label>
              {preset.appPasswordHelpUrl && (
                <a
                  href={preset.appPasswordHelpUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 text-[11px] text-accent hover:underline"
                >
                  <span>{preset.appPasswordDocLabel}</span>
                  <ArrowTopRightOnSquareIcon className="w-3 h-3" />
                </a>
              )}
            </div>
            <div className="relative">
              <input
                id="connect-password"
                type={showPassword ? 'text' : 'password'}
                required
                autoComplete="current-password"
                placeholder={t(
                  selectedProvider === 'gmail'
                    ? 'connect.gmailPasswordPlaceholder'
                    : 'connect.genericPasswordPlaceholder'
                )}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="w-full pl-4 pr-11 py-2.5 rounded-xl bg-input border border-border text-xs text-text placeholder:text-text-muted outline-none focus:outline-none focus:border-accent font-mono"
              />
              <button
                type="button"
                onClick={() => setShowPassword(!showPassword)}
                className="absolute right-3.5 top-1/2 -translate-y-1/2 text-text-muted hover:text-text p-1 rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-info cursor-pointer"
                title={showPassword ? t('connect.hidePassword') : t('connect.showPassword')}
                aria-label={showPassword ? t('connect.hidePassword') : t('connect.showPassword')}
                aria-pressed={showPassword}
              >
                {showPassword ? <EyeSlashIcon className="w-4 h-4" /> : <EyeIcon className="w-4 h-4" />}
              </button>
            </div>
          </div>

          {/* 3. Display Name (opcional) */}
          <div>
            <label htmlFor="connect-display-name" className="block text-xs font-semibold text-text mb-1.5">
              {t('connect.displayName')} <span className="text-text-muted font-normal">{t('connect.optional')}</span>
            </label>
            <input
              id="connect-display-name"
              type="text"
              autoComplete="name"
              placeholder={t('connect.displayNamePlaceholder')}
              value={name}
              onChange={(e) => setName(e.target.value)}
              className="w-full px-4 py-2.5 rounded-xl bg-input border border-border text-xs text-text placeholder:text-text-muted outline-none focus:outline-none focus:border-accent"
            />
          </div>

          {/* Custom SMTP/IMAP Server Settings if "custom" selected */}
          {selectedProvider === 'custom' && (
            <div className="p-4 rounded-xl border border-border bg-sidebar/30 space-y-4 pt-3">
              <span className="text-xs font-bold text-text uppercase tracking-wider block">
                {t('connect.servers')}
              </span>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                {/* IMAP */}
                <div className="space-y-2">
                  <label htmlFor="connect-imap-host" className="text-[11px] font-semibold text-accent block">{t('connect.imap')}</label>
                  <input
                    id="connect-imap-host"
                    type="text"
                    placeholder="imap.seudominio.com"
                    value={imapHost}
                    onChange={(e) => setImapHost(e.target.value)}
                    required
                    className="w-full px-4 py-2 rounded-lg bg-input border border-border text-xs text-text"
                  />
                  <div className="flex items-center gap-3">
                    <input
                      id="connect-imap-port"
                      type="number"
                      inputMode="numeric"
                      aria-label={t('connect.imapPort')}
                      placeholder="993"
                      min={1}
                      max={65535}
                      required
                      value={imapPort}
                      onChange={(e) => setImapPort(e.target.value)}
                      className="w-24 px-3 py-1.5 rounded-lg bg-input border border-border text-xs text-text"
                    />
                    <label className="flex items-center gap-1.5 text-xs text-text-muted cursor-pointer">
                      <input
                        type="checkbox"
                        checked={imapSecure}
                        onChange={(e) => setImapSecure(e.target.checked)}
                        className="rounded border-border"
                      />
                      <span>{t('connect.sslTls')}</span>
                    </label>
                  </div>
                </div>

                {/* SMTP */}
                <div className="space-y-2">
                  <label htmlFor="connect-smtp-host" className="text-[11px] font-semibold text-accent block">{t('connect.smtp')}</label>
                  <input
                    id="connect-smtp-host"
                    type="text"
                    placeholder="smtp.seudominio.com"
                    value={smtpHost}
                    onChange={(e) => setSmtpHost(e.target.value)}
                    required
                    className="w-full px-4 py-2 rounded-lg bg-input border border-border text-xs text-text"
                  />
                  <div className="flex items-center gap-3">
                    <input
                      id="connect-smtp-port"
                      type="number"
                      inputMode="numeric"
                      aria-label={t('connect.smtpPort')}
                      placeholder="587"
                      min={1}
                      max={65535}
                      required
                      value={smtpPort}
                      onChange={(e) => setSmtpPort(e.target.value)}
                      className="w-24 px-3 py-1.5 rounded-lg bg-input border border-border text-xs text-text"
                    />
                    <label className="flex items-center gap-1.5 text-xs text-text-muted cursor-pointer">
                      <input
                        type="checkbox"
                        checked={smtpSecure}
                        onChange={(e) => setSmtpSecure(e.target.checked)}
                        className="rounded border-border"
                      />
                      <span>{t('connect.ssl')}</span>
                    </label>
                    <label className="flex items-center gap-1.5 text-xs text-text-muted cursor-pointer">
                      <input
                        type="checkbox"
                        checked={smtpRequireTLS}
                        onChange={(e) => setSmtpRequireTLS(e.target.checked)}
                        className="rounded border-border"
                      />
                      <span>{t('connect.starttls')}</span>
                    </label>
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* Checklists à esquerda */}
          <div className="pt-1 pb-1 space-y-2">
            <label className="flex items-center gap-2.5 text-xs text-text cursor-pointer select-none">
              <input
                type="checkbox"
                checked={rememberCredentials}
                onChange={(e) => setRememberCredentials(e.target.checked)}
                className="w-4 h-4 rounded border-border text-accent focus:ring-accent accent-accent"
              />
              <span>{t('connect.remember')}</span>
            </label>

            <label className="flex items-center gap-2.5 text-xs text-text cursor-pointer select-none">
              <input
                type="checkbox"
                checked={notifyOnNewEmails}
                onChange={(e) => setNotifyOnNewEmails(e.target.checked)}
                className="w-4 h-4 rounded border-border text-accent focus:ring-accent accent-accent"
              />
              <span>{t('connect.notify')}</span>
            </label>
          </div>

          {/* Submit Button */}
          <button
            type="submit"
            disabled={loading || !email || !password}
            className="w-full py-3 px-6 rounded-xl font-semibold text-xs bg-accent text-bg shadow-glass-sm hover:opacity-90 active:scale-[0.99] disabled:opacity-50 disabled:pointer-events-none transition-all flex items-center justify-center gap-2"
          >
            {loading ? (
              <>
                <div className="w-4 h-4 border-2 border-bg border-t-transparent rounded-full animate-spin" />
                <span>{t('connect.connecting')}</span>
              </>
            ) : (
              <span>{t('connect.submit')}</span>
            )}
          </button>
        </form>

        {/* Clean FAQ: Texto objetivo com links dos passos */}
        <div className="pt-6 border-t border-border text-xs text-text-muted space-y-2.5">
          <p className="font-semibold text-text">
            {t('connect.faqTitle')}
          </p>

          {selectedProvider === 'gmail' && (
            <div className="space-y-3 leading-relaxed">
              {GMAIL_FAQ_STEPS.map((step) => (
                <div key={step.id} className="space-y-2">
                  <p className="font-medium text-text">
                    {t(step.titleKey)}
                    {step.titleMutedKey && (
                      <>
                        {' '}
                        <span className="font-normal text-text-muted">{t(step.titleMutedKey)}</span>
                      </>
                    )}
                    {step.titleAfterKey ? t(step.titleAfterKey) : null}
                  </p>
                  <ol className="list-[lower-alpha] list-inside ml-3 space-y-1.5 text-text-muted">
                    {step.itemKeys.map((key) => (
                      <li key={key}>{renderFaqInline(t(key), key)}</li>
                    ))}
                  </ol>
                  <p className="ml-3 flex flex-wrap items-center gap-1">
                    {renderFaqInline(t(step.guideKey), step.guideKey)}
                  </p>
                  {step.tipLabelKey && step.tipKey && (
                    <p className="ml-3 text-[11px] leading-relaxed bg-sidebar/40 border border-border rounded-lg px-3 py-2">
                      <span className="font-semibold text-text">{t(step.tipLabelKey)}</span>{' '}
                      {renderFaqInline(t(step.tipKey), step.tipKey)}
                    </p>
                  )}
                </div>
              ))}
              <p className="text-[11px] text-text-muted border-t border-border/60 pt-2 mt-1">
                {renderFaqInline(t('connect.gmailFaq.shortcut'), 'connect.gmailFaq.shortcut')}
              </p>
            </div>
          )}

          {selectedProvider === 'outlook' && (
            <div className="space-y-1.5 leading-relaxed">
              <p>
                {t('connect.outlookFaq.step1Before')}
                <a
                  href="https://account.live.com/proofs/manage/additional"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-accent underline font-medium inline-flex items-center gap-0.5"
                >
                  {t('connect.outlookFaq.securityLink')}
                  <ArrowTopRightOnSquareIcon className="w-3 h-3" />
                </a>
                {t('connect.outlookFaq.step1After')}
              </p>
              <p>
                {t('connect.outlookFaq.step2Before')}
                <strong>{t('connect.outlookFaq.appPasswords')}</strong>
                {t('connect.outlookFaq.step2Mid')}
                <strong>{t('connect.outlookFaq.createNewPassword')}</strong>
                {t('connect.outlookFaq.step2After')}
              </p>
            </div>
          )}

          {selectedProvider === 'yahoo' && (
            <div className="space-y-1.5 leading-relaxed">
              <p>
                {t('connect.yahooFaq.step1Before')}
                <a
                  href="https://login.yahoo.com/account/security"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-accent underline font-medium inline-flex items-center gap-0.5"
                >
                  {t('connect.yahooFaq.securityLink')}
                  <ArrowTopRightOnSquareIcon className="w-3 h-3" />
                </a>
                {t('connect.yahooFaq.step1After')}
              </p>
              <p>
                {t('connect.yahooFaq.step2Before')}
                <strong>{t('connect.yahooFaq.createAppPassword')}</strong>
                {t('connect.yahooFaq.step2After')}
              </p>
            </div>
          )}

          {selectedProvider === 'custom' && (
            <div className="space-y-1.5 leading-relaxed">
              <p>{t('connect.customFaq.tip')}</p>
            </div>
          )}
        </div>
      </div>

      {/* Right-click Context Menu for Autocomplete Deletion */}
      {contextMenu && contextMenu.visible && (
        <div
          className="fixed z-60 bg-card border border-border rounded-xl shadow-glass-lg py-1 px-1 text-xs text-text animate-fade-in"
          style={{ top: contextMenu.y, left: contextMenu.x }}
          onClick={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            onClick={() => handleDeleteSuggestion(contextMenu.profileId)}
            className="w-full flex items-center gap-2 px-3 py-2 rounded-lg text-accent hover:bg-input text-left font-medium transition-colors"
          >
            <TrashIcon className="w-3.5 h-3.5" />
            <span>{t('connect.autofill.delete')}</span>
          </button>
        </div>
      )}
    </div>
  )
}
