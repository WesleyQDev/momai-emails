// runtime.ts
// MomAI E-mails persistent background worker
// Handles IPC execution, tool execution for Assistant, automations, and event dispatch

const path = require('node:path')
const fs = require('node:fs')

// ---------- Locale helpers (inline, no external deps) ----------
const _WORKER_LOCALE = (() => {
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

function _wtr(key) {
  return (_WORKER_STRINGS[_WORKER_LOCALE] || _WORKER_STRINGS['pt-BR'])[key] || key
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
process.on('uncaughtException', (err) => {
  console.error('[runtime:momai-emails] Uncaught exception:', err?.stack || err)
})
process.on('unhandledRejection', (reason) => {
  console.error('[runtime:momai-emails] Unhandled rejection:', reason)
})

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
  generatePdfThumbnail,
  generateDocumentThumbnail,
  isRetryableFolderReadError,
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

// Periodic heartbeat to NodeCore health monitor (every 30s) to prevent worker timeout/SIGTERM
setInterval(() => {
  safeSend({ type: 'heartbeat', timestamp: Date.now() })
}, 30000)

// Immediately emit ready to host-manager so the persistent worker is marked active without delay
safeSend({ type: 'ready' })

// Initialize manager on startup in background
accountManager.initialize().catch((err: any) => {
  console.error('[runtime:momai-emails] Init failed:', err)
})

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

/**
 * Tool & Command Dispatcher
 */
async function executeTool(toolName: string, args: any = {}): Promise<any> {
  switch (toolName) {
    case 'command': {
      const actualTool = args?.toolName || args?.tool
      const actualArgs = args?.args || args
      if (actualTool && actualTool !== 'command') {
        return executeTool(actualTool, actualArgs)
      }
      return { ok: false, error: 'Ferramenta ausente no comando.' }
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
      const ok = await accountManager.removeAccount(args.id || args.accountId)
      if (!ok) {
        return {
          ok: false,
          error: 'Não foi possível remover a conta (conta não encontrada ou armazenamento indisponível).',
          persisted: false
        }
      }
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
      const tempAcc = {
        email: args.email,
        password: (args.password || '').replace(/\s+/g, ''),
        imap: args.imap,
        smtp: args.smtp
      }
      const test = await testAccountConnection(tempAcc)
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
            gmailCategory: category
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
        const messageId = args.messageId || args.id || args.uid
        const folder = args.folder || 'INBOX'
        const email = await fetchFullMessage(account, messageId, folder)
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
        const messageId = args.messageId || args.id || args.uid
        const folder = args.folder || 'INBOX'
        const filename = args.filename
        const part = args.part

        const filePath = await downloadAttachmentToFile(account, messageId, folder, filename, part)
        if (!filePath) {
          return { ok: false, error: 'Não foi possível baixar o documento anexo.' }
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
        const messageId = args.messageId || args.id || args.uid
        const folder = args.folder || 'INBOX'
        const filename = args.filename
        const part = args.part

        const filePath = await downloadAttachmentToFile(account, messageId, folder, filename, part)
        if (!filePath) {
          return { ok: false, error: 'Não foi possível baixar o documento anexo.' }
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
        const messageId = args.messageId || args.id || args.uid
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
        const result = await searchMessages(account, query, folder, limit, { categorize: true })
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
        const result = await sendEmail(account, {
          to: args.to,
          subject: args.subject,
          body: args.body,
          isHtml: Boolean(args.isHtml),
          cc: args.cc,
          bcc: args.bcc,
          inReplyTo: args.inReplyTo,
          references: args.references,
          attachments: args.attachments
        })
        if (result.ok) {
          safeSend({
            type: 'event',
            eventType: 'email_sent',
            data: {
              accountId: account.id,
              to: args.to,
              subject: args.subject,
              messageId: result.messageId
            }
          })
          return {
            ok: true,
            messageId: result.messageId,
            instruction: `E-mail enviado com sucesso para ${args.to}.`,
            directResponse: `E-mail enviado com sucesso para ${args.to} com o assunto "${args.subject}".`
          }
        }
        return { ok: false, error: result.error }
      } catch (err: any) {
        return { ok: false, error: err?.message || String(err) }
      }
    }

    case 'save_draft': {
      const account = await resolveAccountForTool(args.accountId)
      if (!account) return { ok: false, error: 'Nenhuma conta de e-mail configurada para rascunho.' }
      try {
        const result = await saveDraft(account, {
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
        })
        if (result.ok) {
          return {
            ok: true,
            draftsFolder: result.draftsFolder,
            instruction: `Rascunho salvo na pasta ${result.draftsFolder}.`,
            directResponse: `Rascunho salvo em ${result.draftsFolder}.`
          }
        }
        return { ok: false, error: result.error }
      } catch (err: any) {
        return { ok: false, error: err?.message || String(err) }
      }
    }

    case 'reply_email': {
      const account = await resolveAccountForTool(args.accountId)
      if (!account) return { ok: false, error: 'Nenhuma conta de e-mail configurada.' }
      try {
        const origEmail = await fetchFullMessage(account, args.messageId, args.folder || 'INBOX')
        if (!origEmail) return { ok: false, error: 'E-mail original não encontrado para resposta.' }

        const replyToAddress = origEmail.replyTo?.[0]?.address || origEmail.from.address
        const subject = origEmail.subject.startsWith('Re:') ? origEmail.subject : `Re: ${origEmail.subject}`

        let replyCc: string | undefined
        if (args.replyAll && origEmail.cc && origEmail.cc.length > 0) {
          replyCc = origEmail.cc.map((c: any) => c.address).filter((addr: string) => addr !== account.email).join(', ')
        }

        const formattedBody = args.body + `\n\n${_wtr('reply_originalHeader')}\n${_wtr('reply_from')}: ${origEmail.from.name || origEmail.from.address}\n${_wtr('reply_date')}: ${origEmail.date}\n\n${origEmail.text || origEmail.snippet}`

        const result = await sendEmail(account, {
          to: replyToAddress,
          subject,
          body: formattedBody,
          isHtml: Boolean(args.isHtml),
          cc: replyCc,
          inReplyTo: origEmail.messageId,
          references: origEmail.messageId
        })

        if (result.ok) {
          return {
            ok: true,
            messageId: result.messageId,
            instruction: `Resposta enviada para ${replyToAddress}.`,
            directResponse: `Resposta enviada com sucesso para ${replyToAddress}.`
          }
        }
        return { ok: false, error: result.error }
      } catch (err: any) {
        return { ok: false, error: err?.message || String(err) }
      }
    }

    case 'forward_email': {
      const account = await resolveAccountForTool(args.accountId)
      if (!account) return { ok: false, error: 'Nenhuma conta de e-mail configurada.' }
      try {
        const origEmail = await fetchFullMessage(account, args.messageId, args.folder || 'INBOX')
        if (!origEmail) return { ok: false, error: 'E-mail original não encontrado para encaminhamento.' }

        const subject = origEmail.subject.startsWith('Fwd:') || origEmail.subject.startsWith('Enc:')
          ? origEmail.subject
          : `Fwd: ${origEmail.subject}`

        const comment = args.comment ? `${args.comment}\n\n` : ''
        const formattedBody = `${comment}${_wtr('forward_header')}\n${_wtr('forward_from')}: ${origEmail.from.name || origEmail.from.address}\n${_wtr('forward_date')}: ${origEmail.date}\n${_wtr('forward_subject')}: ${origEmail.subject}\n${_wtr('forward_to')}: ${origEmail.to.map((t: any) => t.address).join(', ')}\n\n${origEmail.text || origEmail.snippet}`

        const result = await sendEmail(account, {
          to: args.to,
          subject,
          body: formattedBody,
          isHtml: false
        })

        if (result.ok) {
          return {
            ok: true,
            messageId: result.messageId,
            instruction: `E-mail encaminhado com sucesso para ${args.to}.`,
            directResponse: `E-mail "${origEmail.subject}" encaminhado para ${args.to}.`
          }
        }
        return { ok: false, error: result.error }
      } catch (err: any) {
        return { ok: false, error: err?.message || String(err) }
      }
    }

    case 'mark_as_read': {
      const account = await resolveAccountForTool(args.accountId)
      if (!account) return { ok: false, error: 'Conta não encontrada.' }
      const uid = parseInt(args.messageId || args.uid, 10)
      const ok = await setMessageReadStatus(account, uid, true, args.folder || 'INBOX')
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
      const uid = parseInt(args.messageId || args.uid, 10)
      const ok = await setMessageReadStatus(account, uid, false, args.folder || 'INBOX')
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
      const uid = parseInt(args.messageId || args.uid, 10)
      const ok = await setMessageStarredStatus(account, uid, Boolean(args.starred), args.folder || 'INBOX')
      return { ok }
    }

    case 'delete_email': {
      const account = await resolveAccountForTool(args.accountId)
      if (!account) return { ok: false, error: 'Conta não encontrada.' }
      const uid = parseInt(args.messageId || args.uid, 10)
      const ok = await deleteMessage(account, uid, args.folder || 'INBOX')
      return { ok, instruction: 'E-mail excluído com sucesso.' }
    }

    case 'move_email': {
      const account = await resolveAccountForTool(args.accountId)
      if (!account) return { ok: false, error: 'Conta não encontrada.' }
      const uid = parseInt(args.messageId || args.uid, 10)
      const ok = await moveMessage(account, uid, args.fromFolder || 'INBOX', args.toFolder)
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

// Listen to messages from MomAI extension host
process.on('message', async (msg: any) => {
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
    const TOOL_TIMEOUT_MS = 60_000 // 60s safeguard to respond before server 120s timeout
    let timer: NodeJS.Timeout | null = null
    try {
      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`A execução da ferramenta '${toolName}' excedeu o tempo limite de ${TOOL_TIMEOUT_MS / 1000}s.`))
        }, TOOL_TIMEOUT_MS)
      })
      const result = await Promise.race([executeTool(toolName, args), timeoutPromise])
      if (timer) clearTimeout(timer)
      safeSend({ type: 'response', requestId, result })
    } catch (err: any) {
      if (timer) clearTimeout(timer)
      safeSend({
        type: 'response',
        requestId,
        result: { ok: false, error: err?.message || String(err) }
      })
    }
  } else if (msg.type === 'shutdown') {
    process.exit(0)
  }
})

process.on('disconnect', () => {
  process.exit(0)
})

module.exports = {
  execute: executeTool,
  executeTool
}
