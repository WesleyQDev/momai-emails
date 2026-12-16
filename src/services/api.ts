// src/services/api.ts
// Frontend API client to communicate with the momai-emails backend worker

import sdk from 'momai:sdk'
import { EMAIL_PAGE_SIZE } from './paging'
import type {
  AddAccountPayload,
  EmailFolder,
  EmailMessage,
  ForwardEmailPayload,
  PublicEmailAccount,
  ReplyEmailPayload,
  SaveDraftPayload,
  SendEmailPayload,
  TestAccountPayload
} from './types'

export interface CommandFailure {
  ok: false
  error?: string
  errorCode?: string
  retryable?: boolean
  persisted?: boolean
}

type CommandSuccess<T extends object> = T & {
  ok: true
  error?: string
  errorCode?: string
  retryable?: boolean
  persisted?: boolean
}

function readServerError(err: unknown): string {
  if (err && typeof err === 'object') {
    const candidate = err as {
      response?: { data?: { error?: unknown; message?: unknown } }
      message?: unknown
    }
    const data = candidate.response?.data
    for (const value of [data?.error, data?.message, candidate.message]) {
      if (typeof value === 'string' && value) return value
    }
  }
  if (typeof err === 'string' && err) return err
  return String(err)
}

export async function executeCommand<T extends { ok: boolean; error?: string }>(
  toolName: string,
  args: object = {},
  timeoutMs = 25000
): Promise<CommandSuccess<T> | CommandFailure> {
  try {
    const res = await sdk.api.post<unknown>('/extensions/momai-emails/command', {
      toolName,
      args,
      timeoutMs
    })
    const data: unknown =
      res && typeof res === 'object' && 'data' in res && res.data !== undefined ? res.data : res
    if (data && typeof data === 'object' && typeof (data as { ok?: unknown }).ok === 'boolean') {
      // The worker is an untyped IPC boundary; validate the shape before
      // trusting the tool-specific payload.
      return data as CommandSuccess<T> | CommandFailure
    }
    throw new Error('invalid_worker_response')
  } catch (err: unknown) {
    const serverError = readServerError(err)
    console.error(`[momai-emails:api] Command ${toolName} failed:`, serverError)
    return { ok: false, error: serverError }
  }
}

