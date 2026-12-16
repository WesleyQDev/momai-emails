// runtime.ts
// MomAI E-mails persistent background worker
// Handles IPC execution, tool execution for Assistant, automations, and event dispatch

const path = require('node:path')
const fs = require('node:fs')

// Vitest loads the dispatcher directly to test validation/command rules. Skip
// heartbeat, boot initialization and process listeners in that environment so
// importing runtime.ts stays side-effect free.
const IS_TEST_ENV = process.env.VITEST !== undefined

// ---------- Locale helpers (inline, no external deps) ----------
const _WORKER_LOCALE: 'pt-BR' | 'en-US' | 'es' | 'de' | 'fr' | 'it' = (() => {
  const raw = (process.env.MOMAI_LOCALE || '').trim().toLowerCase()
  if (raw.startsWith('en')) return 'en-US'
  if (raw.startsWith('es')) return 'es'
  if (raw.startsWith('de')) return 'de'
  if (raw.startsWith('fr')) return 'fr'
  if (raw.startsWith('it')) return 'it'
  return 'pt-BR'
})()

const _WORKER_STRINGS = {
  'pt-BR': {
    notifications_newEmail: 'Novo e-mail',
    notifications_ttsPrefix: 'Novo e-mail de',
    notifications_unknownSender: 'Desconhecido',
    notifications_noSubject: '(Sem assunto)',
    reply_originalHeader: '--- Mensagem Original ---',
    reply_from: 'De',
    reply_date: 'Data',
    forward_header: '---------- Mensagem Encaminhada ----------',
    forward_from: 'De',
    forward_date: 'Data',
    forward_subject: 'Assunto',
    forward_to: 'Para'
  },
  'en-US': {
    notifications_newEmail: 'New email',
    notifications_ttsPrefix: 'New email from',
    notifications_unknownSender: 'Unknown',
    notifications_noSubject: '(No subject)',
    reply_originalHeader: '--- Original Message ---',
    reply_from: 'From',
    reply_date: 'Date',
    forward_header: '---------- Forwarded Message ----------',
    forward_from: 'From',
    forward_date: 'Date',
    forward_subject: 'Subject',
    forward_to: 'To'
  },
  es: {
    notifications_newEmail: 'Correo nuevo',
    notifications_ttsPrefix: 'Correo nuevo de',
    notifications_unknownSender: 'Desconocido',
    notifications_noSubject: '(Sin asunto)',
    reply_originalHeader: '--- Mensaje original ---',
    reply_from: 'De',
    reply_date: 'Fecha',
    forward_header: '---------- Mensaje reenviado ----------',
    forward_from: 'De',
    forward_date: 'Fecha',
    forward_subject: 'Asunto',
    forward_to: 'Para'
  },
  de: {
    notifications_newEmail: 'Neue E-Mail',
    notifications_ttsPrefix: 'Neue E-Mail von',
    notifications_unknownSender: 'Unbekannt',
    notifications_noSubject: '(Kein Betreff)',
    reply_originalHeader: '--- Originalnachricht ---',
    reply_from: 'Von',
    reply_date: 'Datum',
    forward_header: '---------- Weitergeleitete Nachricht ----------',
    forward_from: 'Von',
    forward_date: 'Datum',
    forward_subject: 'Betreff',
    forward_to: 'An'
  },
  fr: {
    notifications_newEmail: 'Nouvel e-mail',
    notifications_ttsPrefix: 'Nouvel e-mail de',
    notifications_unknownSender: 'Inconnu',
    notifications_noSubject: '(Sans objet)',
    reply_originalHeader: '--- Message d\'origine ---',
    reply_from: 'De',
    reply_date: 'Date',
    forward_header: '---------- Message transféré ----------',
    forward_from: 'De',
    forward_date: 'Date',
    forward_subject: 'Objet',
    forward_to: 'À'
  },
  it: {
    notifications_newEmail: 'Nuova e-mail',
    notifications_ttsPrefix: 'Nuova e-mail da',
    notifications_unknownSender: 'Sconosciuto',
    notifications_noSubject: '(Nessun oggetto)',
    reply_originalHeader: '--- Messaggio originale ---',
    reply_from: 'Da',
    reply_date: 'Data',
    forward_header: '---------- Messaggio inoltrato ----------',
    forward_from: 'Da',
    forward_date: 'Data',
    forward_subject: 'Oggetto',
    forward_to: 'A'
  }
}

type WorkerStringKey = keyof (typeof _WORKER_STRINGS)['pt-BR']

function _wtr(key: WorkerStringKey): string {
  const dictionary: Partial<Record<WorkerStringKey, string>> = _WORKER_STRINGS[_WORKER_LOCALE] || _WORKER_STRINGS['pt-BR']
  return dictionary[key] || key
}

function safeSend(msg: any) {
  try {
    if (typeof process.send === 'function') process.send(msg)
  } catch (err: any) {
    console.warn('[runtime:momai-emails] IPC send error:', err?.message || err)
  }
}

// Fatal errors are logged with the full stack. The worker stays alive (same
// policy as the WhatsApp extension): the host revives dead workers on the next
// call, but exiting here would silently stop background notifications until
// then. If the host health-check is guaranteed to restart crashes, this can be
// changed to process.exit(1).
if (!IS_TEST_ENV) {
  process.on('uncaughtException', (err) => {
    console.error('[runtime:momai-emails] Uncaught exception:', err?.stack || err)
  })
  process.on('unhandledRejection', (reason) => {
    console.error('[runtime:momai-emails] Unhandled rejection:', reason)
  })
}

// Tool argument bounds: schema limits are re-checked here so a malformed or
// hostile call can never request an unbounded amount of mail.
const TOOL_MAX_LIMIT = 500

function clampToolLimit(value: any, fallback: number): number {
  const numeric = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : fallback
  return Math.min(Math.max(1, numeric), TOOL_MAX_LIMIT)
}

function clampToolOffset(value: any): number {
  const numeric = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : 0
  return Math.max(0, numeric)
}

const { AccountManager } = require('./account-manager.ts')
const { classifyEmailCategory, shouldNotifyForCategory } = require('./email-categories.ts')
const { PROVIDERS, detectProviderFromEmail, normalizeProviderPassword } = require('./providers-data.ts')
const {
  testAccountConnection,
  listMailboxes,
  fetchMessages,
  fetchFullMessage,
  searchMessages,
  sendEmail,
  saveDraft,
  setMessageReadStatus,
  setMessageStarredStatus,
  deleteMessage,
  moveMessage,
  downloadAttachmentToFile,
  openFileWithDefaultApp,
  saveAttachmentWithDialog,
  generateDocumentThumbnail,
  isRetryableFolderReadError,
  validateMailServerConfig,
  setDiagnosticSink,
  logDiagnostic
} = require('./email-client.ts')

// Extension diagnostics belong in the host log at info level, not on stderr
// (which the host reports as an error).
setDiagnosticSink((message: string) => safeSend({ type: 'log', message }))

let storageResponseListener: ((msg: any) => void) | null = null
let ipcEmailsStorage: any = null
function getIpcEmailsStorage(): any {
  if (ipcEmailsStorage) return ipcEmailsStorage
  const { createIpcEmailsStorage } = require('./storage-ipc.ts')
  ipcEmailsStorage = createIpcEmailsStorage({
    send: (msg: any) => safeSend(msg),
    onResponse: (fn: (msg: any) => void) => {
      storageResponseListener = fn
    },
    storageDir: 'momai-emails'
  })
  return ipcEmailsStorage
}

