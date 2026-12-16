// src/services/types.ts
// Shared types for MomAI E-mails

import type { ProviderId } from './providers'

export interface EmailAddress {
  name: string
  address: string
}

export interface EmailAttachment {
  id?: string
  filename: string
  contentType: string
  size: number
  contentId?: string
  localPath?: string
  previewDataUrl?: string
  base64Data?: string
}

export interface EmailMessage {
  id: string // UID or internal id
  uid: number
  messageId: string
  inReplyTo?: string
  accountId?: string
  folder: string
  subject: string
  from: EmailAddress
  to: EmailAddress[]
  cc?: EmailAddress[]
  bcc?: EmailAddress[]
  replyTo?: EmailAddress[]
  date: string
  timestamp: number
  read: boolean
  starred: boolean
  draft?: boolean
  labels?: string[]
  /** Real category resolved by the server (Gmail), when available. */
  category?: 'primary' | 'promotions' | 'social' | 'updates'
  snippet: string
  text?: string
  html?: string
  hasAttachments?: boolean
  attachments?: EmailAttachment[]
}

export interface EmailFolder {
  path: string
  name: string
  role?: 'inbox' | 'important' | 'sent' | 'drafts' | 'trash' | 'junk' | 'archive' | 'starred' | 'all' | 'custom'
  unreadCount: number
  totalCount: number
  unreadToday?: number
  unreadWindow?: number
  totalUnread?: number
}

export interface EmailAccountConfig {
  id: string
  name: string
  email: string
  provider: ProviderId
  password?: string // only in worker memory/encrypted storage, never sent to UI!
  imap: {
    host: string
    port: number
    secure: boolean
    user?: string
  }
  smtp: {
    host: string
    port: number
    secure: boolean
    requireTLS?: boolean
    user?: string
  }
  createdAt: number
  updatedAt: number
  active: boolean
  status: 'connected' | 'error' | 'connecting' | 'idle'
  lastError?: string
  unreadCount?: number
  avatar?: string
}

export type PublicEmailAccount = Omit<EmailAccountConfig, 'password'>

export interface OutgoingAttachment {
  id?: string
  filename: string
  contentType?: string
  size?: number
  previewUrl?: string
  base64Data?: string
  /** Data URL / base64 accepted by the worker send/draft tools. */
  content?: string
  /** Local path inside the extension attachment cache (validated by the worker). */
  path?: string
  localPath?: string
  contentId?: string
  cid?: string
}

export interface AddAccountServerConfig {
  host?: string
  port?: number
  secure?: boolean
  requireTLS?: boolean
  user?: string
}

export interface AddAccountPayload {
  id?: string
  name?: string
  email: string
  password: string
  provider?: ProviderId
  rememberPassword?: boolean
  allowPrivateHost?: boolean
  imap?: AddAccountServerConfig
  smtp?: AddAccountServerConfig
}

export interface TestAccountPayload {
  email: string
  password: string
  provider?: ProviderId
  allowPrivateHost?: boolean
  imap?: AddAccountServerConfig
  smtp?: AddAccountServerConfig
}

export interface SendEmailPayload {
  accountId?: string
  to: string
  subject: string
  body: string
  isHtml?: boolean
  cc?: string
  bcc?: string
  inReplyTo?: string
  references?: string
  attachments?: OutgoingAttachment[]
  draftId?: string
  draftFolder?: string
  draftUid?: number
}

export interface SaveDraftPayload extends Partial<SendEmailPayload> {
  accountId?: string
  body: string
  replaceUid?: number
  replaceFolder?: string
}

export interface ReplyEmailPayload {
  messageId?: string
  id?: string
  uid?: string | number
  body: string
  accountId?: string
  folder?: string
  isHtml?: boolean
  replyAll?: boolean
}

export interface ForwardEmailPayload {
  messageId?: string
  id?: string
  uid?: string | number
  to: string
  comment?: string
  accountId?: string
  folder?: string
}