export const emailApi = {
  // Accounts
  listAccounts: () =>
    executeCommand<{
      ok: true
      accounts: PublicEmailAccount[]
      total?: number
    }>('list_accounts'),
  addAccount: (data: AddAccountPayload) =>
    executeCommand<{
      ok: true
      account?: PublicEmailAccount
      persisted?: boolean
    }>('add_account', data, 25000),
  removeAccount: (accountId: string) =>
    executeCommand<{ ok: true; persisted?: boolean }>('remove_account', { accountId }),
  setActiveAccount: (accountId: string) =>
    executeCommand<{ ok: true; persisted?: boolean }>('set_active_account', { accountId }),
  testAccount: (data: TestAccountPayload) =>
    executeCommand<{ ok: true }>('test_account', data, 20000),
  // Remembered password for the connection form autofill (encrypted at rest by the worker)
  getRememberedPassword: (emailOrId: string) =>
    executeCommand<{ ok: true; password?: string }>('get_remembered_password', { email: emailOrId }),
  forgetRememberedPassword: (emailOrId: string) =>
    executeCommand<{ ok: true; persisted?: boolean }>('forget_remembered_password', {
      email: emailOrId
    }),

  // Folders & Messages
  listFolders: (accountId?: string) =>
    executeCommand<{ ok: true; folders: EmailFolder[] }>('list_folders', { accountId }, 45000),
  listEmails: (
    folder = 'INBOX',
    accountId?: string,
    limit = EMAIL_PAGE_SIZE,
    unreadOnly = false,
    offset = 0,
    includeCategories = true,
    category?: string
  ) =>
    executeCommand<{
      ok: true
      messages: EmailMessage[]
      folder: string
      hasMore?: boolean
      total?: number
    }>(
      'list_emails',
      {
        folder,
        accountId,
        limit,
        unreadOnly,
        offset,
        includeCategories,
        category
      },
      45000
    ),
  readEmail: (messageId: string, folder = 'INBOX', accountId?: string, markRead = true) =>
    executeCommand<{ ok: true; email: EmailMessage }>(
      'read_email',
      { messageId, folder, accountId, markRead },
      20000
    ),
  openAttachment: (data: {
    messageId: string | number
    filename?: string
    folder?: string
    accountId?: string
  }) =>
    executeCommand<{
      ok: true
      path?: string
      filename?: string
      cancelled?: boolean
    }>('open_attachment', data, 60000),
  saveAttachment: (data: {
    messageId: string | number
    filename?: string
    folder?: string
    accountId?: string
  }) =>
    executeCommand<{
      ok: true
      savedPath?: string
      filename?: string
      cancelled?: boolean
    }>('save_attachment', data, 120000),
  getAttachmentPreview: (data: {
    messageId: string | number
    filename?: string
    folder?: string
    accountId?: string
  }) =>
    executeCommand<{
      ok: true
      previewDataUrl?: string | null
      filePath?: string | null
    }>('get_attachment_preview', data, 30000),
  searchEmails: (query: string, folder = 'INBOX', accountId?: string, limit = 200) =>
    executeCommand<{
      ok: true
      messages: EmailMessage[]
      query: string
      total?: number
    }>('search_emails', { query, folder, accountId, limit }, 45000),

  // Actions
  sendEmail: (payload: SendEmailPayload) =>
    executeCommand<{ ok: true; messageId?: string }>('send_email', payload, 30000),
  saveDraft: (payload: SaveDraftPayload) =>
    executeCommand<{ ok: true; draftsFolder?: string }>('save_draft', payload, 30000),
  replyEmail: (payload: ReplyEmailPayload) =>
    executeCommand<{ ok: true; messageId?: string }>('reply_email', payload, 30000),
  forwardEmail: (payload: ForwardEmailPayload) =>
    executeCommand<{ ok: true; messageId?: string }>('forward_email', payload, 30000),
  markAsRead: (messageId: string, folder = 'INBOX', accountId?: string) =>
    executeCommand<{ ok: true }>('mark_as_read', { messageId, folder, accountId }),
  markAsUnread: (messageId: string, folder = 'INBOX', accountId?: string) =>
    executeCommand<{ ok: true }>('mark_as_unread', { messageId, folder, accountId }),
  toggleStarred: (messageId: string, starred: boolean, folder = 'INBOX', accountId?: string) =>
    executeCommand<{ ok: true }>('toggle_starred', { messageId, starred, folder, accountId }),
  deleteEmail: (messageId: string, folder = 'INBOX', accountId?: string) =>
    executeCommand<{ ok: true }>('delete_email', { messageId, folder, accountId }),
  moveEmail: (messageId: string, toFolder: string, fromFolder = 'INBOX', accountId?: string) =>
    executeCommand<{ ok: true }>('move_email', { messageId, toFolder, fromFolder, accountId }),

  // Notification preferences (Primary-only gate + badge window shared with the background worker)
  getNotificationPrefs: () =>
    executeCommand<{
      ok: true
      primaryOnly?: boolean
      notificationsEnabled?: boolean
      notificationsAudioEnabled?: boolean
      unreadWindowHours?: number
    }>('get_notification_prefs'),
  setNotificationPrefs: (prefs: {
    primaryOnly?: boolean
    notificationsEnabled?: boolean
    notificationsAudioEnabled?: boolean
    unreadWindowHours?: number
  }) =>
    executeCommand<{
      ok: true
      persisted?: boolean
      primaryOnly?: boolean
      notificationsEnabled?: boolean
      notificationsAudioEnabled?: boolean
      unreadWindowHours?: number
    }>('set_notification_prefs', prefs),

  // Custom profile photos (persisted in host storage so they survive restarts)
  getAvatar: (accountId: string, email?: string) =>
    executeCommand<{ ok: true; avatar?: string | null }>('get_avatar', { accountId, email }),
  setAvatar: (accountId: string, avatar: string) =>
    executeCommand<{ ok: true; persisted?: boolean }>('set_avatar', { accountId, avatar }),
  removeAvatar: (accountId: string) =>
    executeCommand<{ ok: true; persisted?: boolean }>('remove_avatar', { accountId }),

  sync: () => executeCommand<{ ok: true }>('sync')
}