function useHostStorage(): boolean {
  return typeof process.send === 'function'
}

const accountManager = new AccountManager(
  undefined,
  useHostStorage() ? { storage: getIpcEmailsStorage().storage } : undefined
)

// Setup event emission on new emails
accountManager.setOnNewEmail(async ({ accountId, email, totalUnread }: any) => {
  try {
    const fromStr = email.from ? (email.from.name ? `${email.from.name} <${email.from.address}>` : email.from.address) : _wtr('notifications_unknownSender')
    const toStr = Array.isArray(email.to) ? email.to.map((t: any) => t.address || t.name).join(', ') : ''

    const category = classifyEmailCategory({ from: email.from, subject: email.subject, labels: email.labels, category: email.category })
    const prefs = await accountManager.getNotificationPrefs()
    const wantsNotice = shouldNotifyForCategory(category, prefs.primaryOnly)

    // 1. Emit general new_email event (always: drives list refresh and automations)
    safeSend({
      type: 'event',
      eventType: 'new_email',
      data: {
        accountId,
        uid: email.uid,
        from: fromStr,
        to: toStr,
        subject: email.subject || _wtr('notifications_noSubject'),
        snippet: email.snippet || '',
        date: email.date,
        messageId: email.messageId || email.id,
        category,
        email: {
          ...email,
          accountId,
          category
        }
      }
    })

    // 2. Emit email_matching_filter event
    safeSend({
      type: 'event',
      eventType: 'email_matching_filter',
      data: {
        from: fromStr,
        subject: email.subject || '',
        containsKeyword: email.snippet || '',
        messageId: email.messageId || email.id
      }
    })

    // Promotions, Social and Updates stay silent when Primary-only mode is on.
    if (!wantsNotice) return

    // 3. Emit badge_update so sidebar lights up with clean red dot (no numbers)
    safeSend({
      type: 'event',
      eventType: 'badge_update',
      data: {
        extensionId: 'momai-emails',
        count: true
      }
    })

    // The user can turn native notifications off in the connection screen.
    if (prefs.notificationsEnabled === false) return

    // 4. Emit native OS notification directly from background worker
    const senderName =
      email.from && typeof email.from === 'object'
        ? email.from.name || email.from.address || _wtr('notifications_newEmail')
        : email.from || _wtr('notifications_newEmail')

    const subjectText = email.subject || _wtr('notifications_noSubject')
    const ttsText =
      prefs.notificationsAudioEnabled !== false
        ? `${_wtr('notifications_ttsPrefix')} ${senderName}: ${subjectText}`
        : undefined

    safeSend({
      type: 'event',
      eventType: 'notification',
      data: {
        title: senderName,
        body: subjectText,
        action: 'momai-emails:open',
        ...(ttsText ? { tts: ttsText } : {})
      }
    })
  } catch (err: any) {
    console.warn('[runtime:momai-emails] Failed to emit email event:', err?.message || err)
  }
})

let heartbeatTimer: any = null

function shutdownWorker(): void {
  try {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer)
      heartbeatTimer = null
    }
  } catch {}
  try {
    if (typeof accountManager.dispose === 'function') accountManager.dispose()
  } catch {}
}

if (!IS_TEST_ENV) {
  // Periodic heartbeat to NodeCore health monitor (every 30s) to prevent worker timeout/SIGTERM
  heartbeatTimer = setInterval(() => {
    safeSend({ type: 'heartbeat', timestamp: Date.now() })
  }, 30000)
  if (typeof heartbeatTimer?.unref === 'function') heartbeatTimer.unref()

  // Immediately emit ready to host-manager so the persistent worker is marked active without delay
  safeSend({ type: 'ready' })

  // Initialize manager on startup in background
  accountManager.initialize().catch((err: any) => {
    console.error('[runtime:momai-emails] Init failed:', err)
  })
}

/**
 * Folder listings are read-only and can be requested concurrently by the UI,
 * the folder pre-warmer and the category warm-up. Sharing the in-flight
 * promise keeps duplicate reads of the same page from queueing behind each
 * other on the single IMAP socket.
 */
const inFlightEmailListings = new Map<string, Promise<any>>()

/** Joins an identical in-flight listing instead of starting a duplicate read. */
function listEmailsSingleFlight(key: string, run: () => Promise<any>): Promise<any> {
  const existing = inFlightEmailListings.get(key)
  if (existing) return existing
  const task = run().finally(() => {
    inFlightEmailListings.delete(key)
  })
  inFlightEmailListings.set(key, task)
  return task
}

async function ensureAccountsLoadedForTool(): Promise<boolean> {
  if (accountManager.isAccountsLoaded()) return true
  try {
    const loaded = await accountManager.ensureAccountsLoaded()
    if (!loaded) {
      const reason = accountManager.getAccountsLoadError() || 'Armazenamento de contas indisponível.'
      logDiagnostic(`[runtime:momai-emails] Account storage load failed: ${reason}`)
      return false
    }
    return true
  } catch (err: any) {
    logDiagnostic(`[runtime:momai-emails] Account storage load failed: ${err?.message || String(err)}`)
    return false
  }
}

async function resolveAccountForTool(accountId?: string): Promise<any | null> {
  let account = accountManager.getAccountForTool(accountId)
  if (!account && !accountManager.isAccountsLoaded()) {
    const loaded = await ensureAccountsLoadedForTool()
    if (!loaded) return null
    account = accountManager.getAccountForTool(accountId)
  }
  return account
}

// Internal / UI-only handlers that must never be reached from a nested
// `command` dispatch or from assistant-originated calls. A dedicated host IPC
// origin flag is still pending coordination; context.threadId/assistantId from
// the host worker payload is used as the available assistant-origin signal.
const RUNTIME_SENSITIVE_TOOLS = new Set([
  'command',
  'get_remembered_password',
  'forget_remembered_password',
  'get_notification_prefs',
  'set_notification_prefs',
  'get_avatar',
  'set_avatar',
  'remove_avatar',
  'sync'
])

// Public non-credential tools allowed through `command` recursion.
const COMMAND_ALLOWED_TOOLS = new Set([
  'list_accounts',
  'list_folders',
  'list_emails',
  'read_email',
  'open_attachment',
  'save_attachment',
  'get_attachment_preview',
  'search_emails',
  'send_email',
  'save_draft',
  'reply_email',
  'forward_email',
  'mark_as_read',
  'mark_as_unread',
  'delete_email',
  'move_email',
  'toggle_starred'
])

