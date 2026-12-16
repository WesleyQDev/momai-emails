// src/services/providers.ts
// Presets and metadata for known email providers

import { translate, type ExtensionLocale } from './i18n'

export type ProviderId = 'gmail' | 'outlook' | 'hotmail' | 'yahoo' | 'custom'

export interface ProviderConfig {
  id: ProviderId
  name: string
  imap: {
    host: string
    port: number
    secure: boolean // true for 465 / 993 SSL
  }
  smtp: {
    host: string
    port: number
    secure: boolean // true for 465 SSL, false for 587 STARTTLS
    requireTLS?: boolean
  }
  appPasswordHelpUrl: string
  appPasswordDocLabel: string
  description: string
  badgeColor?: string
}

export const PROVIDERS: Record<ProviderId, ProviderConfig> = {
  gmail: {
    id: 'gmail',
    name: 'Gmail',
    imap: {
      host: 'imap.gmail.com',
      port: 993,
      secure: true
    },
    smtp: {
      host: 'smtp.gmail.com',
      port: 465,
      secure: true
    },
    appPasswordHelpUrl: 'https://myaccount.google.com/apppasswords',
    appPasswordDocLabel: 'Gerar Senha de Aplicativo no Google',
    description: 'Conecte sua conta do Google usando uma senha de app de 16 dígitos (requer verificação em duas etapas).'
  },
  outlook: {
    id: 'outlook',
    name: 'Outlook',
    imap: {
      host: 'outlook.office365.com',
      port: 993,
      secure: true
    },
    smtp: {
      host: 'smtp-mail.outlook.com',
      port: 587,
      secure: false,
      requireTLS: true
    },
    appPasswordHelpUrl: 'https://account.live.com/proofs/manage/additional',
    appPasswordDocLabel: 'Gerar Senha de Aplicativo na Microsoft',
    description: 'Conecte sua conta @outlook.com ou @live.com com sua senha de app de 16 dígitos da Microsoft.'
  },
  hotmail: {
    id: 'hotmail',
    name: 'Hotmail',
    imap: {
      host: 'outlook.office365.com',
      port: 993,
      secure: true
    },
    smtp: {
      host: 'smtp-mail.outlook.com',
      port: 587,
      secure: false,
      requireTLS: true
    },
    appPasswordHelpUrl: 'https://account.live.com/proofs/manage/additional',
    appPasswordDocLabel: 'Gerar Senha de Aplicativo no Hotmail/Microsoft',
    description: 'Conecte sua conta @hotmail.com com a senha de aplicativo de 16 dígitos da Microsoft.'
  },
  yahoo: {
    id: 'yahoo',
    name: 'Yahoo Mail',
    imap: {
      host: 'imap.mail.yahoo.com',
      port: 993,
      secure: true
    },
    smtp: {
      host: 'smtp.mail.yahoo.com',
      port: 465,
      secure: true
    },
    appPasswordHelpUrl: 'https://login.yahoo.com/account/security',
    appPasswordDocLabel: 'Gerar Senha de Aplicativo no Yahoo',
    description: 'Conecte sua conta do Yahoo gerando uma senha de app de terceiros na segurança da conta.'
  },
  custom: {
    id: 'custom',
    name: 'Personalizado (SMTP/IMAP)',
    imap: {
      host: '',
      port: 993,
      secure: true
    },
    smtp: {
      host: '',
      port: 587,
      secure: false,
      requireTLS: true
    },
    appPasswordHelpUrl: '',
    appPasswordDocLabel: 'Configuração Manual de Servidor',
    description: 'Configure manualmente qualquer servidor IMAP e SMTP corporativo ou privado.'
  }
}

export interface ProviderServerPreset {
  imapHost: string
  imapPort: string
  imapSecure: boolean
  smtpHost: string
  smtpPort: string
  smtpSecure: boolean
  smtpRequireTLS: boolean
}

/**
 * Complete server form preset (hosts, string ports and SSL/STARTTLS flags)
 * derived from a provider preset. Shared by provider selection and e-mail
 * auto-detection so both apply the exact same fields.
 */
export function getProviderServerPreset(id: ProviderId): ProviderServerPreset {
  const preset = PROVIDERS[id]
  return {
    imapHost: preset.imap.host,
    imapPort: String(preset.imap.port),
    imapSecure: preset.imap.secure,
    smtpHost: preset.smtp.host,
    smtpPort: String(preset.smtp.port),
    smtpSecure: preset.smtp.secure,
    smtpRequireTLS: preset.smtp.requireTLS ?? true
  }
}

/**
 * Return the provider preset with user-facing strings localized.
 * Static PROVIDERS values stay as pt-BR defaults for worker compatibility.
 */
export function getLocalizedProvider(id: ProviderId, locale: ExtensionLocale): ProviderConfig {
  const base = PROVIDERS[id]
  return {
    ...base,
    imap: { ...base.imap },
    smtp: { ...base.smtp },
    name: translate(locale, `providers.${id}.name`),
    description: translate(locale, `providers.${id}.description`),
    appPasswordDocLabel: translate(locale, `providers.${id}.docLabel`)
  }
}

/**
 * Return all provider presets with user-facing strings localized.
 */
export function getLocalizedProviders(locale: ExtensionLocale): Record<ProviderId, ProviderConfig> {
  return {
    gmail: getLocalizedProvider('gmail', locale),
    outlook: getLocalizedProvider('outlook', locale),
    hotmail: getLocalizedProvider('hotmail', locale),
    yahoo: getLocalizedProvider('yahoo', locale),
    custom: getLocalizedProvider('custom', locale)
  }
}

/**
 * Detect provider ID from email domain
 */
export function detectProviderFromEmail(email: string): ProviderId {
  const domain = email.split('@')[1]?.toLowerCase().trim() || ''
  if (domain.includes('gmail.com') || domain.includes('googlemail.com')) return 'gmail'
  if (domain.includes('outlook.com') || domain.includes('live.com') || domain.includes('msn.com')) return 'outlook'
  if (domain.includes('hotmail.com')) return 'hotmail'
  if (domain.includes('yahoo.com') || domain.includes('yahoo.com.br') || domain.includes('ymail.com')) return 'yahoo'
  return 'custom'
}