function isPlainObject(value: any): boolean {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function validateStringField(
  args: any,
  field: string,
  options: { required?: boolean; nonEmpty?: boolean } = {}
): string | null {
  const value = args[field]
  if (value === undefined || value === null) {
    return options.required ? `Parâmetro '${field}' é obrigatório.` : null
  }
  if (typeof value !== 'string') return `Parâmetro '${field}' deve ser texto.`
  if (options.nonEmpty && !value.trim()) return `Parâmetro '${field}' não pode ser vazio.`
  return null
}

function validateBooleanField(args: any, field: string, required = false): string | null {
  const value = args[field]
  if (value === undefined || value === null) {
    return required ? `Parâmetro '${field}' é obrigatório.` : null
  }
  if (typeof value !== 'boolean') return `Parâmetro '${field}' deve ser booleano (true/false).`
  return null
}

function validateNumberField(
  args: any,
  field: string,
  options: { required?: boolean; min?: number; max?: number; integer?: boolean } = {}
): string | null {
  const value = args[field]
  if (value === undefined || value === null) {
    return options.required ? `Parâmetro '${field}' é obrigatório.` : null
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return `Parâmetro '${field}' deve ser numérico.`
  }
  if (options.integer && !Number.isInteger(value)) {
    return `Parâmetro '${field}' deve ser um número inteiro.`
  }
  if (options.min !== undefined && value < options.min) {
    return `Parâmetro '${field}' deve ser maior ou igual a ${options.min}.`
  }
  if (options.max !== undefined && value > options.max) {
    return `Parâmetro '${field}' deve ser menor ou igual a ${options.max}.`
  }
  return null
}

function validateAccountRef(args: any, required = true): string | null {
  let found = false
  for (const field of ['accountId', 'id']) {
    const value = args[field]
    if (value === undefined || value === null) continue
    if (typeof value !== 'string' || !value.trim()) {
      return `Parâmetro '${field}' deve ser texto não vazio.`
    }
    found = true
  }
  if (required && !found) return "Informe 'accountId' (ou alias 'id')."
  return null
}

function validateMessageIdentifier(args: any): string | null {
  let found = false
  for (const field of ['messageId', 'id']) {
    const value = args[field]
    if (value === undefined || value === null) continue
    if (typeof value !== 'string' || !value.trim()) {
      return `Parâmetro '${field}' deve ser texto não vazio.`
    }
    found = true
  }
  if (args.uid !== undefined && args.uid !== null) {
    if (typeof args.uid !== 'number' || !Number.isInteger(args.uid) || args.uid < 1) {
      return "Parâmetro 'uid' deve ser um inteiro positivo."
    }
    found = true
  }
  if (!found) return "Informe 'messageId' (ou alias 'id'/'uid')."
  return null
}

function resolveMessageIdentifier(args: any): string | number {
  for (const field of ['messageId', 'id', 'uid']) {
    const value = args?.[field]
    if (value === undefined || value === null) continue
    if (typeof value === 'string' && !value.trim()) continue
    return value
  }
  return ''
}

function validateAttachmentsField(args: any): string | null {
  const attachments = args.attachments
  if (attachments === undefined || attachments === null) return null
  if (!Array.isArray(attachments)) return "Parâmetro 'attachments' deve ser uma lista."
  for (let i = 0; i < attachments.length; i++) {
    const item = attachments[i]
    if (!isPlainObject(item)) return `Anexo ${i + 1} inválido.`
    for (const field of ['filename', 'contentType', 'content', 'base64Data', 'path', 'localPath', 'cid', 'contentId']) {
      if (item[field] !== undefined && item[field] !== null && typeof item[field] !== 'string') {
        return `Anexo ${i + 1}: campo '${field}' deve ser texto.`
      }
    }
  }
  return null
}

function validateServerOverride(value: any, label: string): string | null {
  if (value === undefined || value === null) return null
  if (!isPlainObject(value)) return `Configuração ${label} deve ser um objeto.`
  if (value.host !== undefined && typeof value.host !== 'string') return `Host ${label} deve ser texto.`
  if (value.port !== undefined && (typeof value.port !== 'number' || !Number.isInteger(value.port) || value.port < 1 || value.port > 65535)) {
    return `Porta ${label} inválida: use um número inteiro entre 1 e 65535.`
  }
  if (value.secure !== undefined && typeof value.secure !== 'boolean') return `Campo secure ${label} deve ser booleano.`
  if (value.requireTLS !== undefined && typeof value.requireTLS !== 'boolean') return `Campo requireTLS ${label} deve ser booleano.`
  if (value.user !== undefined && typeof value.user !== 'string') return `Usuário ${label} deve ser texto.`
  return null
}

/**
 * Small per-tool argument validation layer (BE-16) returning a clear error
 * message or null. Domain checks (hosts/ports/attachments) stay in the
 * account/client layers and run after this pass.
 */
function validateToolArguments(toolName: string, args: any): string | null {
  const check = (error: string | null): string | null => error
  switch (toolName) {
    case 'list_accounts':
    case 'get_notification_prefs':
    case 'sync':
      return null
    case 'command':
      if (typeof (args.toolName ?? args.tool) !== 'string' || !String(args.toolName ?? args.tool).trim()) {
        return "Parâmetro 'toolName' é obrigatório no comando."
      }
      return null
    case 'add_account':
      return check(
        validateStringField(args, 'email', { required: true, nonEmpty: true }) ||
          validateStringField(args, 'password', { required: true, nonEmpty: true }) ||
          validateStringField(args, 'provider') ||
          validateStringField(args, 'id') ||
          validateStringField(args, 'name') ||
          validateBooleanField(args, 'rememberPassword') ||
          validateBooleanField(args, 'allowPrivateHost') ||
          validateServerOverride(args.imap, 'IMAP') ||
          validateServerOverride(args.smtp, 'SMTP')
      )
    case 'test_account':
      return check(
        validateStringField(args, 'email', { required: true, nonEmpty: true }) ||
          validateStringField(args, 'password', { required: true, nonEmpty: true }) ||
          validateStringField(args, 'provider') ||
          validateBooleanField(args, 'allowPrivateHost') ||
          validateServerOverride(args.imap, 'IMAP') ||
          validateServerOverride(args.smtp, 'SMTP')
      )
    case 'remove_account':
    case 'set_active_account':
      return validateAccountRef(args, true)
    case 'get_remembered_password':
    case 'forget_remembered_password': {
      const fieldError =
        validateStringField(args, 'email', { nonEmpty: true }) ||
        validateStringField(args, 'accountId', { nonEmpty: true })
      if (fieldError) return fieldError
      const hasRef =
        (typeof args.email === 'string' && args.email.trim()) ||
        (typeof args.accountId === 'string' && args.accountId.trim())
      return hasRef ? null : "Informe 'email' ou 'accountId'."
    }
    case 'set_notification_prefs':
      if (args.unreadWindowHours !== undefined && args.unreadWindowHours !== null && args.unreadWindowHours !== 24 && args.unreadWindowHours !== 48) {
        return "Parâmetro 'unreadWindowHours' deve ser 24 ou 48."
      }
      return check(
        validateBooleanField(args, 'primaryOnly') ||
          validateBooleanField(args, 'notificationsEnabled') ||
          validateBooleanField(args, 'notificationsAudioEnabled')
      )
    case 'list_folders':
      return validateStringField(args, 'accountId')
    case 'list_emails':
      return check(
        validateStringField(args, 'accountId') ||
          validateStringField(args, 'folder') ||
          validateStringField(args, 'category') ||
          validateBooleanField(args, 'unreadOnly') ||
          validateBooleanField(args, 'includeCategories') ||
          validateNumberField(args, 'limit', { integer: true, min: 1 }) ||
          validateNumberField(args, 'offset', { integer: true, min: 0 })
      )
    case 'read_email':
      return check(
        validateMessageIdentifier(args) ||
          validateStringField(args, 'accountId') ||
          validateStringField(args, 'folder') ||
          validateBooleanField(args, 'markRead')
      )
    case 'open_attachment':
    case 'save_attachment':
    case 'get_attachment_preview':
      return check(
        validateMessageIdentifier(args) ||
          validateStringField(args, 'accountId') ||
          validateStringField(args, 'folder') ||
          validateStringField(args, 'filename', { nonEmpty: true })
      )
    case 'search_emails':
      return check(
        validateStringField(args, 'query', { required: true, nonEmpty: true }) ||
          validateStringField(args, 'accountId') ||
          validateStringField(args, 'folder') ||
          validateNumberField(args, 'limit', { integer: true, min: 1, max: 500 })
      )
    case 'send_email':
      return check(
        validateStringField(args, 'to', { required: true, nonEmpty: true }) ||
          validateStringField(args, 'subject', { required: true }) ||
          validateStringField(args, 'body', { required: true, nonEmpty: true }) ||
          validateStringField(args, 'accountId') ||
          validateStringField(args, 'cc') ||
          validateStringField(args, 'bcc') ||
          validateStringField(args, 'inReplyTo') ||
          validateStringField(args, 'references') ||
          validateBooleanField(args, 'isHtml') ||
          validateAttachmentsField(args)
      )
    case 'save_draft':
      return check(
        validateStringField(args, 'to') ||
          validateStringField(args, 'subject') ||
          validateStringField(args, 'body') ||
          validateStringField(args, 'accountId') ||
          validateStringField(args, 'cc') ||
          validateStringField(args, 'bcc') ||
          validateStringField(args, 'inReplyTo') ||
          validateStringField(args, 'references') ||
          validateStringField(args, 'draftFolder') ||
          validateStringField(args, 'replaceFolder') ||
          validateBooleanField(args, 'isHtml') ||
          validateNumberField(args, 'replaceUid', { integer: true, min: 1 }) ||
          validateAttachmentsField(args)
      )
    case 'reply_email':
      return check(
        validateMessageIdentifier(args) ||
          validateStringField(args, 'body', { required: true, nonEmpty: true }) ||
          validateStringField(args, 'accountId') ||
          validateStringField(args, 'folder') ||
          validateBooleanField(args, 'isHtml') ||
          validateBooleanField(args, 'replyAll')
      )
    case 'forward_email':
      return check(
        validateMessageIdentifier(args) ||
          validateStringField(args, 'to', { required: true, nonEmpty: true }) ||
          validateStringField(args, 'comment') ||
          validateStringField(args, 'accountId') ||
          validateStringField(args, 'folder')
      )
    case 'mark_as_read':
    case 'mark_as_unread':
    case 'delete_email':
      return check(
        validateMessageIdentifier(args) ||
          validateStringField(args, 'accountId') ||
          validateStringField(args, 'folder')
      )
    case 'move_email':
      return check(
        validateMessageIdentifier(args) ||
          validateStringField(args, 'toFolder', { required: true, nonEmpty: true }) ||
          validateStringField(args, 'fromFolder') ||
          validateStringField(args, 'accountId')
      )
    case 'toggle_starred':
      return check(
        validateMessageIdentifier(args) ||
          validateBooleanField(args, 'starred', true) ||
          validateStringField(args, 'accountId') ||
          validateStringField(args, 'folder')
      )
    case 'get_avatar':
      return check(
        validateAccountRef(args, false) ||
          validateStringField(args, 'email', { nonEmpty: true }) ||
          (args.accountId || args.id || args.email ? null : "Informe 'accountId' ou 'email'.")
      )
    case 'set_avatar':
      return check(
        validateAccountRef(args, true) ||
          validateStringField(args, 'avatar', { required: true, nonEmpty: true })
      )
    case 'remove_avatar':
      return validateAccountRef(args, true)
    default:
      return null
  }
}

function buildTestAccountConfig(args: any): { ok: boolean; account?: any; error?: string } {
  const email = String(args.email || '').trim()
  const providerId =
    typeof args.provider === 'string' && args.provider.trim()
      ? args.provider.trim()
      : detectProviderFromEmail(email)
  // Only app-password providers normalize away spaces; custom servers preserve
  // the password verbatim.
  const password = normalizeProviderPassword(providerId, args.password)
  const preset = (PROVIDERS as any)[providerId] || PROVIDERS.custom
  const allowPrivateHost = args.allowPrivateHost === true
  const imap = {
    host: String(args.imap?.host ?? preset.imap.host ?? '').trim(),
    port: args.imap?.port ?? preset.imap.port,
    secure: args.imap?.secure ?? preset.imap.secure,
    user: args.imap?.user || email
  }
  const smtp = {
    host: String(args.smtp?.host ?? preset.smtp.host ?? '').trim(),
    port: args.smtp?.port ?? preset.smtp.port,
    secure: args.smtp?.secure ?? preset.smtp.secure,
    requireTLS: args.smtp?.requireTLS ?? preset.smtp.requireTLS,
    user: args.smtp?.user || email
  }
  const error =
    validateMailServerConfig('IMAP', imap, { allowPrivateHost }) ||
    validateMailServerConfig('SMTP', smtp, { allowPrivateHost })
  if (error) return { ok: false, error }
  return {
    ok: true,
    account: { email, password, imap, smtp, allowPrivateHost }
  }
}

function emitEmailSent(account: any, data: { to: any; subject: any; messageId: any }): void {
  safeSend({
    type: 'event',
    eventType: 'email_sent',
    data: {
      accountId: account?.id,
      to: data.to,
      subject: data.subject,
      messageId: data.messageId
    }
  })
}

/**
 * Tool & Command Dispatcher
 */
// Tools whose timeout may have already caused an external side effect (send,
// delete, move, save). Their timeout response is reported as outcome:unknown.
const SIDE_EFFECTING_TOOLS = new Set([
  'send_email',
  'reply_email',
  'forward_email',
  'save_draft',
  'delete_email',
  'move_email',
  'mark_as_read',
  'mark_as_unread',
  'toggle_starred',
  'save_attachment',
  'add_account',
  'remove_account',
  'set_active_account',
  'set_notification_prefs',
  'forget_remembered_password',
  'set_avatar',
  'remove_avatar'
])

async function executeTool(
  toolName: string,
  args: any = {},
  context: { viaCommand?: boolean; fromAssistant?: boolean; signal?: AbortSignal } = {}
): Promise<any> {
  if (typeof toolName !== 'string' || !toolName.trim()) {
    return { ok: false, error: 'Ferramenta inválida.', errorCode: 'invalid_tool_name' }
  }
  if (!isPlainObject(args)) args = {}
  const hostAssistantContext = isPlainObject(context)
    ? Boolean((context as any).threadId || (context as any).assistantId || (context as any).turnStartedAt)
    : false
  if ((context.fromAssistant || context.viaCommand || hostAssistantContext) && RUNTIME_SENSITIVE_TOOLS.has(toolName)) {
    return {
      ok: false,
      error: 'Ferramenta sensível disponível apenas para a interface da extensão.',
      errorCode: 'forbidden_tool'
    }
  }
  const validationError = validateToolArguments(toolName, args)
  if (validationError) {
    return { ok: false, error: validationError, errorCode: 'invalid_arguments' }
  }
  switch (toolName) {
    case 'command': {
      const actualTool = args?.toolName || args?.tool
      const actualArgs = isPlainObject(args?.args) ? args.args : args
      if (!actualTool || typeof actualTool !== 'string') {
        return { ok: false, error: 'Ferramenta ausente no comando.', errorCode: 'invalid_arguments' }
      }
      if (actualTool === 'command' || !COMMAND_ALLOWED_TOOLS.has(actualTool)) {
        return {
          ok: false,
          error: `Ferramenta não permitida via command: ${actualTool}`,
          errorCode: 'forbidden_tool'
        }
      }
      return executeTool(actualTool, actualArgs, { ...context, viaCommand: true })
    }

    // ── Account Management ──
    case 'list_accounts': {
      const loaded = await ensureAccountsLoadedForTool()
      if (!loaded) {
        return {
          ok: false,
          error: accountManager.getAccountsLoadError() || 'Não foi possível carregar as contas armazenadas.',
          errorCode: 'storage_unavailable',
          retryable: true,
          accounts: [],
          total: 0
        }
      }
      const accounts = accountManager.getPublicAccounts()
      return {
        ok: true,
        accounts,
        total: accounts.length,
        instruction: accounts.length === 0
          ? 'Nenhuma conta de e-mail cadastrada.'
          : `${accounts.length} conta(s) cadastrada(s).`,
        directResponse: accounts.length === 0
          ? 'Nenhuma conta de e-mail está conectada no momento.'
          : `Contas disponíveis: ${accounts.map((a: any) => `${a.name} (${a.email})`).join(', ')}`
      }
    }

    case 'add_account': {
      const loaded = await ensureAccountsLoadedForTool()
      if (!loaded) {
        return {
          ok: false,
          error: accountManager.getAccountsLoadError() || 'Não foi possível carregar as contas armazenadas.',
          errorCode: 'storage_unavailable',
          retryable: true,
          persisted: false
        }
      }
      const res = await accountManager.addOrUpdateAccount(args)
      if (res.ok) {
        safeSend({
          type: 'event',
          eventType: 'account_status_changed',
          data: { accountId: res.account?.id, status: 'connected' }
        })
      }
      return res
    }

    case 'remove_account': {
      const loaded = await ensureAccountsLoadedForTool()
      if (!loaded) {
        return {
          ok: false,
          error: accountManager.getAccountsLoadError() || 'Não foi possível carregar as contas armazenadas.',
          errorCode: 'storage_unavailable',
          retryable: true,
          persisted: false
        }
      }
      const accountRef = args.id || args.accountId
      const ok = await accountManager.removeAccount(accountRef)
      if (!ok) {
        return {
          ok: false,
          error: 'Não foi possível remover a conta (conta não encontrada ou armazenamento indisponível).',
          persisted: false
        }
      }
      safeSend({
        type: 'event',
        eventType: 'account_status_changed',
        data: { accountId: accountRef, status: 'disconnected' }
      })
      return { ok: true, persisted: true }
    }

    // Internal (UI-only) handlers for the connection form autofill. They are
    // intentionally not declared as manifest tools: the Assistant never reads
    // credentials, only the extension UI filling its own form.
    case 'get_remembered_password': {
      const loaded = await ensureAccountsLoadedForTool()
      if (!loaded) {
        return {
          ok: false,
          error: accountManager.getAccountsLoadError() || 'Não foi possível carregar as contas armazenadas.',
          errorCode: 'storage_unavailable',
          retryable: true
        }
      }
      const password = accountManager.getRememberedPassword(args.email || args.accountId)
      return password ? { ok: true, password } : { ok: false }
    }

    case 'forget_remembered_password': {
      const loaded = await ensureAccountsLoadedForTool()
      if (!loaded) {
        return {
          ok: false,
          error: accountManager.getAccountsLoadError() || 'Não foi possível carregar as contas armazenadas.',
          errorCode: 'storage_unavailable',
          retryable: true,
          persisted: false
        }
      }
      const ok = await accountManager.forgetRememberedPassword(args.email || args.accountId)
      if (!ok) {
        return {
          ok: false,
          error: 'Não foi possível remover a senha lembrada.',
          persisted: false
        }
      }
      return { ok: true, persisted: true }
    }

    case 'set_active_account': {
      const loaded = await ensureAccountsLoadedForTool()
      if (!loaded) {
        return {
          ok: false,
          error: accountManager.getAccountsLoadError() || 'Não foi possível carregar as contas armazenadas.',
          errorCode: 'storage_unavailable',
          retryable: true,
          persisted: false
        }
      }
      const ok = await accountManager.setActiveAccount(args.id || args.accountId)
      if (!ok) {
        return {
          ok: false,
          error: 'Não foi possível definir a conta ativa.',
          persisted: false
        }
      }
      return { ok: true, persisted: true }
    }

    case 'test_account': {
      const built = buildTestAccountConfig(args)
      if (!built.ok || !built.account) {
        return { ok: false, error: built.error || 'Configuração da conta inválida.', errorCode: 'invalid_arguments' }
      }
      const test = await testAccountConnection(built.account)
      return test
    }

    // ── Folders & Mailboxes ──
    case 'list_folders': {
      const account = await resolveAccountForTool(args.accountId)
      if (!account) {
        return {
          ok: false,
          error: 'Nenhuma conta de e-mail configurada.',
          errorCode: 'no_account',
          retryable: false,
          folders: []
        }
      }
      try {
        const prefs = await accountManager.getNotificationPrefs()
        const folders = await listMailboxes(account, prefs.unreadWindowHours)
        return { ok: true, folders }
      } catch (err: any) {
        return { ok: false, error: err?.message || String(err) }
      }
    }

    // ── Emails ──
    case 'list_emails': {
      const account = await resolveAccountForTool(args.accountId)
      if (!account) {
        return {
          ok: false,
          error: 'Nenhuma conta de e-mail encontrada.',
          errorCode: 'no_account',
          retryable: false,
          messages: []
        }
      }
      try {
        const folder = args.folder || 'INBOX'
        const limit = clampToolLimit(args.limit, 50)
        const offset = clampToolOffset(args.offset)
        const unreadOnly = Boolean(args.unreadOnly)
        const categorize = args.includeCategories !== false
        const category = args.category
        const accountKey = account.id || account.email
        const listingKey = `${accountKey}:${folder}:${limit}:${offset}:${unreadOnly}:${categorize}:${category || ''}`
        const result = await listEmailsSingleFlight(listingKey, () =>
          fetchMessages(account, folder, limit, unreadOnly, offset, {
            categorize,
            gmailCategory: category,
            signal: context.signal
          })
        )
        if (
          String(folder).toUpperCase() === 'INBOX' &&
          offset === 0 &&
          Array.isArray(result?.messages) &&
          result.messages.length > 0
        ) {
          void accountManager
            .observeFetchedInboxMessages(account.id, result.messages)
            .catch((err: any) =>
              logDiagnostic(`[runtime:momai-emails] Failed to observe fetched inbox messages: ${err?.message || err}`)
            )
        }
        return {
          ok: true,
          folder,
          messages: result.messages,
          total: result.total,
          hasMore: result.hasMore,
          instruction: `Encontrados ${result.messages.length} e-mails na pasta ${folder} (total: ${result.total}).`,
          directResponse: result.messages.length === 0
            ? `Nenhum e-mail recente na pasta ${folder}.`
            : `Aqui estão os ${result.messages.length} e-mails mais recentes de ${account.email}:\n` +
              result.messages.slice(0, 5).map((m: any) => `- ${_wtr('reply_from')}: ${m.from?.name || m.from?.address} | ${_wtr('forward_subject')}: "${m.subject}"`).join('\n')
        }
      } catch (err: any) {
        // A folder that cannot be read must surface as an error: returning an
        // empty list would look like "no messages" and hide real mail.
        return {
          ok: false,
          error: err?.message || String(err),
          errorCode: err?.mailboxMissing ? 'folder_missing' : 'list_failed',
          retryable: isRetryableFolderReadError(err)
        }
      }
    }

    case 'read_email': {
      const account = await resolveAccountForTool(args.accountId)
      if (!account) return { ok: false, error: 'Nenhuma conta de e-mail encontrada.' }
      try {
        const messageId = resolveMessageIdentifier(args)
        const folder = args.folder || 'INBOX'
        const email = context.signal
          ? await fetchFullMessage(account, messageId, folder, { signal: context.signal })
          : await fetchFullMessage(account, messageId, folder)
        if (!email) return { ok: false, error: 'E-mail não encontrado.' }

        // Mark as read automatically when opened, unless the reader opted out
        if (args.markRead !== false) {
          setMessageReadStatus(account, email.uid, true, folder).catch((err: any) =>
            logDiagnostic(`[runtime:momai-emails] Failed to mark opened email as read: ${err?.message || err}`)
          )
        }

        return {
          ok: true,
          email,
          instruction: `E-mail de ${email.from.name || email.from.address}: "${email.subject}".`,
          directResponse: `${_wtr('forward_subject')}: ${email.subject}\n${_wtr('reply_from')}: ${email.from.name || email.from.address}\n${_wtr('reply_date')}: ${email.date}\n\n${email.text || email.snippet || '(No text content)'}`
        }
      } catch (err: any) {
        return { ok: false, error: err?.message || String(err) }
      }
    }

    case 'open_attachment': {
      const account = await resolveAccountForTool(args.accountId)
      if (!account) return { ok: false, error: 'Nenhuma conta de e-mail encontrada.' }
      try {
        const messageId = resolveMessageIdentifier(args)
        const folder = args.folder || 'INBOX'
        const filename = args.filename

        const filePath = await downloadAttachmentToFile(account, messageId, folder, filename)
        if (!filePath) {
          return { ok: false, error: 'Anexo não encontrado na mensagem informada.' }
        }

        const openRes = await openFileWithDefaultApp(filePath)
        if (!openRes.ok) {
          return { ok: false, error: openRes.error || 'Falha ao abrir documento no computador.' }
        }

        const resolvedName = path.basename(filePath)
        return {
          ok: true,
          path: openRes.path,
          filename: resolvedName,
          instruction: `Documento "${resolvedName}" aberto com sucesso no computador.`,
          directResponse: `O documento "${resolvedName}" foi aberto com o aplicativo padrão do seu computador.`
        }
      } catch (err: any) {
        return { ok: false, error: err?.message || String(err) }
      }
    }

    case 'save_attachment': {
      const account = await resolveAccountForTool(args.accountId)
      if (!account) return { ok: false, error: 'Nenhuma conta de e-mail encontrada.' }
      try {
        const messageId = resolveMessageIdentifier(args)
        const folder = args.folder || 'INBOX'
        const filename = args.filename

        const filePath = await downloadAttachmentToFile(account, messageId, folder, filename)
        if (!filePath) {
          return { ok: false, error: 'Anexo não encontrado na mensagem informada.' }
        }

        const saveRes = await saveAttachmentWithDialog(filePath, filename)
        if (!saveRes.ok) {
          return { ok: false, error: saveRes.error || 'Falha ao salvar anexo.' }
        }

        if (saveRes.cancelled) {
          return { ok: true, cancelled: true, instruction: 'Salvamento cancelado pelo usuário.' }
        }

        const resolvedName = path.basename(saveRes.savedPath || filePath)
        return {
          ok: true,
          savedPath: saveRes.savedPath,
          filename: resolvedName,
          instruction: `Documento "${resolvedName}" salvo com sucesso em "${saveRes.savedPath}".`,
          directResponse: `O documento "${resolvedName}" foi salvo com sucesso em:\n${saveRes.savedPath}`
        }
      } catch (err: any) {
        return { ok: false, error: err?.message || String(err) }
      }
    }

    case 'get_attachment_preview': {
      const account = await resolveAccountForTool(args.accountId)
      if (!account) return { ok: false, error: 'Conta não encontrada.' }
      try {
        const messageId = resolveMessageIdentifier(args)
        const folder = args.folder || 'INBOX'
        const filename = args.filename
        const filePath = await downloadAttachmentToFile(account, messageId, folder, filename)
        if (!filePath) return { ok: false, error: 'Arquivo anexo não encontrado.' }

        let previewDataUrl: string | null = null
        const ext = path.extname(filePath).toLowerCase()
        if (['.pdf', '.docx', '.doc', '.rtf', '.odt', '.xlsx', '.xls', '.csv'].includes(ext)) {
          previewDataUrl = await generateDocumentThumbnail(filePath)
        } else if (/\.(png|jpe?g|webp|gif|bmp|svg)$/i.test(filePath)) {
          const buf = fs.readFileSync(filePath)
          const imgExt = ext.slice(1)
          previewDataUrl = `data:image/${imgExt === 'jpg' ? 'jpeg' : imgExt};base64,${buf.toString('base64')}`
        }
        return { ok: true, previewDataUrl, filePath }
      } catch (err: any) {
        return { ok: false, error: err?.message || String(err) }
      }
    }

    case 'search_emails': {
      const account = await resolveAccountForTool(args.accountId)
      if (!account) return { ok: false, error: 'Nenhuma conta de e-mail encontrada.' }
      try {
        const query = args.query || ''
        const folder = args.folder || 'INBOX'
        const limit = clampToolLimit(args.limit, 200)
        const result = await searchMessages(account, query, folder, limit, {
          categorize: true,
          signal: context.signal
        })
        return {
          ok: true,
          query,
          messages: result.messages,
          total: result.total,
          instruction: `Busca por "${query}" retornou ${result.total} e-mail(s).`,
          directResponse: result.total === 0
            ? `Nenhum e-mail encontrado para o termo "${query}".`
            : `Encontrados ${result.total} e-mails para "${query}":\n` +
              result.messages.slice(0, 10).map((m: any) => `- ${_wtr('reply_from')}: ${m.from?.name || m.from?.address} | ${_wtr('forward_subject')}: "${m.subject}"`).join('\n')
        }
      } catch (err: any) {
        return { ok: false, error: err?.message || String(err) }
      }
    }

    case 'send_email': {
      const account = await resolveAccountForTool(args.accountId)
      if (!account) return { ok: false, error: 'Nenhuma conta de e-mail configurada para envio.' }
      try {
        const sendPayload = {
          to: args.to,
          subject: args.subject,
          body: args.body,
          isHtml: Boolean(args.isHtml),
          cc: args.cc,
          bcc: args.bcc,
          inReplyTo: args.inReplyTo,
          references: args.references,
          attachments: args.attachments
        }
        const result = context.signal
          ? await sendEmail(account, sendPayload, { signal: context.signal })
          : await sendEmail(account, sendPayload)
        if (result.ok) {
          emitEmailSent(account, {
            to: args.to,
            subject: args.subject,
            messageId: result.messageId
          })
          return {
            ok: true,
            messageId: result.messageId,
            instruction: `E-mail enviado com sucesso para ${args.to}.`,
            directResponse: `E-mail enviado com sucesso para ${args.to} com o assunto "${args.subject}".`
          }
        }
        return {
          ok: false,
          error: result.error,
          ...(result.errorCode ? { errorCode: result.errorCode } : {}),
          ...(result.outcome ? { outcome: result.outcome } : {})
        }
      } catch (err: any) {
        return { ok: false, error: err?.message || String(err) }
      }
    }

    case 'save_draft': {
      const account = await resolveAccountForTool(args.accountId)
      if (!account) return { ok: false, error: 'Nenhuma conta de e-mail configurada para rascunho.' }
      try {
        const draftPayload = {
          to: args.to,
          subject: args.subject,
          body: args.body,
          isHtml: Boolean(args.isHtml),
          cc: args.cc,
          bcc: args.bcc,
          inReplyTo: args.inReplyTo,
          references: args.references,
          attachments: args.attachments,
          draftFolder: args.draftFolder,
          replaceUid: args.replaceUid,
          replaceFolder: args.replaceFolder
        }
        const result = context.signal
          ? await saveDraft(account, draftPayload, { signal: context.signal })
          : await saveDraft(account, draftPayload)
        if (result.ok) {
          return {
            ok: true,
            draftsFolder: result.draftsFolder,
            instruction: `Rascunho salvo na pasta ${result.draftsFolder}.`,
            directResponse: `Rascunho salvo em ${result.draftsFolder}.`
          }
        }
        return {
          ok: false,
          error: result.error,
          ...(result.errorCode ? { errorCode: result.errorCode } : {}),
          ...(result.outcome ? { outcome: result.outcome } : {})
        }
      } catch (err: any) {
        return { ok: false, error: err?.message || String(err) }
      }
    }

    case 'reply_email': {
      const account = await resolveAccountForTool(args.accountId)
      if (!account) return { ok: false, error: 'Nenhuma conta de e-mail configurada.' }
      try {
        const origIdentifier = resolveMessageIdentifier(args)
        const origFolder = args.folder || 'INBOX'
        const origEmail = context.signal
          ? await fetchFullMessage(account, origIdentifier, origFolder, { signal: context.signal })
          : await fetchFullMessage(account, origIdentifier, origFolder)
        if (!origEmail) return { ok: false, error: 'E-mail original não encontrado para resposta.' }

        const replyToAddress = origEmail.replyTo?.[0]?.address || origEmail.from.address
        const subject = origEmail.subject.startsWith('Re:') ? origEmail.subject : `Re: ${origEmail.subject}`

        let replyCc: string | undefined
        if (args.replyAll && origEmail.cc && origEmail.cc.length > 0) {
          replyCc = origEmail.cc.map((c: any) => c.address).filter((addr: string) => addr !== account.email).join(', ')
        }

        const formattedBody = args.body + `\n\n${_wtr('reply_originalHeader')}\n${_wtr('reply_from')}: ${origEmail.from.name || origEmail.from.address}\n${_wtr('reply_date')}: ${origEmail.date}\n\n${origEmail.text || origEmail.snippet}`

        const replyPayload = {
          to: replyToAddress,
          subject,
          body: formattedBody,
          isHtml: Boolean(args.isHtml),
          cc: replyCc,
          inReplyTo: origEmail.messageId,
          references: origEmail.messageId
        }
        const result = context.signal
          ? await sendEmail(account, replyPayload, { signal: context.signal })
          : await sendEmail(account, replyPayload)

        if (result.ok) {
          emitEmailSent(account, { to: replyToAddress, subject, messageId: result.messageId })
          return {
            ok: true,
            messageId: result.messageId,
            instruction: `Resposta enviada para ${replyToAddress}.`,
            directResponse: `Resposta enviada com sucesso para ${replyToAddress}.`
          }
        }
        return {
          ok: false,
          error: result.error,
          ...(result.errorCode ? { errorCode: result.errorCode } : {}),
          ...(result.outcome ? { outcome: result.outcome } : {})
        }
      } catch (err: any) {
        return { ok: false, error: err?.message || String(err) }
      }
    }

    case 'forward_email': {
      const account = await resolveAccountForTool(args.accountId)
      if (!account) return { ok: false, error: 'Nenhuma conta de e-mail configurada.' }
      try {
        const origIdentifier = resolveMessageIdentifier(args)
        const origFolder = args.folder || 'INBOX'
        const origEmail = context.signal
          ? await fetchFullMessage(account, origIdentifier, origFolder, { signal: context.signal })
          : await fetchFullMessage(account, origIdentifier, origFolder)
        if (!origEmail) return { ok: false, error: 'E-mail original não encontrado para encaminhamento.' }

        const subject = origEmail.subject.startsWith('Fwd:') || origEmail.subject.startsWith('Enc:')
          ? origEmail.subject
          : `Fwd: ${origEmail.subject}`

        const comment = args.comment ? `${args.comment}\n\n` : ''
        const formattedBody = `${comment}${_wtr('forward_header')}\n${_wtr('forward_from')}: ${origEmail.from.name || origEmail.from.address}\n${_wtr('forward_date')}: ${origEmail.date}\n${_wtr('forward_subject')}: ${origEmail.subject}\n${_wtr('forward_to')}: ${origEmail.to.map((t: any) => t.address).join(', ')}\n\n${origEmail.text || origEmail.snippet}`

        const forwardPayload = {
          to: args.to,
          subject,
          body: formattedBody,
          isHtml: false
        }
        const result = context.signal
          ? await sendEmail(account, forwardPayload, { signal: context.signal })
          : await sendEmail(account, forwardPayload)

        if (result.ok) {
          emitEmailSent(account, { to: args.to, subject, messageId: result.messageId })
          return {
            ok: true,
            messageId: result.messageId,
            instruction: `E-mail encaminhado com sucesso para ${args.to}.`,
            directResponse: `E-mail "${origEmail.subject}" encaminhado para ${args.to}.`
          }
        }
        return {
          ok: false,
          error: result.error,
          ...(result.errorCode ? { errorCode: result.errorCode } : {}),
          ...(result.outcome ? { outcome: result.outcome } : {})
        }
      } catch (err: any) {
        return { ok: false, error: err?.message || String(err) }
      }
    }

    case 'mark_as_read': {
      const account = await resolveAccountForTool(args.accountId)
      if (!account) return { ok: false, error: 'Conta não encontrada.' }
      const readUid = resolveMessageIdentifier(args)
      const readFolder = args.folder || 'INBOX'
      const ok = context.signal
        ? await setMessageReadStatus(account, readUid, true, readFolder, { signal: context.signal })
        : await setMessageReadStatus(account, readUid, true, readFolder)
      if (!ok) return { ok: false, error: 'E-mail não encontrado na pasta informada.' }
      if (ok) {
        accountManager.checkAllAccountsForNewEmails().catch((err: any) =>
          logDiagnostic(`[runtime:momai-emails] Background check after mark_as_read failed: ${err?.message || err}`)
        )
        const currentUnread = accountManager.getTotalUnreadCount()
        const hasUnread = currentUnread > 1
        safeSend({
          type: 'event',
          eventType: 'badge_update',
          data: { extensionId: 'momai-emails', count: hasUnread }
        })
      }
      return { ok, instruction: 'E-mail marcado como lido.' }
    }

    case 'mark_as_unread': {
      const account = await resolveAccountForTool(args.accountId)
      if (!account) return { ok: false, error: 'Conta não encontrada.' }
      const unreadUid = resolveMessageIdentifier(args)
      const unreadFolder = args.folder || 'INBOX'
      const ok = context.signal
        ? await setMessageReadStatus(account, unreadUid, false, unreadFolder, { signal: context.signal })
        : await setMessageReadStatus(account, unreadUid, false, unreadFolder)
      if (!ok) return { ok: false, error: 'E-mail não encontrado na pasta informada.' }
      if (ok) {
        accountManager.checkAllAccountsForNewEmails().catch((err: any) =>
          logDiagnostic(`[runtime:momai-emails] Background check after mark_as_unread failed: ${err?.message || err}`)
        )
        safeSend({
          type: 'event',
          eventType: 'badge_update',
          data: { extensionId: 'momai-emails', count: true }
        })
      }
      return { ok, instruction: 'E-mail marcado como não lido.' }
    }

    case 'toggle_starred': {
      const account = await resolveAccountForTool(args.accountId)
      if (!account) return { ok: false, error: 'Conta não encontrada.' }
      const starUid = resolveMessageIdentifier(args)
      const starFolder = args.folder || 'INBOX'
      const ok = context.signal
        ? await setMessageStarredStatus(account, starUid, args.starred, starFolder, { signal: context.signal })
        : await setMessageStarredStatus(account, starUid, args.starred, starFolder)
      if (!ok) return { ok: false, error: 'E-mail não encontrado na pasta informada.' }
      return { ok }
    }

    case 'delete_email': {
      const account = await resolveAccountForTool(args.accountId)
      if (!account) return { ok: false, error: 'Conta não encontrada.' }
      const deleteUid = resolveMessageIdentifier(args)
      const deleteFolder = args.folder || 'INBOX'
      const ok = context.signal
        ? await deleteMessage(account, deleteUid, deleteFolder, { signal: context.signal })
        : await deleteMessage(account, deleteUid, deleteFolder)
      if (!ok) return { ok: false, error: 'E-mail não encontrado na pasta informada.' }
      return { ok, instruction: 'E-mail excluído com sucesso.' }
    }

    case 'move_email': {
      const account = await resolveAccountForTool(args.accountId)
      if (!account) return { ok: false, error: 'Conta não encontrada.' }
      const moveUid = resolveMessageIdentifier(args)
      const moveFrom = args.fromFolder || 'INBOX'
      const ok = context.signal
        ? await moveMessage(account, moveUid, moveFrom, args.toFolder, { signal: context.signal })
        : await moveMessage(account, moveUid, moveFrom, args.toFolder)
      if (!ok) return { ok: false, error: 'E-mail não encontrado na pasta de origem.' }
      return { ok, instruction: `E-mail movido para ${args.toFolder}.` }
    }

    case 'get_notification_prefs': {
      const prefs = await accountManager.getNotificationPrefs()
      return { ok: true, ...prefs }
    }

    case 'set_notification_prefs': {
      try {
        const prefs = await accountManager.setNotificationPrefs({
          primaryOnly: typeof args.primaryOnly === 'boolean' ? args.primaryOnly : undefined,
          notificationsEnabled: typeof args.notificationsEnabled === 'boolean' ? args.notificationsEnabled : undefined,
          notificationsAudioEnabled:
            typeof args.notificationsAudioEnabled === 'boolean' ? args.notificationsAudioEnabled : undefined,
          unreadWindowHours: typeof args.unreadWindowHours === 'number' ? args.unreadWindowHours : undefined
        })
        return { ok: true, persisted: true, ...prefs }
      } catch (err: any) {
        logDiagnostic(`[runtime:momai-emails] Failed to persist notification preferences: ${err?.message || err}`)
        return { ok: false, error: err?.message || String(err), persisted: false }
      }
    }

    case 'get_avatar': {
      const avatar = await accountManager.getAvatar(args.accountId || args.id, args.email)
      return { ok: true, avatar }
    }

    case 'set_avatar': {
      const ok = await accountManager.setAvatar(args.accountId || args.id, args.avatar)
      if (!ok) {
        return { ok: false, error: 'Não foi possível salvar o avatar.', persisted: false }
      }
      return { ok: true, persisted: true }
    }

    case 'remove_avatar': {
      const ok = await accountManager.removeAvatar(args.accountId || args.id)
      if (!ok) {
        return { ok: false, error: 'Não foi possível remover o avatar.', persisted: false }
      }
      return { ok: true, persisted: true }
    }

    case 'sync': {
      await accountManager.checkAllAccountsForNewEmails()
      return { ok: true }
    }

    default:
      return { ok: false, error: `Ferramenta desconhecida: ${toolName}` }
  }
}

async function handleHostMessage(msg: any): Promise<void> {
  if (!msg || typeof msg !== 'object') return
  if (msg.type === 'storage-response') {
    try {
      storageResponseListener?.(msg)
    } catch (err: any) {
      logDiagnostic(`[runtime:momai-emails] Storage response handler failed: ${err?.message || err}`)
    }
    return
  }
  if (msg.type === 'execute') {
    const { requestId, payload } = msg
    const { toolName, args } = payload || {}
    const hostContext = isPlainObject(payload?.context) ? payload.context : {}
    const fromAssistant = Boolean(
      hostContext.threadId ||
        hostContext.assistantId ||
        hostContext.turnStartedAt ||
        payload?.threadId
    )
    const TOOL_TIMEOUT_MS = 60_000 // 60s safeguard to respond before server 120s timeout
    let timer: NodeJS.Timeout | null = null
    let timedOut = false
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null
    try {
      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true
          try { controller?.abort() } catch {}
          reject(new Error(`A execução da ferramenta '${toolName}' excedeu o tempo limite de ${TOOL_TIMEOUT_MS / 1000}s.`))
        }, TOOL_TIMEOUT_MS)
      })
      const result = await Promise.race([
        executeTool(toolName, args, { fromAssistant, signal: controller?.signal as any }),
        timeoutPromise
      ])
      if (timer) clearTimeout(timer)
      safeSend({ type: 'response', requestId, result })
    } catch (err: any) {
      if (timer) clearTimeout(timer)
      const sideEffecting = SIDE_EFFECTING_TOOLS.has(toolName)
      safeSend({
        type: 'response',
        requestId,
        result: {
          ok: false,
          error: err?.message || String(err),
          errorCode: timedOut ? 'timeout' : err?.code || 'tool_error',
          ...(timedOut && sideEffecting ? { outcome: 'unknown' } : {})
        }
      })
    }
  } else if (msg.type === 'shutdown') {
    shutdownWorker()
    process.exit(0)
  }
}

if (!IS_TEST_ENV) {
  // Listen to messages from MomAI extension host
  process.on('message', handleHostMessage)
  process.on('disconnect', () => {
    shutdownWorker()
    process.exit(0)
  })
}

module.exports = {
  execute: executeTool,
  executeTool,
  handleHostMessage,
  validateToolArguments,
  resolveMessageIdentifier,
  buildTestAccountConfig,
  RUNTIME_SENSITIVE_TOOLS,
  COMMAND_ALLOWED_TOOLS,
  SIDE_EFFECTING_TOOLS
}
