// email-client.ts
// Handles real SMTP (nodemailer) and IMAP (imapflow) operations with mailparser
// Pure CommonJS + erasable TypeScript
// Includes persistent connection pooling to eliminate cold TLS/TCP handshakes

'use strict'

const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const net = require('node:net')
const crypto = require('node:crypto')
const { spawn } = require('node:child_process')
const { ImapFlow } = require('imapflow')
const nodemailer = require('nodemailer')
const { simpleParser } = require('mailparser')
const { classifyImapError } = require('./imap-connection-policy.ts')
const { classifyEmailCategory } = require('./email-categories.ts')

// Base folder for parsed-message and attachment disk cache. Prefers the
// unified <userData>/cache/extensions/momai-emails/attachments folder and
// falls back to the legacy OS temp dir when no data dir is configured.
let attachmentsBaseOverride: string | null = null

function setAttachmentsBaseDir(dir: string | null) {
  attachmentsBaseOverride = typeof dir === 'string' && dir.length > 0 ? dir : null
}

function getAttachmentsBaseDir(): string {
  if (attachmentsBaseOverride) return attachmentsBaseOverride
  // MOMAI_EXTENSION_CACHE_DIR is mode-scoped (Symlink vs Testar Loja), so
  // cached message bodies never leak across environments.
  const cacheDir = process.env.MOMAI_EXTENSION_CACHE_DIR || ''
  if (cacheDir) return path.join(cacheDir, 'attachments')
  const dataDir =
    process.env.MOMAI_DATA_DIR || process.env.MOMAI_NODE_CORE_DATA_DIR || ''
  if (dataDir) {
    const base = path.basename(dataDir) === 'data' ? path.dirname(dataDir) : dataDir
    return path.join(base, 'app-cache', 'extensions', 'momai-emails', 'cache', 'attachments')
  }
  return path.join(os.tmpdir(), 'momai-emails-attachments')
}

// Worker-side user-visible placeholders localized with the same MOMAI_LOCALE
// contract used by runtime.ts (kept inline because the worker bundle has no
// dependency on the UI locale JSON files).
const _CLIENT_LOCALE_STRINGS: Record<string, Record<string, string>> = {
  'pt-BR': { noSubject: '(Sem assunto)', unknownSender: 'Desconhecido', unknownAddress: 'desconhecido@email.com' },
  'en-US': { noSubject: '(No subject)', unknownSender: 'Unknown', unknownAddress: 'unknown@email.invalid' },
  es: { noSubject: '(Sin asunto)', unknownSender: 'Desconocido', unknownAddress: 'desconocido@email.invalid' },
  de: { noSubject: '(Kein Betreff)', unknownSender: 'Unbekannt', unknownAddress: 'unbekannt@email.invalid' },
  fr: { noSubject: '(Sans objet)', unknownSender: 'Inconnu', unknownAddress: 'inconnu@email.invalid' },
  it: { noSubject: '(Nessun oggetto)', unknownSender: 'Sconosciuto', unknownAddress: 'sconosciuto@email.invalid' }
}

function getClientWorkerLocale(): string {
  const raw = String(process.env.MOMAI_LOCALE || '').trim().toLowerCase()
  if (raw.startsWith('en')) return 'en-US'
  if (raw.startsWith('es')) return 'es'
  if (raw.startsWith('de')) return 'de'
  if (raw.startsWith('fr')) return 'fr'
  if (raw.startsWith('it')) return 'it'
  return 'pt-BR'
}

function clientLocaleText(key: string): string {
  const locale = getClientWorkerLocale()
  return (_CLIENT_LOCALE_STRINGS[locale] || _CLIENT_LOCALE_STRINGS['pt-BR'])[key] || key
}

/**
 * Turns arbitrary IMAP values (account email, folder path, message id) into a
 * single portable path segment so cache directories never contain characters
 * that are invalid on Windows (e.g. '<', '>', '/' or spaces).
 */
function sanitizeCacheSegment(value: unknown): string {
  return String(value ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '_')
}

/**
 * Collision-resistant cache segment: a readable sanitized prefix plus a short
 * hash of the original value. The previous lossy sanitizer made values such as
 * `a+b@x` and `a_b@x` share a directory (cross-account body leak).
 */
function collisionSafeCacheSegment(value: unknown): string {
  const raw = String(value ?? '')
  const readable = (sanitizeCacheSegment(raw) || 'x').slice(0, 48)
  const hash = crypto.createHash('sha256').update(raw).digest('hex').slice(0, 12)
  return `${readable}-${hash}`
}

function getAccountCacheIdentity(account: any): string {
  const raw = String(account?.id || account?.email || 'default')
  // E-mail addresses are case-insensitive; keep account ids verbatim.
  return account?.id ? raw : raw.toLowerCase()
}

function getFolderCacheIdentity(folder: unknown): string {
  return String(folder || 'inbox')
}

function getUidValiditySegment(uidValidity: unknown): string {
  const numeric = Number(uidValidity)
  return Number.isSafeInteger(numeric) && numeric > 0 ? `v${numeric}` : 'v0'
}

/**
 * Per-message cache directory scoped by account, folder, UIDVALIDITY and UID.
 * IMAP UIDs are only unique inside a mailbox and are reused when a mailbox is
 * recreated (UIDVALIDITY changes), so both are part of the path.
 */
function getMessageCacheDir(
  account: any,
  folder: string,
  uid: string | number,
  uidValidity?: string | number
): string {
  const accountKey = collisionSafeCacheSegment(getAccountCacheIdentity(account))
  const folderKey = collisionSafeCacheSegment(getFolderCacheIdentity(folder))
  const uidKey = collisionSafeCacheSegment(uid === '' || uid === undefined || uid === null ? 'unknown' : uid)
  return path.join(
    getAttachmentsBaseDir(),
    accountKey,
    folderKey,
    getUidValiditySegment(uidValidity),
    uidKey
  )
}

function getMessageCacheFolderRoot(account: any, folder: string): string {
  return path.join(
    getAttachmentsBaseDir(),
    collisionSafeCacheSegment(getAccountCacheIdentity(account)),
    collisionSafeCacheSegment(getFolderCacheIdentity(folder))
  )
}

/**
 * Legacy (pre-fix) cache path: lossy account/folder/uid segments, no
 * UIDVALIDITY. Kept only for validated one-way migration and cleanup.
 */
function getLegacyMessageCacheDir(account: any, folder: string, uid: string | number): string {
  const accountKey = sanitizeCacheSegment(account?.email || account?.id || 'default') || 'default'
  const folderKey = sanitizeCacheSegment(folder || 'inbox') || 'inbox'
  const uidKey = sanitizeCacheSegment(uid) || 'unknown'
  return path.join(getAttachmentsBaseDir(), accountKey, folderKey, uidKey)
}

function isNewCacheSegment(name: string): boolean {
  return /-[0-9a-f]{12}$/.test(String(name || ''))
}

function getClientUidValidity(client: any): number {
  const value = Number(client?.mailbox?.uidValidity)
  return Number.isSafeInteger(value) && value > 0 ? value : 0
}

/**
 * Validates cached message metadata against the requested account/folder/uid
 * before trusting a disk hit. This also prevents a legacy cache written under
 * a colliding sanitized path from leaking another account's body.
 */
function isCachedMessageFor(cached: any, account: any, folder: string, uid: string | number): boolean {
  if (!cached || typeof cached !== 'object') return false
  const cachedUid = cached.uid !== undefined ? String(cached.uid) : String(cached.id ?? '')
  if (cachedUid !== String(uid)) return false
  const expectedAccount = String(account?.id || account?.email || '')
  if (expectedAccount && cached.accountId && String(cached.accountId) !== expectedAccount) return false
  if (folder && cached.folder && String(cached.folder) !== String(folder)) return false
  return true
}

/**
 * Lazily migrates a legacy cache directory only when its metadata proves it
 * belongs to this exact account/folder/uid. Otherwise the old directory is
 * left untouched as an orphan (never deleted) to avoid cross-account leaks.
 */
function migrateLegacyMessageCache(
  account: any,
  folder: string,
  uid: string | number,
  targetDir: string
): boolean {
  const legacyDir = getLegacyMessageCacheDir(account, folder, uid)
  if (legacyDir === targetDir || !fs.existsSync(legacyDir) || fs.existsSync(targetDir)) return false
  let validated = false
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(legacyDir, 'message_parsed.json'), 'utf8'))
    validated = isCachedMessageFor(meta, account, folder, uid)
  } catch {
    validated = false
  }
  if (!validated) return false
  try {
    fs.mkdirSync(path.dirname(targetDir), { recursive: true })
    try {
      fs.renameSync(legacyDir, targetDir)
    } catch {
      // Cross-device or locked rename: copy without deleting the source so a
      // failure can never destroy the user's cached files.
      if (typeof fs.cpSync === 'function') {
        fs.cpSync(legacyDir, targetDir, { recursive: true })
      } else {
        return false
      }
    }
    return true
  } catch {
    return false
  }
}

// ---------------------------------------------------------------------------
// Message identifier resolution (BE-06 / MD-04)
// ---------------------------------------------------------------------------

/**
 * Parses a strict positive IMAP UID. Unlike parseInt(), values such as
 * "123abc" are rejected instead of silently becoming 123.
 */
function parseUidIdentifier(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value > 0 ? value : null
  }
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!/^[1-9]\d*$/.test(trimmed)) return null
  const numeric = Number(trimmed)
  return Number.isSafeInteger(numeric) && numeric > 0 ? numeric : null
}

/**
 * Resolves a tool identifier to a real IMAP UID inside an already locked
 * mailbox. A strict positive integer is treated as a UID; any other
 * non-empty string is resolved by the RFC Message-ID header.
 */
async function resolveUidInMailbox(
  client: any,
  identifier: string | number,
  timeoutLabel = 'mensagem'
): Promise<number | null> {
  const numeric = parseUidIdentifier(identifier)
  if (numeric !== null) return numeric
  if (typeof identifier !== 'string') return null
  const header = identifier.trim()
  if (!header || header === 'undefined' || header === 'null') return null
  const found: any = await withTimeout<any>(
    client.search({ header: ['message-id', header] }, { uid: true }),
    IMAP_OPERATION_TIMEOUT_MS,
    `Timeout ao buscar ${timeoutLabel} com ID ${header}`
  )
  if (!Array.isArray(found) || found.length === 0) return null
  const uid = Number(found[0])
  return Number.isSafeInteger(uid) && uid > 0 ? uid : null
}

// ---------------------------------------------------------------------------
// Outgoing attachment safety (BE-01 / MD-06)
// ---------------------------------------------------------------------------

function isPathInsideDirectory(candidate: string, base: string): boolean {
  const resolvedBase = path.resolve(base)
  const resolvedCandidate = path.resolve(candidate)
  const relative = path.relative(resolvedBase, resolvedCandidate)
  if (!relative) return false
  if (relative.startsWith('..') || path.isAbsolute(relative)) return false
  return true
}

/**
 * Resolves a path/localPath attachment source and only accepts regular files
 * inside the extension's attachment cache. Arbitrary local paths are refused
 * so a model or prompt-injected tool call cannot exfiltrate local files.
 */
function resolveSafeAttachmentPath(att: any): { ok: boolean; path?: string; error?: string } {
  const raw = att?.path || att?.localPath
  if (typeof raw !== 'string' || !raw.trim()) {
    return { ok: false, error: 'Caminho de anexo vazio.' }
  }
  const candidate = raw.trim()
  if (candidate.includes('\0')) {
    return { ok: false, error: 'Caminho de anexo inválido.' }
  }
  const baseDir = getAttachmentsBaseDir()
  if (!isPathInsideDirectory(candidate, baseDir)) {
    return {
      ok: false,
      error: 'Anexos por caminho local só são permitidos dentro do cache de anexos da extensão; use content/base64Data.'
    }
  }
  let resolvedBase = path.resolve(baseDir)
  let resolvedCandidate = path.resolve(candidate)
  try {
    resolvedBase = fs.realpathSync(resolvedBase)
  } catch {
    // The cache directory may not exist yet; the lexical containment check
    // above still applies to the resolved path below.
  }
  try {
    resolvedCandidate = fs.realpathSync(resolvedCandidate)
  } catch {
    // A missing file will be reported below; also reject dangling paths.
    return { ok: false, error: 'Arquivo de anexo não encontrado no cache de anexos.' }
  }
  if (!isPathInsideDirectory(resolvedCandidate, resolvedBase)) {
    return {
      ok: false,
      error: 'Anexos por caminho local só são permitidos dentro do cache de anexos da extensão; use content/base64Data.'
    }
  }
  try {
    if (!fs.statSync(resolvedCandidate).isFile()) {
      return { ok: false, error: 'Caminho de anexo não aponta para um arquivo.' }
    }
  } catch {
    return { ok: false, error: 'Arquivo de anexo não encontrado no cache de anexos.' }
  }
  return { ok: true, path: resolvedCandidate }
}

/**
 * Normalizes outgoing attachments for both sendEmail and saveDraft so the
 * precedence (content, base64Data, safe cached path) and validation never
 * drift between the two paths.
 */
function prepareOutgoingAttachments(
  attachments: any
): { ok: boolean; items?: any[]; error?: string } {
  if (attachments === undefined || attachments === null) return { ok: true, items: [] }
  if (!Array.isArray(attachments)) {
    return { ok: false, error: 'Anexos devem ser uma lista.' }
  }
  const items: any[] = []
  for (let index = 0; index < attachments.length; index++) {
    const att = attachments[index]
    if (!att || typeof att !== 'object' || Array.isArray(att)) {
      return { ok: false, error: `Anexo ${index + 1} inválido.` }
    }
    const rawFilename = typeof att.filename === 'string' ? att.filename.trim() : ''
    const filename = rawFilename ? path.basename(rawFilename) || 'anexo' : 'anexo'
    const item: any = { filename }
    if (typeof att.contentType === 'string' && att.contentType.trim()) {
      item.contentType = att.contentType.trim()
    }
    const decodeBase64 = (value: string): string => {
      const raw = value.includes(';base64,') ? value.split(';base64,').pop() || '' : value
      return raw
    }
    if (typeof att.content === 'string' && att.content.length > 0) {
      item.content = Buffer.from(decodeBase64(att.content), 'base64')
    } else if (typeof att.base64Data === 'string' && att.base64Data.length > 0) {
      item.content = Buffer.from(decodeBase64(att.base64Data), 'base64')
    } else if (att.path !== undefined || att.localPath !== undefined) {
      const resolved = resolveSafeAttachmentPath(att)
      if (!resolved.ok) {
        return { ok: false, error: `Anexo "${filename}": ${resolved.error}` }
      }
      item.path = resolved.path
    } else {
      return { ok: false, error: `Anexo "${filename}" sem conteúdo (use content ou base64Data).` }
    }
    const cid = att.cid || att.contentId
    if (typeof cid === 'string' && cid.trim()) item.cid = cid.trim()
    items.push(item)
  }
  return { ok: true, items }
}

// Extensions that execute code or open scripts when handed to the default app.
const BLOCKED_OPEN_EXTENSIONS = new Set([
  'exe', 'com', 'scr', 'pif', 'bat', 'cmd', 'ps1', 'psm1', 'psd1', 'vbs', 'vbe',
  'js', 'jse', 'mjs', 'cjs', 'wsf', 'wsh', 'hta', 'msi', 'msp', 'cpl', 'jar',
  'lnk', 'reg', 'scf', 'inf', 'url', 'sh', 'bash', 'zsh', 'ksh', 'py', 'pyw',
  'rb', 'pl', 'php', 'app', 'command', 'workflow', 'action', 'desktop', 'gadget'
])

function getOpenExtension(filePath: string): string {
  const base = path.basename(String(filePath || '').trim()).toLowerCase().replace(/[. ]+$/g, '')
  const dot = base.lastIndexOf('.')
  return dot >= 0 ? base.slice(dot + 1) : ''
}

function isBlockedAttachmentExtension(filePath: string): boolean {
  return BLOCKED_OPEN_EXTENSIONS.has(getOpenExtension(filePath))
}

const RESERVED_ATTACHMENT_FILENAMES = new Set(['message_parsed.json'])
const WINDOWS_RESERVED_BASENAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i

function sanitizeAttachmentFileName(raw: unknown): string {
  const base = String(raw ?? '').split(/[\\/]/).pop() || ''
  let name = base
    .replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '_')
    .replace(/[. ]+$/g, '')
    .trim()
  if (!name) name = 'anexo'
  const dot = name.indexOf('.')
  const stem = dot >= 0 ? name.slice(0, dot) : name
  if (WINDOWS_RESERVED_BASENAMES.test(stem)) name = `_${name}`
  if (RESERVED_ATTACHMENT_FILENAMES.has(name.toLowerCase())) name = `_${name}`
  return name
}

/**
 * Allocates a unique, portable attachment file name inside one message cache
 * directory. Reserved cache files (message_parsed.json) and duplicates are
 * renamed instead of overwriting each other or extension metadata.
 */
function allocateAttachmentFileName(rawFilename: unknown, usedLowerNames: Set<string>): string {
  const safe = sanitizeAttachmentFileName(rawFilename)
  let candidate = safe
  let counter = 2
  const dot = safe.lastIndexOf('.')
  const stem = dot > 0 ? safe.slice(0, dot) : safe
  const ext = dot > 0 ? safe.slice(dot) : ''
  while (usedLowerNames.has(candidate.toLowerCase())) {
    candidate = `${stem} (${counter})${ext}`
    counter += 1
  }
  usedLowerNames.add(candidate.toLowerCase())
  return candidate
}

function findAttachmentForFilename(attachments: any, filename?: string): any | null {
  if (!Array.isArray(attachments) || attachments.length === 0) return null
  if (filename === undefined || filename === null || String(filename).trim() === '') {
    return attachments[0] || null
  }
  const wanted = path.basename(String(filename).trim()).toLowerCase()
  if (!wanted) return null
  return (
    attachments.find((att: any) => {
      const name = path.basename(String(att?.filename || 'anexo')).toLowerCase()
      return name === wanted
    }) || null
  )
}

// ---------------------------------------------------------------------------
// Transport host/port validation (BE-13)
// ---------------------------------------------------------------------------

function normalizeHostForCheck(host: unknown): string {
  let value = typeof host === 'string' ? host.trim() : ''
  if (value.startsWith('[') && value.endsWith(']')) value = value.slice(1, -1)
  return value
}

function isValidHostname(host: string): boolean {
  if (!host || host.length > 253) return false
  const trimmed = host.endsWith('.') ? host.slice(0, -1) : host
  if (!trimmed) return false
  return trimmed.split('.').every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))
}

function isPrivateOrLocalHost(host: unknown): boolean {
  const value = normalizeHostForCheck(host).toLowerCase()
  if (!value) return false
  if (value === 'localhost' || value.endsWith('.localhost') || value.endsWith('.local')) return true
  const family = net.isIP(value)
  if (family === 4) {
    const parts = value.split('.').map((part) => Number(part))
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true
    const [a, b] = parts
    if (a === 0 || a === 10 || a === 127) return true
    if (a === 169 && b === 254) return true
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 192 && b === 168) return true
    if (a === 100 && b >= 64 && b <= 127) return true
    return false
  }
  if (family === 6) {
    if (value === '::1' || value === '::') return true
    if (value.startsWith('fc') || value.startsWith('fd')) return true
    if (value.startsWith('fe8') || value.startsWith('fe9') || value.startsWith('fea') || value.startsWith('feb')) return true
    const mapped = value.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/)
    if (mapped) return isPrivateOrLocalHost(mapped[1])
    return false
  }
  return false
}

function validatePortValue(port: unknown, fallback: number, label: string): number {
  if (port === undefined || port === null || port === '') return fallback
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Porta ${label} inválida: use um número inteiro entre 1 e 65535.`)
  }
  return port
}

/**
 * Validates a merged IMAP/SMTP configuration. Returns a clear error string or
 * null when valid. Private/loopback/link-local hosts require explicit opt-in.
 */
function validateMailServerConfig(
  protocol: 'IMAP' | 'SMTP',
  config: any,
  options: { allowPrivateHost?: boolean } = {}
): string | null {
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    return `Configuração ${protocol} inválida.`
  }
  const host = normalizeHostForCheck(config.host)
  if (!host) return `Informe o servidor ${protocol}.`
  if (/[\s/\\@]/.test(host)) return `Servidor ${protocol} inválido.`
  if (net.isIP(host) === 0 && !isValidHostname(host)) {
    return `Servidor ${protocol} inválido.`
  }
  if (config.port !== undefined) {
    if (typeof config.port !== 'number' || !Number.isInteger(config.port) || config.port < 1 || config.port > 65535) {
      return `Porta ${protocol} inválida: use um número inteiro entre 1 e 65535.`
    }
  }
  if (config.secure !== undefined && typeof config.secure !== 'boolean') {
    return `Campo secure ${protocol} deve ser booleano.`
  }
  if (config.requireTLS !== undefined && typeof config.requireTLS !== 'boolean') {
    return `Campo requireTLS ${protocol} deve ser booleano.`
  }
  if (config.user !== undefined && typeof config.user !== 'string') {
    return `Usuário ${protocol} inválido.`
  }
  if (!options.allowPrivateHost && isPrivateOrLocalHost(host)) {
    return `Servidor ${protocol} "${host}" é loopback/privado/link-local; habilite allowPrivateHost explicitamente se for intencional.`
  }
  return null
}

// ---------------------------------------------------------------------------
// Backend HTML sanitizer (BE-15)
// The worker has no DOM, so this is a conservative tokenizer/allowlist pass.
// It mirrors the forbid-list used by src/services/sanitize-html.ts and runs
// before HTML is returned by read_email or written to the message cache.
// ---------------------------------------------------------------------------

const HTML_DROP_WITH_CONTENT = new Set([
  'script', 'iframe', 'object', 'embed', 'applet', 'form', 'template', 'svg',
  'math', 'noscript', 'textarea', 'title', 'xmp', 'plaintext', 'frame', 'frameset'
])
const HTML_FORBIDDEN_TAGS = new Set([
  ...HTML_DROP_WITH_CONTENT, 'base', 'meta', 'link', 'input', 'button', 'select',
  'option', 'optgroup', 'param', 'source', 'track'
])
const HTML_VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta',
  'param', 'source', 'track', 'wbr'
])
const HTML_FORBIDDEN_ATTRS = new Set([
  'srcdoc', 'formaction', 'action', 'method', 'ping', 'srcset', 'dynsrc', 'lowsrc',
  'xlink:href', 'xmlns', 'http-equiv', 'contenteditable'
])
const HTML_URL_ATTRS = new Set(['href', 'src', 'background', 'poster', 'cite', 'longdesc', 'usemap', 'data'])

function escapeHtmlText(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function escapeHtmlAttr(value: string): string {
  return String(value)
    // Preserve entities already present in the parsed attribute value (for
    // example `&amp;` in signed image URLs). Re-escaping every `&` turned them
    // into `&amp;amp;` and broke remote/signed URLs after sanitization.
    .replace(/&(?!(?:[a-zA-Z][a-zA-Z0-9]+|#\d+|#x[0-9a-fA-F]+);)/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

function decodeEntitiesForScheme(value: string): string {
  let out = String(value || '')
  out = out.replace(/&#x([0-9a-f]+);?/gi, (_m, hex) => {
    const code = parseInt(hex, 16)
    return Number.isFinite(code) ? String.fromCodePoint(code) : ''
  })
  out = out.replace(/&#(\d+);?/g, (_m, dec) => {
    const code = parseInt(dec, 10)
    return Number.isFinite(code) ? String.fromCodePoint(code) : ''
  })
  return out
    .replace(/&colon;?/gi, ':')
    .replace(/&tab;?/gi, '\t')
    .replace(/&newline;?/gi, '\n')
    .replace(/&amp;?/gi, '&')
    .replace(/&quot;?/gi, '"')
    .replace(/&apos;?|&#39;?/gi, "'")
    .replace(/&lt;?/gi, '<')
    .replace(/&gt;?/gi, '>')
}

function hasUnsafeUrlScheme(value: string): boolean {
  let decoded = decodeEntitiesForScheme(value)
  // Some browsers ignore control characters / whitespace inside schemes.
  decoded = decoded.replace(/[\u0000-\u0020\u007f-\u009f\u200b-\u200f\ufeff]/g, '').toLowerCase()
  if (!decoded) return false
  if (/^(javascript|vbscript|file):/.test(decoded)) return true
  if (decoded.startsWith('data:')) {
    return !/^data:image\/(png|jpe?g|gif|webp|bmp);base64,/.test(decoded)
  }
  const scheme = decoded.match(/^([a-z][a-z0-9+.-]*):/)
  if (scheme) return !['http', 'https', 'mailto', 'tel', 'cid'].includes(scheme[1])
  return false
}

function sanitizeCssText(css: string): string {
  return String(css || '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/expression\s*\(/gi, '(')
    .replace(/@import\b[^;]*;?/gi, '')
    .replace(/(?:behavior|-moz-binding)\s*:[^;}]*/gi, '')
    .replace(/javascript\s*:/gi, '')
    .replace(/vbscript\s*:/gi, '')
    .replace(/url\s*\(\s*(['"]?)\s*(?!data:image\/|https?:\/\/|cid:)[^)]*\)/gi, 'url("")')
}

function sanitizeStyleAttr(value: string): string {
  return sanitizeCssText(value)
}

function sanitizeHtmlAttributes(rawAttrs: Array<{ name: string; value: string | null }>): string {
  let out = ''
  for (const attr of rawAttrs) {
    const originalName = String(attr.name || '')
    const name = originalName.toLowerCase()
    if (!/^[a-z_:][a-z0-9_:.-]*$/i.test(originalName)) continue
    if (name.startsWith('on')) continue
    if (HTML_FORBIDDEN_ATTRS.has(name)) continue
    if (attr.value === null) {
      out += ` ${name}`
      continue
    }
    let value = attr.value
    if (name === 'style') {
      value = sanitizeStyleAttr(value)
    } else if (HTML_URL_ATTRS.has(name)) {
      if (hasUnsafeUrlScheme(value)) continue
    }
    out += ` ${name}="${escapeHtmlAttr(value)}"`
  }
  return out
}

function sanitizeEmailHtmlForStorage(rawHtml: unknown): string {
  if (rawHtml === undefined || rawHtml === null) return ''
  const input = String(rawHtml)
  if (!input) return ''
  let out = ''
  let i = 0
  const len = input.length

  while (i < len) {
    const lt = input.indexOf('<', i)
    if (lt === -1) {
      out += input.slice(i)
      break
    }
    if (lt > i) out += input.slice(i, lt)

    if (input.startsWith('<!--', lt)) {
      const end = input.indexOf('-->', lt + 4)
      if (end === -1) break
      i = end + 3
      continue
    }
    if (input[lt + 1] === '!' || input[lt + 1] === '?') {
      const end = input.indexOf('>', lt + 2)
      if (end === -1) break
      i = end + 1
      continue
    }

    const closing = input[lt + 1] === '/'
    let j = lt + (closing ? 2 : 1)
    while (j < len && /\s/.test(input[j])) j++
    const nameStart = j
    while (j < len && /[a-zA-Z0-9:-]/.test(input[j])) j++
    const tagName = input.slice(nameStart, j).toLowerCase()
    if (!tagName || !/^[a-z][a-z0-9:-]*$/.test(tagName)) {
      out += '&lt;'
      i = lt + 1
      continue
    }

    if (closing) {
      const end = input.indexOf('>', j)
      if (end === -1) break
      i = end + 1
      if (HTML_FORBIDDEN_TAGS.has(tagName) || HTML_VOID_TAGS.has(tagName)) continue
      out += `</${tagName}>`
      continue
    }

    let k = j
    const attrs: Array<{ name: string; value: string | null }> = []
    let selfClosing = false
    let malformed = false
    while (k < len) {
      while (k < len && /\s/.test(input[k])) k++
      if (k >= len) {
        malformed = true
        break
      }
      if (input[k] === '>') {
        k++
        break
      }
      if (input[k] === '/' && input[k + 1] === '>') {
        selfClosing = true
        k += 2
        break
      }
      if (input[k] === '/') {
        k++
        continue
      }
      const attrStart = k
      while (k < len && !/[\s=/>]/.test(input[k])) k++
      const attrName = input.slice(attrStart, k)
      if (!attrName) {
        k++
        continue
      }
      while (k < len && /\s/.test(input[k])) k++
      let attrValue: string | null = null
      if (input[k] === '=') {
        k++
        while (k < len && /\s/.test(input[k])) k++
        if (input[k] === '"' || input[k] === "'") {
          const quote = input[k]
          k++
          const valueStart = k
          const close = input.indexOf(quote, k)
          if (close === -1) {
            malformed = true
            k = len
            break
          }
          attrValue = input.slice(valueStart, close)
          k = close + 1
        } else {
          const valueStart = k
          while (k < len && !/[\s>]/.test(input[k])) k++
          attrValue = input.slice(valueStart, k)
        }
      }
      attrs.push({ name: attrName, value: attrValue })
    }
    if (malformed) break
    i = k

    if (HTML_FORBIDDEN_TAGS.has(tagName)) {
      if (HTML_DROP_WITH_CONTENT.has(tagName) && !selfClosing) {
        const closeRe = new RegExp(`</\\s*${tagName}\\s*>`, 'i')
        const rest = input.slice(i)
        const match = closeRe.exec(rest)
        if (match) i += match.index + match[0].length
        else i = len
      }
      continue
    }

    if (tagName === 'style') {
      if (selfClosing) {
        out += `<style${sanitizeHtmlAttributes(attrs)}></style>`
        continue
      }
      const rest = input.slice(i)
      const closeMatch = /<\/\s*style\s*>/i.exec(rest)
      if (!closeMatch) {
        i = len
        out += `<style${sanitizeHtmlAttributes(attrs)}>${sanitizeCssText(rest)}</style>`
        continue
      }
      const css = rest.slice(0, closeMatch.index)
      i += closeMatch.index + closeMatch[0].length
      out += `<style${sanitizeHtmlAttributes(attrs)}>${sanitizeCssText(css)}</style>`
      continue
    }

    const attrOut = sanitizeHtmlAttributes(attrs)
    if (HTML_VOID_TAGS.has(tagName)) {
      out += `<${tagName}${attrOut}>`
    } else {
      out += `<${tagName}${attrOut}${selfClosing ? ' /' : ''}>`
    }
  }
  return out
}

/**
 * Diagnostics go through an injected sink so the worker can route them to the
 * host's `log` channel (written at info level). Writing them to stderr would
 * make the host label every extension warning as `[ERROR]`, which is
 * misleading: a slow read or an automatic retry is not a failure.
 */
let diagnosticSink: ((message: string) => void) | null = null

/** Sets where diagnostics go; `null` falls back to stdout. */
function setDiagnosticSink(sink: ((message: string) => void) | null): void {
  diagnosticSink = sink
}

function logInfo(message: string): void {
  try {
    if (diagnosticSink) {
      diagnosticSink(message)
      return
    }
  } catch {}
  // Standalone runs (tests, CLI) keep the message on stdout.
  console.log(`[momai-emails] ${message}`)
}

/** Emits a diagnostic through the sink configured by the worker (or stdout). */
function logDiagnostic(message: string): void {
  logInfo(message)
}

/** How long parsed-message and attachment caches are kept on disk. */
const MESSAGE_CACHE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000

/**
 * Removes the local cache (parsed body, attachments and thumbnails) of one
 * message across every UIDVALIDITY version (and the legacy path). Called
 * after delete/move so content the user removed stops living on disk; the
 * copy on the mail server is never touched.
 */
function invalidateMessageCache(
  account: any,
  folder: string,
  uid: string | number,
  uidValidity?: string | number
): void {
  const uidKey = collisionSafeCacheSegment(uid === '' || uid === undefined || uid === null ? 'unknown' : uid)
  try {
    const folderRoot = getMessageCacheFolderRoot(account, folder)
    if (uidValidity !== undefined && uidValidity !== null) {
      fs.rmSync(path.join(folderRoot, getUidValiditySegment(uidValidity), uidKey), {
        recursive: true,
        force: true
      })
    } else {
      for (const entry of fs.readdirSync(folderRoot, { withFileTypes: true })) {
        if (!entry.isDirectory() || !/^v\d+$/.test(entry.name)) continue
        fs.rmSync(path.join(folderRoot, entry.name, uidKey), { recursive: true, force: true })
      }
    }
  } catch {
    // Cache removal is best effort and must never break the mail operation.
  }
  try {
    fs.rmSync(getLegacyMessageCacheDir(account, folder, uid), { recursive: true, force: true })
  } catch {
    // Legacy cache cleanup is best effort as well.
  }
}

const PRUNE_BATCH_SIZE = 50

function removeExpiredCacheDirSync(dir: string, now: number, maxAgeMs: number): boolean {
  try {
    const st = fs.statSync(dir)
    if (now - st.mtimeMs > maxAgeMs) {
      fs.rmSync(dir, { recursive: true, force: true })
      return true
    }
  } catch {}
  return false
}

/**
 * Age-based cleanup of the whole message cache. Understands both the current
 * layout (base/account/folder/v<uidvalidity>/uid) and the legacy layout
 * (base/account/folder/uid); only expired message directories are removed.
 */
function pruneMessageCache(maxAgeMs: number = MESSAGE_CACHE_MAX_AGE_MS): number {
  const base = getAttachmentsBaseDir()
  let removed = 0
  const now = Date.now()
  let accountEntries: any[]
  try {
    accountEntries = fs.readdirSync(base, { withFileTypes: true })
  } catch {
    return 0
  }
  for (const accountEntry of accountEntries) {
    if (!accountEntry.isDirectory()) continue
    const accountDir = path.join(base, accountEntry.name)
    let folderEntries: any[]
    try {
      folderEntries = fs.readdirSync(accountDir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const folderEntry of folderEntries) {
      if (!folderEntry.isDirectory()) continue
      const folderDir = path.join(accountDir, folderEntry.name)
      let folderChildren: any[]
      try {
        folderChildren = fs.readdirSync(folderDir, { withFileTypes: true })
      } catch {
        continue
      }
      if (isNewCacheSegment(folderEntry.name)) {
        for (const validityEntry of folderChildren) {
          if (!validityEntry.isDirectory() || !/^v\d+$/.test(validityEntry.name)) continue
          const validityDir = path.join(folderDir, validityEntry.name)
          let uidEntries: any[]
          try {
            uidEntries = fs.readdirSync(validityDir, { withFileTypes: true })
          } catch {
            continue
          }
          for (const uidEntry of uidEntries) {
            if (!uidEntry.isDirectory()) continue
            if (removeExpiredCacheDirSync(path.join(validityDir, uidEntry.name), now, maxAgeMs)) {
              removed += 1
            }
          }
        }
      } else {
        // Legacy layout: children are message (uid) directories.
        for (const uidEntry of folderChildren) {
          if (!uidEntry.isDirectory()) continue
          if (removeExpiredCacheDirSync(path.join(folderDir, uidEntry.name), now, maxAgeMs)) {
            removed += 1
          }
        }
      }
    }
  }
  return removed
}

/**
 * Async/batched version of pruneMessageCache for worker startup so walking a
 * large cache never blocks the event loop. Yields between batches.
 */
async function pruneMessageCacheAsync(maxAgeMs: number = MESSAGE_CACHE_MAX_AGE_MS): Promise<number> {
  const fsp = fs.promises
  const base = getAttachmentsBaseDir()
  let removed = 0
  let processed = 0
  const now = Date.now()
  const maybeYield = async () => {
    processed += 1
    if (processed % PRUNE_BATCH_SIZE === 0) {
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
  }
  const removeExpired = async (dir: string): Promise<boolean> => {
    try {
      const st = await fsp.stat(dir)
      if (now - st.mtimeMs > maxAgeMs) {
        await fsp.rm(dir, { recursive: true, force: true })
        return true
      }
    } catch {}
    return false
  }
  let accountEntries: any[]
  try {
    accountEntries = await fsp.readdir(base, { withFileTypes: true })
  } catch {
    return 0
  }
  for (const accountEntry of accountEntries) {
    if (!accountEntry.isDirectory()) continue
    const accountDir = path.join(base, accountEntry.name)
    let folderEntries: any[]
    try {
      folderEntries = await fsp.readdir(accountDir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const folderEntry of folderEntries) {
      if (!folderEntry.isDirectory()) continue
      const folderDir = path.join(accountDir, folderEntry.name)
      let folderChildren: any[]
      try {
        folderChildren = await fsp.readdir(folderDir, { withFileTypes: true })
      } catch {
        continue
      }
      if (isNewCacheSegment(folderEntry.name)) {
        for (const validityEntry of folderChildren) {
          if (!validityEntry.isDirectory() || !/^v\d+$/.test(validityEntry.name)) continue
          const validityDir = path.join(folderDir, validityEntry.name)
          let uidEntries: any[]
          try {
            uidEntries = await fsp.readdir(validityDir, { withFileTypes: true })
          } catch {
            continue
          }
          for (const uidEntry of uidEntries) {
            if (!uidEntry.isDirectory()) continue
            await maybeYield()
            if (await removeExpired(path.join(validityDir, uidEntry.name))) removed += 1
          }
        }
      } else {
        for (const uidEntry of folderChildren) {
          if (!uidEntry.isDirectory()) continue
          await maybeYield()
          if (await removeExpired(path.join(folderDir, uidEntry.name))) removed += 1
        }
      }
    }
  }
  return removed
}

// Document previews are rendered at this width; PDFs up to this size also keep
// an inline base64 copy so the reader can draw a fallback preview without I/O.
const DOCUMENT_THUMBNAIL_WIDTH = 400
const MAX_INLINE_PDF_BYTES = 15 * 1024 * 1024
const MAX_INLINE_IMAGE_BYTES = 5 * 1024 * 1024

interface ConnectionTestResult {
  ok: boolean
  imapOk: boolean
  smtpOk: boolean
  error?: string
}

/**
 * Formats IMAP error details into a descriptive message.
 */
function formatImapError(err: any): string {
  if (!err) return 'Unknown error'
  if (typeof err === 'string') return err
  const parts: string[] = []
  if (err.responseText) {
    parts.push(err.responseText)
  }
  if (err.message && (!err.responseText || !err.responseText.includes(err.message))) {
    parts.push(err.message)
  }
  if (err.command) {
    parts.push(`(command: ${err.command})`)
  }
  if (parts.length > 0) {
    return parts.join(' - ')
  }
  return String(err)
}

// IMAP operational timeouts to prevent worker starvation and 120s locks
const IMAP_CONNECTION_TIMEOUT_MS = 15000
const IMAP_GREETING_TIMEOUT_MS = 10000
const IMAP_SOCKET_TIMEOUT_MS = 30000
const IMAP_LOCK_TIMEOUT_MS = 15000
const IMAP_OPERATION_TIMEOUT_MS = 35000
const SMTP_SEND_TIMEOUT_MS = 120000

/**
 * Upper bound for reading one folder page (lock + search + fetch). Kept below
 * the renderer's command timeout so a slow server always produces a real error
 * with a cause, instead of an opaque client-side timeout.
 */
const IMAP_LIST_TIMEOUT_MS = 25000

/** Bounds for best-effort category lookups so one slow search cannot stall a listing. */
const CATEGORY_SEARCH_TIMEOUT_MS = 10000
const CATEGORY_LOOKUP_DEADLINE_MS = 20000

/**
 * A transient failure gets one more attempt on a fresh socket, inside the same
 * budget. Unbounded/recursive retries are deliberately avoided: they multiply
 * load on the single IMAP socket (which is what made every folder wait behind
 * one stuck read), and permanent failures (missing folder, bad credentials,
 * server quota) never fix themselves by retrying.
 */
const FOLDER_READ_MAX_ATTEMPTS = 2

/** Pause before the retry so a momentary network blip has time to clear. */
const FOLDER_READ_RETRY_BACKOFF_MS = 400

/** A retry is only started when this much of the budget is still available. */
const FOLDER_READ_MIN_RETRY_BUDGET_MS = 4000

/** Folder reads slower than this are reported as info so slow servers show up. */
const SLOW_FOLDER_READ_WARN_MS = 8000

function createAbortError(message = 'Operação cancelada.'): Error {
  const err = new Error(message) as Error & { code?: string }
  err.name = 'AbortError'
  err.code = 'ABORT_ERR'
  return err
}

function createTimeoutError(message: string): Error {
  const err = new Error(message) as Error & { code?: string }
  err.code = 'ETIMEDOUT'
  return err
}

function isAbortError(err: any): boolean {
  return Boolean(err && (err.name === 'AbortError' || err.code === 'ABORT_ERR'))
}

function throwIfAborted(signal?: any): void {
  if (!signal || !signal.aborted) return
  const reason = signal.reason
  throw reason instanceof Error ? reason : createAbortError()
}

/**
 * Wraps a promise with a timeout and optional AbortSignal. Rejects with an
 * error if the timeout expires or the signal aborts. Note: underlying
 * operations that do not natively accept an AbortSignal are cleaned up by the
 * caller (socket release / transporter close).
 */
function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  errorMsg: string,
  signal?: any
): Promise<T> {
  if (signal?.aborted) {
    promise.catch(() => {})
    return Promise.reject(createAbortError())
  }
  let timer: NodeJS.Timeout | null = null
  let onAbort: (() => void) | null = null
  return new Promise<T>((resolve, reject) => {
    let settled = false
    const finish = (fn: () => void) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      if (signal && onAbort) {
        try { signal.removeEventListener('abort', onAbort) } catch {}
      }
      fn()
    }
    timer = setTimeout(() => {
      finish(() => reject(createTimeoutError(errorMsg)))
    }, ms)
    if (signal) {
      onAbort = () => finish(() => reject(createAbortError()))
      try { signal.addEventListener('abort', onAbort, { once: true }) } catch {}
    }
    promise.then(
      (value) => finish(() => resolve(value)),
      (err) => finish(() => reject(err))
    )
  })
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Whether a failed folder read is worth one more attempt on a fresh socket.
 * Missing mailboxes, bad credentials and server quota are permanent from the
 * caller's point of view: retrying them only burns the budget and makes the
 * connection limit worse.
 */
function isRetryableFolderReadError(err: any): boolean {
  if (!err || isMissingMailboxError(err)) return false
  const kind = classifyImapError(err)
  return kind === 'network' || kind === 'other'
}

/**
 * Builds the ImapFlow options. Exported for tests: certificates are always
 * verified and non-secure ports are forced to upgrade with STARTTLS.
 */
function buildImapClientOptions(account: any) {
  const secure = Boolean(account.imap?.secure)
  return {
    host: account.imap?.host || '',
    port: validatePortValue(account.imap?.port, 993, 'IMAP'),
    secure,
    auth: {
      user: account.imap?.user || account.email,
      pass: account.password || ''
    },
    // Gmail's IMAP documentation recommends clients identify themselves with
    // the IMAP ID command (RFC 2971) so the server can reach the vendor if an
    // extension changes.
    clientInfo: {
      name: 'MomAI Emails',
      vendor: 'MomAI'
    },
    logger: false,
    emitLogs: false,
    connectionTimeout: IMAP_CONNECTION_TIMEOUT_MS,
    greetingTimeout: IMAP_GREETING_TIMEOUT_MS,
    socketTimeout: IMAP_SOCKET_TIMEOUT_MS,
    ...(secure ? {} : { doSTARTTLS: true })
  }
}

/**
 * Creates an ImapFlow client instance for the specified account.
 */
function createImapClient(account: any) {
  const client = new ImapFlow(buildImapClientOptions(account))
  client.on('error', (err: any) => {
    console.warn(
      `[momai-emails] IMAP connection error for ${account.imap?.host || account.email}:`,
      err?.message || err
    )
  })
  return client
}

/**
 * Builds the Nodemailer transport options. Exported for tests: no
 * rejectUnauthorized override and STARTTLS required on non-secure ports.
 */
function buildSmtpTransportOptions(account: any) {
  const secure = Boolean(account.smtp?.secure)
  // STARTTLS is required by default on plaintext SMTP (secure:false). An
  // explicit requireTLS:false remains the documented opt-out for legacy
  // servers that cannot negotiate TLS.
  const requireTLS = secure ? account.smtp?.requireTLS === true : account.smtp?.requireTLS !== false
  return {
    host: account.smtp?.host,
    port: validatePortValue(account.smtp?.port, 587, 'SMTP'),
    secure,
    requireTLS,
    auth: {
      user: account.smtp?.user || account.email,
      pass: account.password || ''
    }
  }
}

/**
 * Creates a Nodemailer transporter for the specified account.
 */
function createSmtpTransporter(account: any) {
  return nodemailer.createTransport(buildSmtpTransportOptions(account))
}

// Active IMAP connection pool (1 warm client per account)
const imapPool = new Map<string, any>()
const connectionPromises = new Map<string, Promise<any>>()
let mailboxArrivalListener: ((accountKey: string) => void) | null = null

function setMailboxArrivalListener(listener: ((accountKey: string) => void) | null): void {
  mailboxArrivalListener = typeof listener === 'function' ? listener : null
}

/**
 * Get or create an active, authenticated IMAP connection for the account.
 * Reuses the existing open socket (0ms latency instead of 2-3s cold handshake).
 */
async function getConnectedImapClient(account: any) {
  const key = account.id || account.email
  let client = imapPool.get(key)

  if (client && client.usable) {
    return client
  }

  // If a connection attempt is currently in flight for this account, wait for it
  if (connectionPromises.has(key)) {
    return connectionPromises.get(key)
  }

  const connectTask = (async () => {
    let instance: any = null
    try {
      if (client) {
        const stale = client
        try { stale.logout().catch(() => {}) } catch {}
        if (imapPool.get(key) === stale) imapPool.delete(key)
      }

      instance = createImapClient(account)
      client = instance
      instance.on('close', () => {
        if (imapPool.get(key) === instance) imapPool.delete(key)
      })
      instance.on('error', () => {
        if (imapPool.get(key) === instance) imapPool.delete(key)
      })
      instance.on('exists', (event: any) => {
        try {
          const count = Number(event?.count || 0)
          const prevCount = Number(event?.prevCount || 0)
          const pathUpper = String(event?.path || instance?.mailbox?.path || 'INBOX').toUpperCase()
          if (count > prevCount && pathUpper === 'INBOX') {
            mailboxArrivalListener?.(key)
          }
        } catch {}
      })

      const connectPromise = instance.connect()
      let timer: NodeJS.Timeout | null = null
      const timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(() => {
          try { instance.close() } catch {}
          reject(new Error(`Timeout de conexão IMAP após ${IMAP_CONNECTION_TIMEOUT_MS}ms para ${account.imap?.host || account.email}`))
        }, IMAP_CONNECTION_TIMEOUT_MS)
      })

      try {
        await Promise.race([connectPromise, timeoutPromise])
      } finally {
        if (timer) clearTimeout(timer)
      }

      imapPool.set(key, instance)
      return instance
    } catch (err) {
      if (instance && imapPool.get(key) === instance) imapPool.delete(key)
      throw err
    } finally {
      connectionPromises.delete(key)
    }
  })()

  connectionPromises.set(key, connectTask)
  return connectTask
}

/**
 * Release a client from the pool (e.g. when account is removed or on connection failure)
 */
function releaseImapClient(accountId: string) {
  const client = imapPool.get(accountId)
  if (client) {
    // Remove only if the pooled entry is still this exact instance; a stale
    // close/error event must never evict a newer reconnected client.
    if (imapPool.get(accountId) === client) imapPool.delete(accountId)
    try { client.logout().catch(() => {}) } catch {}
  }
}

/**
 * Release all active IMAP clients from the pool (e.g. on worker shutdown)
 */
function releaseAllImapClients() {
  const clients = Array.from(imapPool.values())
  imapPool.clear()
  for (const client of clients) {
    try { client.logout().catch(() => {}) } catch {}
  }
}

if (typeof process !== 'undefined' && typeof process.on === 'function') {
  const shutdownCleanup = () => {
    try { releaseAllImapClients() } catch {}
  }
  process.once('exit', shutdownCleanup)
  process.once('SIGINT', shutdownCleanup)
  process.once('SIGTERM', shutdownCleanup)
}

/**
 * Whether an IMAP error means the mailbox itself is absent (as opposed to a
 * broken connection). Missing mailboxes must never trigger a reconnect loop:
 * the answer will not change, and the caller has to report the real cause.
 */
function isMissingMailboxError(err: any): boolean {
  if (!err) return false
  if (err.mailboxMissing === true) return true
  const text = `${err.responseText || ''} ${err.message || ''}`.toLowerCase()
  return (
    text.includes('does not exist') ||
    text.includes('no such mailbox') ||
    text.includes('unknown mailbox') ||
    text.includes('nonexistent') ||
    text.includes('non-existent')
  )
}

/**
 * Tags an error with the mailbox it refers to so the UI can explain it. The
 * original error is kept as `cause` for diagnostics.
 */
function markFolderError(err: any, folder: string, message?: string): Error {
  const base = new Error(message || (err instanceof Error ? err.message : String(err)))
  const tagged = base as Error & { folder?: string; mailboxMissing?: boolean; cause?: unknown; code?: string; name?: string }
  tagged.folder = folder
  tagged.cause = err
  if (isMissingMailboxError(err)) tagged.mailboxMissing = true
  if (err?.code) tagged.code = err.code
  if (err?.name === 'AbortError') tagged.name = 'AbortError'
  return tagged
}

/** Requests a mailbox lock, omitting the options argument when there is none. */
function requestMailboxLock(client: any, folder: string, lockOptions?: { readOnly?: boolean }) {
  return lockOptions ? client.getMailboxLock(folder, lockOptions) : client.getMailboxLock(folder)
}

/**
 * Safely acquires a mailbox lock with a timeout. If the lock times out on a
 * pooled connection (e.g. after OS sleep or a stale half-open socket), the
 * stale client is released and a fresh connection is attempted once. A
 * missing mailbox fails immediately: reconnecting cannot create it, and the
 * caller must not report an absent folder as an empty one.
 */
async function acquireMailboxLock(
  account: any,
  client: any,
  folder: string,
  timeoutMs = IMAP_LOCK_TIMEOUT_MS,
  getConnectedClientFn?: (acc: any) => Promise<any>,
  lockOptions?: { readOnly?: boolean }
): Promise<{ client: any; lock: any }> {
  const firstAttempt = requestMailboxLock(client, folder, lockOptions)
  try {
    const lock = await withTimeout(
      firstAttempt,
      timeoutMs,
      `Timeout (${timeoutMs}ms) aguardando liberação da pasta "${folder}" no IMAP`
    )
    return { client, lock }
  } catch (err: any) {
    releaseLockWhenSettled(firstAttempt)
    if (isMissingMailboxError(err)) throw markFolderError(err, folder)
    const key = account.id || account.email
    releaseImapClient(key)
    const connectFn = getConnectedClientFn || getConnectedImapClient
    const freshClient = await connectFn(account)
    const retryAttempt = requestMailboxLock(freshClient, folder, lockOptions)
    try {
      const freshLock = await withTimeout(
        retryAttempt,
        timeoutMs,
        `Timeout (${timeoutMs}ms) ao obter pasta "${folder}" após reconexão`
      )
      return { client: freshClient, lock: freshLock }
    } catch (retryErr: any) {
      releaseLockWhenSettled(retryAttempt)
      throw markFolderError(retryErr, folder)
    }
  }
}

/**
 * Runs a mailbox operation under a timed, self-healing mailbox lock. Every
 * mutating path goes through this helper so a wedged socket can never hold the
 * mailbox lock indefinitely, and an abandoned lock request is released if it
 * is granted after the timeout.
 */
async function withMailboxLock<T>(
  account: any,
  folder: string,
  fn: (client: any, lock: any) => Promise<T>,
  options: {
    timeoutMs?: number
    lockOptions?: { readOnly?: boolean }
    getConnectedClientFn?: (acc: any) => Promise<any>
    signal?: any
  } = {}
): Promise<T> {
  throwIfAborted(options.signal)
  const connected = await getConnectedImapClient(account)
  const acquired = await acquireMailboxLock(
    account,
    connected,
    folder,
    options.timeoutMs ?? IMAP_LOCK_TIMEOUT_MS,
    options.getConnectedClientFn,
    options.lockOptions
  )
  try {
    throwIfAborted(options.signal)
    return await fn(acquired.client, acquired.lock)
  } finally {
    if (acquired.lock && typeof acquired.lock.release === 'function') {
      try {
        acquired.lock.release()
      } catch {}
    }
  }
}

/**
 * Test both IMAP and SMTP connections for an account.
 */
async function testAccountConnection(account: any): Promise<ConnectionTestResult> {
  let imapOk = false
  let smtpOk = false
  let errorMsg = ''
  const allowPrivateHost = account?.allowPrivateHost === true
  const imapError = validateMailServerConfig('IMAP', account?.imap, { allowPrivateHost })
  if (imapError) return { ok: false, imapOk: false, smtpOk: false, error: imapError }
  const smtpError = validateMailServerConfig('SMTP', account?.smtp, { allowPrivateHost })
  if (smtpError) return { ok: false, imapOk: false, smtpOk: false, error: smtpError }

  // 1. Test IMAP
  const client = createImapClient(account)
  try {
    await client.connect()
    imapOk = true
    await client.logout().catch(() => {})
  } catch (err: any) {
    const detail = formatImapError(err)
    errorMsg = `Falha IMAP (${account.imap?.host}:${account.imap?.port}): ${detail}`
    return { ok: false, imapOk: false, smtpOk: false, error: errorMsg }
  }

  // 2. Test SMTP
  const transporter = createSmtpTransporter(account)
  try {
    await transporter.verify()
    smtpOk = true
  } catch (err: any) {
    errorMsg = `Falha SMTP (${account.smtp?.host}:${account.smtp?.port}): ${err?.message || err}`
    return { ok: false, imapOk, smtpOk: false, error: errorMsg }
  }

  return { ok: imapOk && smtpOk, imapOk, smtpOk }
}

function normalizeWindowHours(value: any): number {
  return value === 24 ? 24 : 48
}

function getUnreadWindowStart(windowHours?: number): Date {
  const hours = normalizeWindowHours(windowHours ?? 48)
  return new Date(Date.now() - hours * 60 * 60 * 1000)
}

/**
 * Attaches a cleanup to a lock request that was abandoned after a timeout: if
 * the lock is granted later, it is released immediately so the client's lock
 * queue is never permanently blocked by a caller that already gave up.
 */
function releaseLockWhenSettled(lockPromise: any): void {
  if (!lockPromise || typeof lockPromise.then !== 'function') return
  lockPromise
    .then((lock: any) => {
      try {
        lock?.release?.()
      } catch {}
    })
    .catch(() => {})
}

/**
 * Count unread messages received inside the badge window in a single folder.
 * Returns null when the search fails or times out so callers can fall back to
 * STATUS; the badge recount must never wedge the shared IMAP client.
 */
async function countUnreadInWindowInFolder(client: any, folderPath: string, windowHours?: number): Promise<number | null> {
  let lock: any = null
  const lockRequest = client.getMailboxLock(folderPath, { readOnly: true })
  try {
    lock = await withTimeout(
      lockRequest,
      IMAP_LOCK_TIMEOUT_MS,
      `Timeout (${IMAP_LOCK_TIMEOUT_MS}ms) aguardando liberação da pasta "${folderPath}" no IMAP`
    )
    try {
      const uids = await withTimeout(
        client.search({ seen: false, since: getUnreadWindowStart(windowHours) }, { uid: true }),
        IMAP_OPERATION_TIMEOUT_MS,
        `Timeout (${IMAP_OPERATION_TIMEOUT_MS}ms) ao contar não lidos em "${folderPath}"`
      )
      return Array.isArray(uids) ? uids.length : 0
    } finally {
      if (lock && typeof lock.release === 'function') {
        try { lock.release() } catch {}
      }
    }
  } catch {
    releaseLockWhenSettled(lockRequest)
    return null
  }
}



const inFlightMailboxes = new Map<string, Promise<any>>()
const mailboxesCache = new Map<string, { folders: any[]; timestamp: number }>()
const MAILBOXES_CACHE_TTL_MS = 8000

/**
 * List folders/mailboxes for an account.
 * Badges show only unread messages inside the recent window (SINCE + UNSEEN).
 */
async function listMailboxes(account: any, windowHours?: number) {
  const accountKey = `${account.id || account.email}:${windowHours ?? 48}`

  const cached = mailboxesCache.get(accountKey)
  if (cached && Date.now() - cached.timestamp < MAILBOXES_CACHE_TTL_MS) {
    return cached.folders
  }

  const inFlight = inFlightMailboxes.get(accountKey)
  if (inFlight) {
    return inFlight
  }

  const promise = (async () => {
    try {
      const client = await getConnectedImapClient(account)
      const list = await client.list()
      const validItems = list.filter((item: any) => !(item.flags && item.flags.has('\\Noselect')))

      const folders: any[] = []
      // Gmail's "[Gmail]/All Mail" carries the \All special-use flag. It holds
      // every message from every folder, so searching it for a badge would
      // duplicate the whole mailbox and burn the documented IMAP bandwidth
      // quota (2500 MB/day; Google suspends accounts that keep retrying).
      const skipWindowRecount = new Set<string>()
      for (const item of validItems) {
        let role = 'custom'
        const special = item.specialUse || ''
        const pathLower = item.path.toLowerCase()
        const normalizedPath = pathLower.replace(/^\[gmail\]\/?/i, '').trim()
        const isAllMail =
          special === '\\All' ||
          normalizedPath === 'all' ||
          normalizedPath === 'all mail' ||
          normalizedPath === 'todos os e-mails' ||
          normalizedPath === 'todos os emails'
        if (special === '\\Inbox' || pathLower === 'inbox') role = 'inbox'
        else if (special === '\\Important' || pathLower.includes('important') || pathLower.includes('importante')) role = 'important'
        else if (special === '\\Flagged' || pathLower.includes('starred') || pathLower.includes('estrela') || pathLower.includes('favorit')) role = 'starred'
        else if (special === '\\Sent' || pathLower.includes('sent') || pathLower.includes('enviad')) role = 'sent'
        else if (special === '\\Drafts' || pathLower.includes('draft') || pathLower.includes('rascunh')) role = 'drafts'
        else if (special === '\\Trash' || pathLower.includes('trash') || pathLower.includes('lixeir')) role = 'trash'
        else if (special === '\\Junk' || pathLower.includes('junk') || pathLower.includes('spam')) role = 'junk'
        else if (special === '\\Archive' || pathLower.includes('archiv') || pathLower.includes('arquivo')) role = 'archive'
        if (isAllMail) skipWindowRecount.add(item.path)

        let status = { unseen: 0, messages: 0 }
        try {
          status = await client.status(item.path, { unseen: true, messages: true })
        } catch {}

        folders.push({
          path: item.path,
          name: item.name,
          role,
          unreadCount: status.unseen || 0,
          totalCount: status.messages || 0
        })
      }

      // Sequential window recount: only for folders that actually have unread items
      for (const folder of folders) {
        if (!folder.unreadCount || folder.unreadCount <= 0 || skipWindowRecount.has(folder.path)) {
          ;(folder as any).totalUnread = folder.unreadCount || 0
          ;(folder as any).unreadToday = folder.unreadCount || 0
          ;(folder as any).unreadWindow = folder.unreadCount || 0
          continue
        }
        try {
          const windowCount = await countUnreadInWindowInFolder(client, folder.path, windowHours)
          if (typeof windowCount === 'number') {
            ;(folder as any).totalUnread = folder.unreadCount
            ;(folder as any).unreadToday = windowCount
            ;(folder as any).unreadWindow = windowCount
            folder.unreadCount = windowCount
          }
        } catch {}
      }

      folders.sort((a, b) => {
        if (a.role === 'inbox') return -1
        if (b.role === 'inbox') return 1
        return a.name.localeCompare(b.name)
      })

      mailboxesCache.set(accountKey, { folders, timestamp: Date.now() })
      return folders
    } catch (err: any) {
      releaseImapClient(account.id || account.email)
      throw new Error(formatImapError(err))
    } finally {
      inFlightMailboxes.delete(accountKey)
    }
  })()

  inFlightMailboxes.set(accountKey, promise)
  return promise
}

/**
 * Get mailbox status (message counts and uidNext) without mailbox lock.
 */
async function getMailboxStatus(account: any, folder = 'INBOX') {
  let client: any
  try {
    client = await getConnectedImapClient(account)
  } catch (err: any) {
    releaseImapClient(account.id || account.email)
    return { ok: false, error: formatImapError(err), messages: 0, unseen: 0, uidNext: 0 }
  }
  try {
    const status: any = await withTimeout(
      client.status(folder, { messages: true, unseen: true, uidNext: true }),
      IMAP_OPERATION_TIMEOUT_MS,
      `Timeout (${IMAP_OPERATION_TIMEOUT_MS}ms) ao verificar status da pasta "${folder}" no IMAP`
    )
    return {
      ok: true,
      messages: status.messages || 0,
      unseen: status.unseen || 0,
      uidNext: status.uidNext || 0
    }
  } catch (err: any) {
    releaseImapClient(account.id || account.email)
    return { ok: false, error: formatImapError(err), messages: 0, unseen: 0, uidNext: 0 }
  }
}

/**
 * Helper to traverse ImapFlow bodyStructure tree and extract attachments metadata.
 */
function extractAttachmentsFromBodyStructure(structure: any): any[] {
  const attachments: any[] = []
  if (!structure) return attachments

  function traverse(node: any) {
    if (!node) return
    if (Array.isArray(node.childNodes) && node.childNodes.length > 0) {
      for (const child of node.childNodes) {
        traverse(child)
      }
      return
    }

    const disposition = (node.disposition || '').toLowerCase()
    const rawFilename =
      node.dispositionParameters?.filename ||
      node.parameters?.name ||
      node.parameters?.filename ||
      ''
    const filename = String(rawFilename || '').trim().replace(/^["']|["']$/g, '')

    const type = (node.type || 'application').toLowerCase()
    const subtype = (node.subtype || 'octet-stream').toLowerCase()
    const mimeType = `${type}/${subtype}`

    const isExplicitAttachment = disposition === 'attachment'
    const hasFileName = filename.length > 0
    const isNotStandardBody = mimeType !== 'text/plain' && mimeType !== 'text/html'

    // Consider as attachment if explicit attachment or has a file name and is not plain body
    if (isExplicitAttachment || (hasFileName && (isNotStandardBody || disposition !== 'inline'))) {
      attachments.push({
        id: node.id || (node.part ? String(node.part) : filename),
        part: node.part ? String(node.part) : undefined,
        filename: filename || `anexo-${node.part || '1'}.${subtype}`,
        contentType: mimeType,
        size: typeof node.size === 'number' ? node.size : 0
      })
    }
  }

  traverse(structure)
  return attachments
}

/** Maps Gmail's category name to the four tabs used by the inbox UI. */
const GMAIL_CATEGORY_TO_UI: Record<string, string> = {
  primary: 'primary',
  personal: 'primary',
  promotions: 'promotions',
  social: 'social',
  updates: 'updates',
  forums: 'updates'
}

function mapGmailCategoryToUi(category: string): string | null {
  return GMAIL_CATEGORY_TO_UI[String(category || '').toLowerCase()] || null
}

/** Gmail categories accepted by the X-GM-RAW `category:` search. */
const GMAIL_SEARCH_CATEGORIES = new Set(['primary', 'promotions', 'social', 'updates', 'forums'])

/**
 * Normalizes a requested category to its Gmail search name. Accepts the
 * server alias `personal` (Gmail's label for Primary) and returns null for
 * unknown values so callers can fall back to normal listing.
 */
function normalizeGmailCategory(value: any): string | null {
  if (value == null) return null
  const normalized = String(value).trim().toLowerCase()
  if (normalized === 'personal') return 'primary'
  return GMAIL_SEARCH_CATEGORIES.has(normalized) ? normalized : null
}

/**
 * Reads the real Gmail category through the X-GM-RAW IMAP extension, so the
 * tabs match what Gmail already decided instead of a local heuristic. Works
 * for any account advertising X-GM-EXT-1 (Gmail and Google Workspace) —
 * no sender/domain list involved. Returns null when unsupported or when the
 * lookup failed; categories are best effort and must never break listing.
 */
async function resolveGmailCategories(client: any, uids: number[]): Promise<Map<number, string> | null> {
  const wanted = Array.from(
    new Set((uids || []).map((uid) => Number(uid)).filter((uid) => Number.isFinite(uid) && uid > 0))
  )
  if (wanted.length === 0) return null
  if (!client?.capabilities || typeof client.capabilities.has !== 'function') return null
  if (!client.capabilities.has('X-GM-EXT-1')) return null

  try {
    const sorted = wanted.slice().sort((a, b) => a - b)
    const uidRange = `${sorted[0]}:${sorted[sorted.length - 1]}`
    const wantedSet = new Set(wanted)
    const resolved = new Map<number, string>()

    // Gmail assigns exactly one category per message; whatever is absent from
    // the non-primary buckets is Primary. Run sequentially to avoid socket
    // collisions on imapflow client, bounded by per-search timeouts/deadline.
    const deadline = Date.now() + CATEGORY_LOOKUP_DEADLINE_MS
    const gmailCategories = ['promotions', 'social', 'updates', 'forums']
    for (const gmailCategory of gmailCategories) {
      if (Date.now() >= deadline) throw new Error('Category lookup deadline exceeded')
      const found = await withTimeout(
        Promise.resolve(client.search({ uid: uidRange, gmraw: `category:${gmailCategory}` }, { uid: true })),
        CATEGORY_SEARCH_TIMEOUT_MS,
        `Timeout ao consultar categoria ${gmailCategory} no Gmail`
      )
      for (const uid of Array.isArray(found) ? found : []) {
        const numeric = Number(uid)
        if (wantedSet.has(numeric) && !resolved.has(numeric)) {
          resolved.set(numeric, mapGmailCategoryToUi(gmailCategory) || 'primary')
        }
      }
    }
    for (const uid of wanted) {
      if (!resolved.has(uid)) resolved.set(uid, 'primary')
    }
    return resolved
  } catch (err: any) {
    logInfo(`Gmail category lookup failed (falling back to local heuristic): ${err?.message || err}`)
    return null
  }
}

/** Applies resolved Gmail categories to a page of messages, when enabled. */
async function applyGmailCategories(client: any, messages: any[], enabled: boolean): Promise<void> {
  if (!enabled || !Array.isArray(messages) || messages.length === 0) return
  const map = await resolveGmailCategories(client, messages.map((message) => Number(message.uid)))
  if (!map) return
  for (const message of messages) {
    const category = map.get(Number(message.uid))
    if (category) message.category = category
  }
}

/**
 * Category enrichment for the background poller: runs only for messages that
 * actually arrived, so X-GM-RAW searches never repeat on idle polls.
 */
async function resolveGmailCategoriesForMessages(account: any, messages: any[]): Promise<void> {
  if (!Array.isArray(messages) || messages.length === 0) return
  try {
    await withMailboxLock(account, 'INBOX', async (client) => {
      await applyGmailCategories(client, messages, true)
    })
  } catch {
    // Best effort: notifications fall back to the local classifier.
  }
}

const MAX_SNIPPET_CHARS = 150

function extractSnippetFromFetchMessage(msg: any, fallbackSubject: string): string {
  try {
    const parts = msg?.bodyParts
    if (parts && typeof parts === 'object') {
      const candidates: Buffer[] = []
      if (typeof parts.values === 'function') {
        for (const value of parts.values()) {
          if (Buffer.isBuffer(value) && value.length > 0) candidates.push(value)
        }
      } else {
        for (const value of Object.values(parts)) {
          if (Buffer.isBuffer(value) && value.length > 0) candidates.push(value as Buffer)
        }
      }
      for (const buf of candidates) {
        const text = buf
          .toString('utf8')
          .replace(/<style[\s\S]*?<\/style>/gi, ' ')
          .replace(/<script[\s\S]*?<\/script>/gi, ' ')
          .replace(/<[^>]*>/g, ' ')
          .replace(/&nbsp;/gi, ' ')
          .replace(/\s+/g, ' ')
          .trim()
        if (text) return text.slice(0, MAX_SNIPPET_CHARS)
      }
    }
  } catch {}
  if (typeof msg?.text === 'string' && msg.text.trim()) {
    return msg.text.replace(/\s+/g, ' ').trim().slice(0, MAX_SNIPPET_CHARS)
  }
  if (typeof msg?.snippet === 'string' && msg.snippet.trim()) {
    return msg.snippet.replace(/\s+/g, ' ').trim().slice(0, MAX_SNIPPET_CHARS)
  }
  return String(fallbackSubject || '').replace(/\s+/g, ' ').trim().slice(0, MAX_SNIPPET_CHARS)
}

/** Maps one imapflow fetch result into the message shape used by the extension. */
function toFetchedMessage(msg: any, account: any, folder: string): any {
  const env = msg.envelope || {}
  const fromAddr = env.from?.[0] || { name: '', address: clientLocaleText('unknownAddress') }
  const toAddrs = (env.to || []).map((t: any) => ({ name: t.name || '', address: t.address || '' }))
  const atts = extractAttachmentsFromBodyStructure(msg.bodyStructure)
  const labels = msg.labels ? Array.from(msg.labels) : []
  const subject = env.subject || clientLocaleText('noSubject')
  let detectedCategory: string | undefined = undefined
  if (labels.length > 0) {
    const lowerLabels = labels.map((l: any) => String(l).toLowerCase())
    if (lowerLabels.some((l) => l.includes('smartlabel_promo') || l.includes('promotions') || l.includes('category-promotions') || l.includes('category_promotions'))) {
      detectedCategory = 'promotions'
    } else if (lowerLabels.some((l) => l.includes('smartlabel_social') || l.includes('category-social') || l.includes('category_social') || l.includes('social'))) {
      detectedCategory = 'social'
    } else if (lowerLabels.some((l) => l.includes('smartlabel_notification') || l.includes('smartlabel_update') || l.includes('category-updates') || l.includes('category_updates') || l.includes('smartlabel_group') || l.includes('category-forums') || l.includes('category_forums') || l.includes('updates'))) {
      detectedCategory = 'updates'
    } else if (lowerLabels.some((l) => l.includes('smartlabel_personal') || l.includes('category-personal') || l.includes('category_personal') || l.includes('personal') || l.includes('primary'))) {
      detectedCategory = 'primary'
    }
  }
  return {
    id: String(msg.uid || msg.seq),
    uid: msg.uid || msg.seq,
    messageId: env.messageId || String(msg.uid || msg.seq),
    inReplyTo: env.inReplyTo || undefined,
    accountId: account.id || account.email,
    folder,
    subject,
    from: { name: fromAddr.name || fromAddr.address, address: fromAddr.address },
    to: toAddrs,
    date: env.date ? new Date(env.date).toISOString() : new Date().toISOString(),
    timestamp: env.date ? new Date(env.date).getTime() : Date.now(),
    read: msg.flags ? msg.flags.has('\\Seen') : false,
    starred: msg.flags ? msg.flags.has('\\Flagged') : false,
    draft: msg.flags ? msg.flags.has('\\Draft') : false,
    labels,
    category: detectedCategory,
    snippet: extractSnippetFromFetchMessage(msg, subject),
    hasAttachments: atts.length > 0,
    attachments: atts
  }
}

/**
 * Lists the newest messages of a single Gmail category (X-GM-RAW
 * `category:<name>`) directly on the server. Gmail already assigns exactly one
 * category per message, so a sparse tab such as Primary can fill a full page
 * without scanning the whole inbox client-side. Returns null when the account
 * is not Gmail or the search failed, so callers fall back to normal listing.
 */
async function listCategoryMessages(
  client: any,
  account: any,
  folder: string,
  gmailCategory: string,
  limit: number,
  offset: number
) {
  if (!client?.capabilities || typeof client.capabilities.has !== 'function') return null
  if (!client.capabilities.has('X-GM-EXT-1')) return null
  try {
    const uids = await withTimeout(
      Promise.resolve(client.search({ gmraw: `category:${gmailCategory}` }, { uid: true })),
      CATEGORY_SEARCH_TIMEOUT_MS,
      `Timeout ao listar categoria ${gmailCategory} no Gmail`
    )
    if (!Array.isArray(uids) || uids.length === 0) return { messages: [], hasMore: false, total: 0 }
    uids.sort((a: number, b: number) => b - a)
    const targetUids = uids.slice(offset, offset + limit)
    const hasMore = (offset + limit) < uids.length
    const messages: any[] = []
    for await (const msg of client.fetch(
      targetUids.join(','),
      {
        uid: true,
        envelope: true,
        flags: true,
        bodyStructure: true,
        size: true,
        labels: true,
        bodyParts: [{ key: '1', start: 0, maxLength: 256 }]
      },
      { uid: true }
    )) {
      const mapped = toFetchedMessage(msg, account, folder)
      mapped.category = mapGmailCategoryToUi(gmailCategory) || 'primary'
      messages.push(mapped)
    }
    messages.sort((a, b) => b.timestamp - a.timestamp)
    return { messages, hasMore, total: uids.length }
  } catch (err: any) {
    logInfo(`Gmail category listing failed (falling back to normal listing): ${err?.message || err}`)
    return null
  }
}

/**
 * Lists messages for standard IMAP accounts (Yahoo, Outlook, custom IMAP)
 * where Gmail X-GM-RAW category search is unavailable. Uses RFC-standard
 * IMAP search criteria (List-Unsubscribe headers, known social sender domains).
 */
async function listGenericCategoryMessages(
  client: any,
  account: any,
  folder: string,
  category: string,
  limit: number,
  offset: number
) {
  try {
    const uiCat = mapGmailCategoryToUi(category) || category
    let uids: number[] = []
    const deadline = Date.now() + CATEGORY_LOOKUP_DEADLINE_MS
    const boundedSearch = async (criteria: any): Promise<any[]> => {
      if (Date.now() >= deadline) return []
      const result = await withTimeout(
        Promise.resolve(client.search(criteria, { uid: true })),
        CATEGORY_SEARCH_TIMEOUT_MS,
        'Timeout em busca de categoria'
      ).catch(() => [])
      return Array.isArray(result) ? result : []
    }

    if (uiCat === 'promotions') {
      // 1. Marketing & newsletter emails always contain the RFC-standard List-Unsubscribe header
      const promoUids = await boundedSearch({ header: ['List-Unsubscribe', ''] })
      if (promoUids.length > 0) {
        uids = promoUids.map(Number)
      }
    } else if (uiCat === 'social') {
      // 2. Search social domains via IMAP (bounded by per-search timeout/deadline)
      const socialDomains = ['linkedin.com', 'facebookmail.com', 'instagram.com', 'twitter.com', 'x.com', 'tiktok.com', 'pinterest.com', 'redditmail.com', 'discord.com']
      const collected = new Set<number>()
      for (const domain of socialDomains) {
        const found = await boundedSearch({ from: domain })
        for (const uid of found) collected.add(Number(uid))
      }
      uids = Array.from(collected)
    }

    if (uids.length > 0) {
      uids.sort((a: number, b: number) => b - a)
      const targetUids = uids.slice(offset, offset + limit)
      const hasMore = (offset + limit) < uids.length
      const messages: any[] = []
      for await (const msg of client.fetch(
        targetUids.join(','),
        {
          uid: true,
          envelope: true,
          flags: true,
          bodyStructure: true,
          size: true,
          labels: true,
          bodyParts: [{ key: '1', start: 0, maxLength: 256 }]
        },
        { uid: true }
      )) {
        const mapped = toFetchedMessage(msg, account, folder)
        mapped.category = uiCat
        messages.push(mapped)
      }
      messages.sort((a, b) => b.timestamp - a.timestamp)
      return { messages, hasMore, total: uids.length }
    }

    if (uiCat === 'promotions' || uiCat === 'social') {
      // When category has zero messages on server, return empty result with hasMore: false
      // so the UI promptly shows the empty state without getting stuck in a loading loop.
      return { messages: [], hasMore: false, total: 0 }
    }

    return null
  } catch (err: any) {
    logInfo(`Generic IMAP category listing failed: ${err?.message || err}`)
    return null
  }
}

/**
 * Fetch messages list from a mailbox using warm connection.
 * Supports offset-based pagination for infinite scroll.
 *
 * The mailbox is opened through `acquireMailboxLock`, which self-heals a stale
 * pooled socket and fails fast on a missing folder. A failed read is always
 * thrown: reporting it as an empty folder would hide real mail and poison the
 * renderer cache with a false "no messages" state.
 */
async function fetchMessages(
  account: any,
  folder = 'INBOX',
  limit = 50,
  unreadOnly = false,
  offset = 0,
  options: { categorize?: boolean; gmailCategory?: string | null; signal?: any } = {}
) {
  const deadline = Date.now() + IMAP_LIST_TIMEOUT_MS
  let lastError: any = null

  for (let attempt = 1; attempt <= FOLDER_READ_MAX_ATTEMPTS; attempt += 1) {
    if (options.signal?.aborted) {
      lastError = createAbortError()
      break
    }
    const remaining = deadline - Date.now()
    if (remaining <= 0) break
    if (attempt > 1 && remaining < FOLDER_READ_MIN_RETRY_BUDGET_MS) break

    let lock: any = null
    const startedAt = Date.now()
    let lockAcquiredAt = 0
    try {
      // One budget covers connecting, opening the mailbox and reading the page,
      // so a stuck lock or a stalled fetch can never outlive the caller's own
      // timeout.
      const result = await withTimeout(
        (async () => {
          throwIfAborted(options.signal)
          const client = await getConnectedImapClient(account)
          // EXAMINE instead of SELECT: listing is read-only, so the folder is
          // not marked as selected for writing and no flags are touched.
          const acquired = await acquireMailboxLock(
            account,
            client,
            folder,
            IMAP_LOCK_TIMEOUT_MS,
            undefined,
            { readOnly: true }
          )
          lock = acquired.lock
          lockAcquiredAt = Date.now()
          throwIfAborted(options.signal)
          return readMailboxPage(account, acquired.client, folder, limit, unreadOnly, offset, options)
        })(),
        remaining,
        `Timeout (${IMAP_LIST_TIMEOUT_MS}ms) ao ler a pasta "${folder}" no IMAP`,
        options.signal
      )
      // Measure the read itself, not the time spent waiting behind another
      // operation on the shared socket: a long queue is not a slow server.
      const readMs = lockAcquiredAt ? Date.now() - lockAcquiredAt : 0
      if (readMs > SLOW_FOLDER_READ_WARN_MS) {
        logInfo(
          `Slow folder read: "${folder}" took ${readMs}ms after waiting ${lockAcquiredAt - startedAt}ms for the connection (limit ${limit}, offset ${offset}, unreadOnly ${unreadOnly})`
        )
      }
      return result
    } catch (err: any) {
      lastError = err
      // A failed or timed-out command leaves the socket in an unknown state:
      // drop the pooled client so the next attempt gets a fresh connection. A
      // missing folder is a valid answer, not a broken connection.
      if (!isMissingMailboxError(err)) {
        releaseImapClient(account.id || account.email)
      }
      const canRetry =
        !isAbortError(err) &&
        attempt < FOLDER_READ_MAX_ATTEMPTS &&
        isRetryableFolderReadError(err) &&
        deadline - Date.now() >= FOLDER_READ_MIN_RETRY_BUDGET_MS
      if (!canRetry) break
      logInfo(
        `Retrying folder read: "${folder}" (attempt ${attempt + 1}/${FOLDER_READ_MAX_ATTEMPTS}) after: ${formatImapError(err)}`
      )
      await delay(FOLDER_READ_RETRY_BACKOFF_MS)
    } finally {
      if (lock && typeof lock.release === 'function') {
        try {
          lock.release()
        } catch {}
      }
    }
  }

  throw markFolderError(
    lastError,
    folder,
    lastError ? formatImapError(lastError) : `Timeout (${IMAP_LIST_TIMEOUT_MS}ms) ao ler a pasta "${folder}" no IMAP`
  )
}

/** Reads one page of a mailbox that is already locked by the caller. */
async function readMailboxPage(
  account: any,
  client: any,
  folder: string,
  limit: number,
  unreadOnly: boolean,
  offset: number,
  options: { categorize?: boolean; gmailCategory?: string | null; signal?: any }
) {
  const messages: any[] = []
  throwIfAborted(options.signal)

  // Sincroniza com o servidor IMAP para garantir que client.mailbox.exists reflita mensagens recém-chegadas
  await client.noop().catch(() => {})
  const mailbox = client.mailbox
  const count = mailbox?.exists || 0
  if (count === 0) return { messages: [], hasMore: false, total: 0 }

  // Gmail category listing goes straight to the server: one X-GM-RAW search
  // plus one small fetch, instead of scanning the inbox window by window.
  if (options.gmailCategory) {
    const normalized = normalizeGmailCategory(options.gmailCategory)
    if (normalized) {
      const listed = await listCategoryMessages(client, account, folder, normalized, limit, offset)
      if (listed) return listed
      // Standard IMAP fallback (Yahoo, Outlook, custom IMAP)
      const genericListed = await listGenericCategoryMessages(client, account, folder, normalized, limit, offset)
      if (genericListed) return genericListed
    }
  }

  if (unreadOnly) {
    const uids = await client.search({ seen: false }, { uid: true })
    if (!uids || uids.length === 0) return { messages: [], hasMore: false, total: 0 }
    uids.sort((a: number, b: number) => b - a)
    const targetUids = uids.slice(offset, offset + limit)
    const hasMore = (offset + limit) < uids.length
    for await (const msg of client.fetch(
      targetUids.join(','),
      {
        uid: true,
        envelope: true,
        flags: true,
        bodyStructure: true,
        size: true,
        labels: true,
        bodyParts: [{ key: '1', start: 0, maxLength: 256 }]
      },
      { uid: true }
    )) {
      throwIfAborted(options.signal)
      messages.push(toFetchedMessage(msg, account, folder))
    }
    await applyGmailCategories(client, messages, Boolean(options.categorize))
    messages.sort((a, b) => b.timestamp - a.timestamp)
    return { messages, hasMore, total: uids.length }
  }

  // Calculate range accounting for offset (newest messages first)
  const endSeq = count - offset
  const startSeq = Math.max(1, endSeq - limit + 1)
  if (endSeq < 1) return { messages: [], hasMore: false, total: count }

  const range = `${startSeq}:${endSeq}`
  for await (const msg of client.fetch(
    range,
    {
      uid: true,
      envelope: true,
      flags: true,
      bodyStructure: true,
      size: true,
      labels: true,
      bodyParts: [{ key: '1', start: 0, maxLength: 256 }]
    },
    { uid: false }
  )) {
    throwIfAborted(options.signal)
    messages.push(toFetchedMessage(msg, account, folder))
  }
  await applyGmailCategories(client, messages, Boolean(options.categorize))
  if (options.categorize && (!client.capabilities || !client.capabilities.has('X-GM-EXT-1'))) {
    for (const message of messages) {
      if (!message.category) {
        message.category = classifyEmailCategory(message)
      }
    }
  }
  const hasMore = startSeq > 1
  messages.sort((a, b) => b.timestamp - a.timestamp)
  return { messages, hasMore, total: count }
}

const THUMBNAIL_TIMEOUT_MS = 25000
const SAVE_DIALOG_TIMEOUT_MS = 10 * 60 * 1000
const OPEN_FILE_TIMEOUT_MS = 15000
const MAX_CONCURRENT_THUMBNAIL_RENDERS = 2
const MAX_WARM_THUMBNAIL_JOBS = 20

function killProcessTree(child: any): void {
  if (!child) return
  const pid = child.pid
  try {
    if (process.platform === 'win32' && pid) {
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore'
      })
      killer.on('error', () => {
        try { child.kill('SIGKILL') } catch {}
      })
      return
    }
    try { child.kill('SIGKILL') } catch {}
  } catch {
    try { child.kill('SIGKILL') } catch {}
  }
}

/**
 * Runs a child process with a hard timeout and best-effort process-tree kill
 * (taskkill /T on Windows). Resolves with captured stdio and error details.
 */
function runProcessWithTimeout(
  command: string,
  args: string[],
  options: { timeoutMs: number; windowsHide?: boolean } = { timeoutMs: 15000 }
): Promise<{ ok: boolean; stdout: string; stderr: string; timedOut: boolean; error?: Error }> {
  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let settled = false
    let timedOut = false
    let child: any
    const finish = (error?: Error, code?: number | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      const ok = !error && !timedOut && code === 0
      resolve({
        ok,
        stdout,
        stderr,
        timedOut,
        error: error || (ok ? undefined : new Error(stderr.trim() || `Processo encerrado com código ${code}`))
      })
    }
    const timer = setTimeout(() => {
      if (settled) return
      timedOut = true
      killProcessTree(child)
      finish(new Error(`Timeout após ${options.timeoutMs}ms ao executar ${command}`))
    }, options.timeoutMs)
    try {
      child = spawn(command, args, {
        windowsHide: options.windowsHide !== false,
        stdio: ['ignore', 'pipe', 'pipe']
      })
    } catch (err: any) {
      finish(err instanceof Error ? err : new Error(String(err)))
      return
    }
    child.stdout?.on('data', (chunk: any) => {
      stdout += chunk.toString()
    })
    child.stderr?.on('data', (chunk: any) => {
      stderr += chunk.toString()
    })
    child.on('error', (err: any) => finish(err instanceof Error ? err : new Error(String(err))))
    child.on('close', (code: number | null) => finish(undefined, code))
  })
}

/**
 * Resolves a bundled PowerShell helper shipped with the extension.
 *
 * The packaged layout differs from the dev checkout: the canonical packager
 * excludes the root `scripts/` folder and ships the `.ps1` files under
 * `dist/scripts/` (copied by build.mjs), while in dev the worker runs from
 * the source tree where `scripts/` sits at the root. Try, for each base
 * directory, both layouts. Candidates are restricted to the extension's own
 * directory tree (never the arbitrary process CWD). `baseDirs` is injectable
 * for tests.
 */
function findRuntimeScript(
  scriptName: string,
  baseDirs: string[] = [__dirname, path.join(__dirname, '..')]
): string | null {
  const name = String(scriptName || '')
  // Helper names are internal constants; accept a single file name only.
  if (!name || name !== path.basename(name) || name === '.' || name === '..') return null
  for (const base of baseDirs) {
    if (!base) continue
    const candidates = [path.join(base, 'scripts', name), path.join(base, 'dist', 'scripts', name)]
    const found = candidates.find((p) => fs.existsSync(p))
    if (found) return found
  }
  return null
}

/**
 * Generates a real PNG thumbnail of the first page/sheet of a document (PDF, DOCX, XLSX, etc.)
 * using native Windows WinRT and Office headless automation. Requires Windows:
 * PDFs render through the WinRT PDF API and Office files through Word/Excel
 * COM automation (see scripts/render-*.ps1); on other platforms there is no
 * renderer, so this fails soft with `null` instead of spawning powershell.exe.
 * Concurrent requests for the same file share one render (single-flight), and
 * a semaphore bounds how many PowerShell/Office processes run at once.
 */
const documentThumbnailJobs = new Map<string, Promise<string | null>>()
let activeThumbnailRenders = 0
const thumbnailRenderWaiters: Array<() => void> = []

async function acquireThumbnailSlot(): Promise<void> {
  if (activeThumbnailRenders < MAX_CONCURRENT_THUMBNAIL_RENDERS) {
    activeThumbnailRenders += 1
    return
  }
  await new Promise<void>((resolve) => {
    thumbnailRenderWaiters.push(() => {
      activeThumbnailRenders += 1
      resolve()
    })
  })
}

function releaseThumbnailSlot(): void {
  activeThumbnailRenders = Math.max(0, activeThumbnailRenders - 1)
  const next = thumbnailRenderWaiters.shift()
  if (next) next()
}

async function generateDocumentThumbnail(docPath: string, width = DOCUMENT_THUMBNAIL_WIDTH): Promise<string | null> {
  if (process.platform !== 'win32') return null
  const jobKey = `${docPath}:${width}`
  const inflight = documentThumbnailJobs.get(jobKey)
  if (inflight) return inflight

  const job = renderDocumentThumbnail(docPath, width)
  documentThumbnailJobs.set(jobKey, job)
  try {
    return await job
  } finally {
    documentThumbnailJobs.delete(jobKey)
  }
}

async function renderDocumentThumbnail(docPath: string, width: number): Promise<string | null> {
  if (process.platform !== 'win32') return null
  if (!docPath || !fs.existsSync(docPath)) return null

  const thumbPath = `${docPath}.thumb.png`
  const failMarkerPath = `${docPath}.thumb.failed`
  if (fs.existsSync(thumbPath)) {
    try {
      const st = fs.statSync(thumbPath)
      if (st.size > 0) {
        const buf = fs.readFileSync(thumbPath)
        return `data:image/png;base64,${buf.toString('base64')}`
      }
    } catch {}
  }

  // A previous render failed for this exact file (password-protected or
  // corrupt PDF, unsupported format...). Do not spawn PowerShell again until
  // the document itself changes: repeated 4s+ attempts only spammed the log.
  if (fs.existsSync(failMarkerPath)) {
    try {
      if (fs.statSync(failMarkerPath).mtimeMs >= fs.statSync(docPath).mtimeMs) return null
    } catch {
      return null
    }
  }

  const ext = path.extname(docPath).toLowerCase()
  const isPdf = ext === '.pdf'
  const isOffice = ['.docx', '.doc', '.rtf', '.odt', '.xlsx', '.xls', '.csv'].includes(ext)

  if (!isPdf && !isOffice) return null

  const scriptName = isPdf ? 'render-pdf-thumb.ps1' : 'render-office-thumb.ps1'
  const scriptPath = findRuntimeScript(scriptName)
  if (!scriptPath) {
    console.warn(`[momai-emails] ${scriptName} não encontrado`)
    return null
  }

  const args = isPdf
    ? [
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        scriptPath,
        '-PdfPath',
        docPath,
        '-PngPath',
        thumbPath,
        '-Width',
        String(width)
      ]
    : [
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        scriptPath,
        '-DocPath',
        docPath,
        '-OutPngPath',
        thumbPath
      ]

  await acquireThumbnailSlot()
  try {
    const res = await runProcessWithTimeout('powershell.exe', args, {
      timeoutMs: THUMBNAIL_TIMEOUT_MS,
      windowsHide: true
    })
    if (!res.ok) {
      markThumbnailFailure(docPath, failMarkerPath, {
        stderr: res.stderr,
        message: res.error?.message
      })
      return null
    }
    try {
      if (fs.existsSync(thumbPath)) {
        const buf = fs.readFileSync(thumbPath)
        if (buf.length > 0) {
          try {
            fs.unlinkSync(failMarkerPath)
          } catch {}
          return `data:image/png;base64,${buf.toString('base64')}`
        }
      }
    } catch {}
    markThumbnailFailure(docPath, failMarkerPath, null)
    return null
  } finally {
    releaseThumbnailSlot()
  }
}

/**
 * Marks a document whose thumbnail cannot be generated, logging the real
 * reason once instead of retrying (and logging) on every message open.
 */
function markThumbnailFailure(docPath: string, markerPath: string, err: any): void {
  const raw = String(err?.stderr || err?.message || 'motivo desconhecido')
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  const detail = lines.length > 0 ? lines[lines.length - 1] : 'motivo desconhecido'
  console.warn(
    `[momai-emails] Miniatura indisponível para ${path.basename(docPath)}: ${detail} (não será tentada de novo até o arquivo mudar)`
  )
  try {
    fs.writeFileSync(markerPath, `${Date.now()}\n${detail}\n`, 'utf8')
  } catch {}
}

/**
 * Renders a document thumbnail in the background. Generation spawns the PDF
 * renderer or Office through PowerShell, so it must never block returning the
 * message body; the attachment card requests the preview on demand and reuses
 * the <file>.thumb.png left behind by this warm-up.
 */
function warmDocumentThumbnail(filePath: string): void {
  if (process.platform !== 'win32') return
  if (documentThumbnailJobs.size >= MAX_WARM_THUMBNAIL_JOBS) return
  generateDocumentThumbnail(filePath, DOCUMENT_THUMBNAIL_WIDTH).catch(() => {})
}

/**
 * Fetch full message details including parsed body (HTML/Text) and attachments.
 */
function sanitizeCachedMessage(cached: any): any {
  if (cached && typeof cached === 'object' && typeof cached.html === 'string') {
    cached.html = sanitizeEmailHtmlForStorage(cached.html) || undefined
  }
  return cached
}

function readValidatedCachedMessage(
  cacheBaseDir: string,
  account: any,
  folder: string,
  uid: string | number
): any | null {
  try {
    const metaFile = path.join(cacheBaseDir, 'message_parsed.json')
    if (!fs.existsSync(metaFile)) return null
    const cachedJson = JSON.parse(fs.readFileSync(metaFile, 'utf8'))
    return isCachedMessageFor(cachedJson, account, folder, uid) ? cachedJson : null
  } catch {
    return null
  }
}

/**
 * Rebuilds the transient inline attachment payloads that are intentionally not
 * persisted in message_parsed.json, honoring the same size caps as fresh reads.
 */
function hydrateCachedMessage(cached: any, cacheBaseDir: string): any {
  const result = { ...cached }
  if (Array.isArray(cached.attachments)) {
    result.attachments = cached.attachments.map((att: any) => {
      const next = { ...att }
      let localPath = typeof att?.localPath === 'string' ? att.localPath : ''
      // After a legacy directory migration the stored absolute localPath may
      // still point at the old location; re-anchor to the same basename inside
      // the validated cache directory.
      if (localPath && !isPathInsideDirectory(localPath, cacheBaseDir)) {
        const reanchored = path.join(cacheBaseDir, path.basename(localPath))
        if (isPathInsideDirectory(reanchored, cacheBaseDir)) localPath = reanchored
      } else if (localPath && !fs.existsSync(localPath)) {
        const reanchored = path.join(cacheBaseDir, path.basename(localPath))
        if (isPathInsideDirectory(reanchored, cacheBaseDir) && fs.existsSync(reanchored)) localPath = reanchored
      }
      if (localPath && isPathInsideDirectory(localPath, cacheBaseDir)) {
        try {
          const st = fs.statSync(localPath)
          if (st.isFile()) {
            next.localPath = localPath
            const mime = String(next.contentType || '').toLowerCase()
            const ext = path.extname(localPath).toLowerCase()
            if (mime.startsWith('image/') && st.size > 0 && st.size <= MAX_INLINE_IMAGE_BYTES) {
              const buf = fs.readFileSync(localPath)
              next.previewDataUrl = `data:${next.contentType || 'image/png'};base64,${buf.toString('base64')}`
            } else if ((ext === '.pdf' || mime.includes('pdf')) && st.size > 0 && st.size <= MAX_INLINE_PDF_BYTES) {
              const buf = fs.readFileSync(localPath)
              next.base64Data = buf.toString('base64')
            }
          }
        } catch {}
      }
      return next
    })
  }
  return sanitizeCachedMessage(result)
}

async function fetchMessageFlags(client: any, uid: number): Promise<{ read: boolean; starred: boolean }> {
  let read = false
  let starred = false
  try {
    const fetchFlagsPromise = (async () => {
      for await (const msg of client.fetch(String(uid), { flags: true }, { uid: true })) {
        if (msg.flags) {
          read = msg.flags.has('\\Seen')
          starred = msg.flags.has('\\Flagged')
        }
      }
    })()
    await withTimeout(fetchFlagsPromise, 10000, 'Timeout ao verificar flags da mensagem')
  } catch {
    // Best effort: keep the cached flags if the follow-up fetch fails.
  }
  return { read, starred }
}

async function fetchFullMessage(
  account: any,
  uidOrMessageId: string | number,
  folder = 'INBOX',
  options: { signal?: any } = {}
) {
  const signal = options?.signal
  throwIfAborted(signal)
  let client: any
  try {
    client = await getConnectedImapClient(account)
  } catch (err: any) {
    releaseImapClient(account.id || account.email)
    throw new Error(formatImapError(err))
  }
  let lock: any = null
  try {
    const acquired = await acquireMailboxLock(account, client, folder)
    client = acquired.client
    lock = acquired.lock
  } catch {
    return null
  }
  try {
    throwIfAborted(signal)
    const resolvedUid = await resolveUidInMailbox(client, uidOrMessageId, 'mensagem')
    if (resolvedUid === null) return null

    const uidValidity = getClientUidValidity(client)
    const cacheBaseDir = getMessageCacheDir(account, folder, resolvedUid, uidValidity)
    migrateLegacyMessageCache(account, folder, resolvedUid, cacheBaseDir)
    const cachedJson = readValidatedCachedMessage(cacheBaseDir, account, folder, resolvedUid)
    if (cachedJson) {
      // Flags are stored in the message metadata, so always refresh them from
      // the locked mailbox before returning a cached body.
      const flags = await fetchMessageFlags(client, resolvedUid)
      cachedJson.read = flags.read
      cachedJson.starred = flags.starred
      return hydrateCachedMessage(cachedJson, cacheBaseDir)
    }

    throwIfAborted(signal)
    const download: any = await withTimeout<any>(
      client.download(resolvedUid, undefined, { uid: true }),
      IMAP_OPERATION_TIMEOUT_MS,
      `Timeout ao baixar mensagem UID ${resolvedUid} do servidor IMAP`,
      signal
    )
    if (!download || !download.content) return null

    throwIfAborted(signal)
    const parsed: any = await withTimeout<any>(
      simpleParser(download.content),
      IMAP_OPERATION_TIMEOUT_MS,
      `Timeout ao processar conteúdo da mensagem UID ${resolvedUid}`,
      signal
    )
    const fromAddr = parsed.from?.value?.[0] || { name: '', address: clientLocaleText('unknownSender') }
    const toAddrs = (parsed.to?.value || []).map((t: any) => ({ name: t.name || '', address: t.address || '' }))
    const ccAddrs = (parsed.cc?.value || []).map((c: any) => ({ name: c.name || '', address: c.address || '' }))
    const bccAddrs = (parsed.bcc?.value || []).map((b: any) => ({ name: b.name || '', address: b.address || '' }))

    const flags = await fetchMessageFlags(client, resolvedUid)
    const isRead = flags.read
    const isStarred = flags.starred

    try {
      if (!fs.existsSync(cacheBaseDir)) fs.mkdirSync(cacheBaseDir, { recursive: true })
    } catch {}

    const usedAttachmentNames = new Set<string>(['message_parsed.json'])
    const attachments: any[] = []
    for (const att of (parsed.attachments || [])) {
      const filename = att.filename || 'anexo'
      const safeName = allocateAttachmentFileName(filename, usedAttachmentNames)
      let localPath: string | undefined
      let previewDataUrl: string | undefined
      let base64Data: string | undefined

      const filePath = path.join(cacheBaseDir, safeName)

      if (att.content && Buffer.isBuffer(att.content)) {
        try {
          fs.writeFileSync(filePath, att.content)
          localPath = filePath
        } catch {}

        const mime = (att.contentType || '').toLowerCase()
        const ext = path.extname(filename).toLowerCase()

        if (mime.startsWith('image/') && att.content.length <= MAX_INLINE_IMAGE_BYTES) {
          previewDataUrl = `data:${att.contentType};base64,${att.content.toString('base64')}`
        } else if (
          ext === '.pdf' ||
          mime.includes('pdf') ||
          ['.docx', '.doc', '.rtf', '.odt', '.xlsx', '.xls', '.csv'].includes(ext) ||
          mime.includes('word') ||
          mime.includes('spreadsheet') ||
          mime.includes('excel')
        ) {
          if (att.content.length <= MAX_INLINE_PDF_BYTES && (ext === '.pdf' || mime.includes('pdf'))) {
            base64Data = att.content.toString('base64')
          }
          if (localPath) {
            warmDocumentThumbnail(localPath)
          }
        }
      } else if (fs.existsSync(filePath)) {
        localPath = filePath
        warmDocumentThumbnail(filePath)
      }

      attachments.push({
        id: att.cid || filename,
        filename,
        contentType: att.contentType || 'application/octet-stream',
        size: att.size || (att.content ? att.content.length : 0),
        contentId: att.cid,
        localPath,
        previewDataUrl,
        base64Data
      })
    }

    const rawHtml = parsed.html || (parsed.textAsHtml ? parsed.textAsHtml : undefined)
    const safeHtml = rawHtml ? sanitizeEmailHtmlForStorage(rawHtml) : undefined
    const resultEmail = {
      id: String(resolvedUid),
      uid: resolvedUid,
      messageId: parsed.messageId || String(resolvedUid),
      accountId: account.id || account.email,
      folder,
      subject: parsed.subject || clientLocaleText('noSubject'),
      from: { name: fromAddr.name || fromAddr.address, address: fromAddr.address },
      to: toAddrs,
      cc: ccAddrs,
      bcc: bccAddrs,
      date: parsed.date ? parsed.date.toISOString() : new Date().toISOString(),
      timestamp: parsed.date ? parsed.date.getTime() : Date.now(),
      read: isRead,
      starred: isStarred,
      snippet: (parsed.text || '').slice(0, 150).replace(/\s+/g, ' ').trim(),
      text: parsed.text || '',
      html: safeHtml || undefined,
      hasAttachments: attachments.length > 0,
      attachments
    }

    try {
      // Heavy attachment payloads stay in memory for the current open only.
      // The disk copy keeps metadata + localPath, so previews are regenerated
      // on demand instead of duplicating megabytes inside JSON.
      const cacheSafe = {
        ...resultEmail,
        attachments: attachments.map(({ base64Data, previewDataUrl, ...rest }: any) => rest)
      }
      fs.writeFileSync(path.join(cacheBaseDir, 'message_parsed.json'), JSON.stringify(cacheSafe), 'utf8')
    } catch {}

    return resultEmail
  } catch (err: any) {
    releaseImapClient(account.id || account.email)
    if (isAbortError(err)) throw createAbortError(err.message)
    throw new Error(formatImapError(err))
  } finally {
    if (lock && typeof lock.release === 'function') {
      try { lock.release() } catch {}
    }
  }
}

/**
 * Search emails by query on the IMAP server (server-side, searches ALL messages).
 */
async function searchMessages(
  account: any,
  query: string,
  folder = 'INBOX',
  limit = 200,
  options: { categorize?: boolean; signal?: any } = {}
) {
  throwIfAborted(options.signal)
  let client: any
  try {
    client = await getConnectedImapClient(account)
  } catch (err: any) {
    releaseImapClient(account.id || account.email)
    throw new Error(formatImapError(err))
  }
  const messages: any[] = []
  // Real number of matches on the server, independent of the page returned.
  let totalMatches = 0
  let lock: any = null
  try {
    const acquired = await acquireMailboxLock(account, client, folder, IMAP_LOCK_TIMEOUT_MS, undefined, {
      readOnly: true
    })
    client = acquired.client
    lock = acquired.lock
  } catch (err: any) {
    // A search inside a folder that cannot be opened must be reported as a
    // failure, never as "no results".
    throw markFolderError(err, folder, formatImapError(err))
  }
  try {
    const result = await withTimeout(
      (async () => {
        throwIfAborted(options.signal)
        const q = query.trim()
        const searchCriteria: any = {
          or: [{ subject: q }, { from: q }, { to: q }, { body: q }]
        }
        const uids = await withTimeout(
          Promise.resolve(client.search(searchCriteria, { uid: true })),
          IMAP_OPERATION_TIMEOUT_MS,
          `Timeout ao buscar na pasta "${folder}"`,
          options.signal
        )
        if (!uids || uids.length === 0) return { messages: [], total: 0 }
        totalMatches = uids.length

        uids.sort((a: number, b: number) => b - a)
        const targetUids = uids.slice(0, limit)

        for await (const msg of client.fetch(
          targetUids.join(','),
          {
            uid: true,
            envelope: true,
            flags: true,
            bodyStructure: true,
            labels: true,
            bodyParts: [{ key: '1', start: 0, maxLength: 256 }]
          },
          { uid: true }
        )) {
          throwIfAborted(options.signal)
          const env = msg.envelope || {}
          const fromAddr = env.from?.[0] || { name: '', address: '' }
          const toAddrs = (env.to || []).map((t: any) => ({ name: t.name || '', address: t.address || '' }))
          const atts = extractAttachmentsFromBodyStructure(msg.bodyStructure)
          const labels = msg.labels ? Array.from(msg.labels) : []
          const subject = env.subject || clientLocaleText('noSubject')
          messages.push({
            id: String(msg.uid),
            uid: msg.uid,
            messageId: env.messageId || String(msg.uid),
            accountId: account.id || account.email,
            folder,
            subject,
            from: { name: fromAddr.name || fromAddr.address, address: fromAddr.address },
            to: toAddrs,
            date: env.date ? new Date(env.date).toISOString() : new Date().toISOString(),
            timestamp: env.date ? new Date(env.date).getTime() : Date.now(),
            read: msg.flags ? msg.flags.has('\\Seen') : false,
            starred: msg.flags ? msg.flags.has('\\Flagged') : false,
            draft: msg.flags ? msg.flags.has('\\Draft') : false,
            labels,
            snippet: extractSnippetFromFetchMessage(msg, subject),
            hasAttachments: atts.length > 0,
            attachments: atts
          })
        }

        // Categories are resolved against the mailbox that is still locked:
        // releasing first would let another request select a different folder.
        await applyGmailCategories(client, messages, Boolean(options.categorize))
        messages.sort((a, b) => b.timestamp - a.timestamp)
        return { messages, total: totalMatches }
      })(),
      IMAP_LIST_TIMEOUT_MS,
      `Timeout (${IMAP_LIST_TIMEOUT_MS}ms) ao buscar na pasta "${folder}" no IMAP`,
      options.signal
    )
    return result
  } catch (err: any) {
    releaseImapClient(account.id || account.email)
    if (isAbortError(err)) throw createAbortError(err.message)
    throw new Error(formatImapError(err))
  } finally {
    if (lock && typeof lock.release === 'function') {
      try {
        lock.release()
      } catch {}
    }
  }
}

/**
 * Send an email via SMTP.
 */
async function sendEmail(account: any, payload: any, options: { signal?: any } = {}) {
  const preparedAttachments = prepareOutgoingAttachments(payload?.attachments)
  if (!preparedAttachments.ok) {
    return { ok: false, error: preparedAttachments.error }
  }
  const signal = options?.signal
  if (signal?.aborted) {
    return { ok: false, error: 'Operação cancelada.', errorCode: 'operation_aborted' }
  }
  const transporter = createSmtpTransporter(account)
  let sendStarted = false
  try {
    const fromAddress = account.name ? `"${account.name}" <${account.email}>` : account.email
    const mailOptions: any = {
      from: fromAddress,
      to: payload.to,
      subject: payload.subject,
      cc: payload.cc || undefined,
      bcc: payload.bcc || undefined
    }

    if (payload.isHtml) {
      mailOptions.html = payload.body
      mailOptions.text = payload.body.replace(/<[^>]*>?/gm, '')
    } else {
      mailOptions.text = payload.body
    }

    if (payload.inReplyTo) {
      mailOptions.inReplyTo = payload.inReplyTo
      mailOptions.references = payload.references || payload.inReplyTo
    }

    if (preparedAttachments.items && preparedAttachments.items.length > 0) {
      mailOptions.attachments = preparedAttachments.items
    }

    throwIfAborted(signal)
    sendStarted = true
    const info = await withTimeout(
      Promise.resolve(transporter.sendMail(mailOptions)),
      SMTP_SEND_TIMEOUT_MS,
      `Timeout ao enviar e-mail após ${SMTP_SEND_TIMEOUT_MS}ms`,
      signal
    )
    return { ok: true, messageId: info.messageId }
  } catch (err: any) {
    // Closing the transporter aborts the socket best-effort; the server may
    // still have accepted the message, so expired side effects are reported
    // as an unknown outcome instead of a false failure.
    try { transporter.close?.() } catch {}
    const aborted = isAbortError(err)
    const timedOut = err?.code === 'ETIMEDOUT' || /timeout/i.test(String(err?.message || ''))
    return {
      ok: false,
      error: err?.message || String(err),
      ...(aborted ? { errorCode: 'operation_aborted' } : {}),
      ...(sendStarted && (aborted || timedOut) ? { outcome: 'unknown' } : {})
    }
  }
}

function hasSaveDraftContent(payload: any): boolean {
  if ((payload?.to || '').trim()) return true
  if ((payload?.cc || '').trim()) return true
  if ((payload?.bcc || '').trim()) return true
  if ((payload?.subject || '').trim()) return true
  if (Array.isArray(payload?.attachments) && payload.attachments.length > 0) return true
  const body = String(payload?.body || '')
  const text = body
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return text.length > 0
}

const DRAFTS_FOLDER_NAMES = new Set([
  'drafts', 'draft', 'rascunhos', 'rascunho', 'borradores', 'brouillons', 'bozze', 'entwürfe', 'entwurfe'
])
const TRASH_FOLDER_NAMES = new Set([
  'trash', 'lixeira', 'papelera', 'corbeille', 'cestino', 'bin', 'deleted items',
  'itens excluídos', 'itens excluidos', 'elementos eliminados', 'éléments supprimés',
  'gelöschte elemente', 'posta eliminata', 'papelera de reciclaje', 'deleted messages'
])

function foldFolderName(value: unknown): string {
  return String(value || '').trim().toLowerCase()
}

function getFolderLeafNames(item: any): string[] {
  const names: string[] = []
  const pathLeaf = String(item?.path || '').split(/[\\/]/).pop() || ''
  const name = String(item?.name || '')
  if (pathLeaf) names.push(foldFolderName(pathLeaf))
  if (name) names.push(foldFolderName(name))
  return names
}

function folderMatchesExactNames(item: any, names: Set<string>): boolean {
  return getFolderLeafNames(item).some((entry) => names.has(entry))
}

function hasFolderInList(list: any, folderPath: string): boolean {
  if (!Array.isArray(list)) return false
  const wanted = String(folderPath || '')
  return list.some((m: any) => m && String(m.path || '') === wanted)
}

/**
 * Pure lookup: finds the drafts folder path inside an already-known folder
 * list (server LIST or cached folders) without any network roundtrip.
 * Role/specialUse win; the name fallback is exact per leaf, never substring.
 */
function findDraftsFolderInList(list: any): string | null {
  if (!Array.isArray(list)) return null
  const found = list.find((m: any) => {
    if (!m) return false
    if (foldFolderName(m.role) === 'drafts') return true
    if (foldFolderName(m.specialUse) === '\\drafts') return true
    return folderMatchesExactNames(m, DRAFTS_FOLDER_NAMES)
  })
  return found?.path || null
}

/**
 * Finds the Trash folder by \Trash special-use first, then role, then exact
 * localized names. Substring heuristics (e.g. a custom "Trash Archive" folder)
 * must never redirect deleted mail to an unintended destination.
 */
function findTrashFolderInList(list: any): any | null {
  if (!Array.isArray(list)) return null
  const bySpecialUse = list.find((m: any) => m && foldFolderName(m.specialUse) === '\\trash')
  if (bySpecialUse) return bySpecialUse
  const byRole = list.find((m: any) => m && foldFolderName(m.role) === 'trash')
  if (byRole) return byRole
  const byName = list.find((m: any) => m && folderMatchesExactNames(m, TRASH_FOLDER_NAMES))
  return byName || null
}

// Drafts folder path per account: resolving it requires a full folder scan,
// so the result is cached and warm scans reuse the in-memory folder cache.
const draftsFolderCache = new Map<string, { path: string; timestamp: number }>()
const DRAFTS_FOLDER_CACHE_TTL_MS = 5 * 60 * 1000

function getDraftsFolderCacheKey(account: any): string {
  return String(account?.id || account?.email || 'default')
}

async function resolveDraftsFolder(
  account: any,
  hint?: string
): Promise<{ path: string; knownExists: boolean; explicitHint: boolean }> {
  const trimmedHint = hint && String(hint).trim() ? String(hint).trim() : ''
  if (trimmedHint) {
    // Verify an explicit hint against known folders when possible instead of
    // blindly trusting/creating it.
    const cacheKey = getDraftsFolderCacheKey(account)
    const cached = draftsFolderCache.get(cacheKey)
    if (cached && cached.path === trimmedHint && Date.now() - cached.timestamp < DRAFTS_FOLDER_CACHE_TTL_MS) {
      return { path: trimmedHint, knownExists: true, explicitHint: true }
    }
    try {
      const prefix = `${account.id || account.email}:`
      for (const [key, entry] of Array.from(mailboxesCache.entries())) {
        if (!key.startsWith(prefix)) continue
        if (Date.now() - entry.timestamp >= MAILBOXES_CACHE_TTL_MS) continue
        if (hasFolderInList(entry.folders, trimmedHint)) {
          draftsFolderCache.set(cacheKey, { path: trimmedHint, timestamp: Date.now() })
          return { path: trimmedHint, knownExists: true, explicitHint: true }
        }
      }
    } catch {}
    try {
      const folders = await listMailboxes(account)
      if (hasFolderInList(folders, trimmedHint)) {
        draftsFolderCache.set(cacheKey, { path: trimmedHint, timestamp: Date.now() })
        return { path: trimmedHint, knownExists: true, explicitHint: true }
      }
    } catch {}
    try {
      const client = await getConnectedImapClient(account)
      const list = await withTimeout(
        Promise.resolve(client.list()),
        IMAP_OPERATION_TIMEOUT_MS,
        'Timeout ao validar pasta de rascunhos'
      )
      if (hasFolderInList(list, trimmedHint)) {
        draftsFolderCache.set(cacheKey, { path: trimmedHint, timestamp: Date.now() })
        return { path: trimmedHint, knownExists: true, explicitHint: true }
      }
    } catch {}
    return { path: trimmedHint, knownExists: false, explicitHint: true }
  }
  const cacheKey = getDraftsFolderCacheKey(account)
  const cached = draftsFolderCache.get(cacheKey)
  if (cached && Date.now() - cached.timestamp < DRAFTS_FOLDER_CACHE_TTL_MS) {
    return { path: cached.path, knownExists: true, explicitHint: false }
  }
  try {
    const prefix = `${account.id || account.email}:`
    for (const [key, entry] of Array.from(mailboxesCache.entries())) {
      if (!key.startsWith(prefix)) continue
      if (Date.now() - entry.timestamp >= MAILBOXES_CACHE_TTL_MS) continue
      const found = findDraftsFolderInList(entry.folders)
      if (found) {
        draftsFolderCache.set(cacheKey, { path: found, timestamp: Date.now() })
        return { path: found, knownExists: true, explicitHint: false }
      }
    }
  } catch {}
  try {
    const folders = await listMailboxes(account)
    const found = findDraftsFolderInList(folders)
    if (found) {
      draftsFolderCache.set(cacheKey, { path: found, timestamp: Date.now() })
      return { path: found, knownExists: true, explicitHint: false }
    }
  } catch {}
  try {
    const client = await getConnectedImapClient(account)
    const list = await withTimeout(
      Promise.resolve(client.list()),
      IMAP_OPERATION_TIMEOUT_MS,
      'Timeout ao resolver pasta de rascunhos'
    )
    const found = findDraftsFolderInList(list)
    if (found) {
      draftsFolderCache.set(cacheKey, { path: found, timestamp: Date.now() })
      return { path: found, knownExists: true, explicitHint: false }
    }
  } catch {}
  return { path: 'Drafts', knownExists: false, explicitHint: false }
}

/**
 * Save a composer draft into the IMAP Drafts folder via APPEND with \Draft flag.
 * When replaceUid + replaceFolder are provided, the previous draft is removed
 * after a successful append so reopening never duplicates drafts.
 */
async function saveDraft(account: any, payload: any, options: { signal?: any } = {}) {
  const signal = options?.signal
  if (!hasSaveDraftContent(payload)) {
    return { ok: false, error: 'Empty draft' }
  }
  const preparedAttachments = prepareOutgoingAttachments(payload?.attachments)
  if (!preparedAttachments.ok) {
    return { ok: false, error: preparedAttachments.error }
  }
  if (signal?.aborted) {
    return { ok: false, error: 'Operação cancelada.', errorCode: 'operation_aborted' }
  }
  let appendStarted = false
  try {
    const resolved = await resolveDraftsFolder(account, payload?.draftFolder)
    const draftsFolder = resolved.path
    if (!resolved.knownExists) {
      // Standard fallback "Drafts" or an explicitly requested draftFolder are
      // the only cases allowed to create a folder.
      if (!resolved.explicitHint && draftsFolder !== 'Drafts') {
        return { ok: false, error: `Pasta de rascunhos "${draftsFolder}" não encontrada.` }
      }
      await ensureMailboxExists(account, draftsFolder)
    }
    const fromAddress = account.name ? `"${account.name}" <${account.email}>` : account.email
    const draftTransporter = nodemailer.createTransport({
      streamTransport: true,
      buffer: true,
      newline: 'unix'
    } as any)
    const draftOptions: any = {
      from: fromAddress,
      to: payload.to && String(payload.to).trim() ? payload.to : account.email,
      subject: payload.subject && String(payload.subject).trim() ? payload.subject : clientLocaleText('noSubject'),
      cc: payload.cc || undefined,
      bcc: payload.bcc || undefined,
      date: new Date()
    }
    if (payload.isHtml || /<[^>]+>/.test(String(payload.body || ''))) {
      draftOptions.html = payload.body
      draftOptions.text = String(payload.body || '').replace(/<[^>]*>?/gm, '')
    } else {
      draftOptions.text = payload.body
    }
    if (payload.inReplyTo) {
      draftOptions.inReplyTo = payload.inReplyTo
      draftOptions.references = payload.references || payload.inReplyTo
    }
    if (preparedAttachments.items && preparedAttachments.items.length > 0) {
      draftOptions.attachments = preparedAttachments.items
    }
    throwIfAborted(signal)
    const raw = await draftTransporter.sendMail(draftOptions)
    const rawContent = (raw as any)?.message
    const content = Buffer.isBuffer(rawContent) ? rawContent : Buffer.from(String(rawContent || ''), 'utf-8')
    const client = await getConnectedImapClient(account)
    throwIfAborted(signal)
    appendStarted = true
    const appendResult: any = await withTimeout(
      Promise.resolve(client.append(draftsFolder, content, ['\\Draft'], new Date())),
      IMAP_OPERATION_TIMEOUT_MS,
      `Timeout ao salvar rascunho em "${draftsFolder}"`,
      signal
    )
    try {
      draftsFolderCache.set(getDraftsFolderCacheKey(account), { path: draftsFolder, timestamp: Date.now() })
      const prefix = `${account.id || account.email}:`
      for (const key of Array.from(mailboxesCache.keys())) {
        if (key.startsWith(prefix)) mailboxesCache.delete(key)
      }
    } catch {}
    const replaceUid = parseInt(payload?.replaceUid ?? payload?.draftUid ?? '', 10)
    const replaceFolder = payload?.replaceFolder || payload?.draftFolder
    if (!isNaN(replaceUid) && replaceUid > 0 && replaceFolder) {
      try {
        await withMailboxLock(
          account,
          replaceFolder,
          async (replaceClient) => {
            await withTimeout(
              Promise.resolve(replaceClient.messageDelete(replaceUid, { uid: true })),
              IMAP_OPERATION_TIMEOUT_MS,
              `Timeout ao remover rascunho anterior UID ${replaceUid}`,
              signal
            )
            invalidateMessageCache(account, replaceFolder, replaceUid, getClientUidValidity(replaceClient))
          },
          { signal }
        )
      } catch {}
    }
    return { ok: true, draftsFolder, uid: appendResult?.uid ?? null }
  } catch (err: any) {
    if (isAbortError(err) || appendStarted) {
      return {
        ok: false,
        error: err?.message || String(err),
        ...(appendStarted ? { outcome: 'unknown' } : {}),
        errorCode: isAbortError(err) ? 'operation_aborted' : undefined
      }
    }
    return { ok: false, error: err?.message || String(err) }
  }
}

/**
 * Mark a message as read or unread.
 */
async function setMessageReadStatus(
  account: any,
  uidOrMessageId: string | number,
  read: boolean,
  folder = 'INBOX',
  options: { signal?: any } = {}
): Promise<boolean> {
  try {
    return await withMailboxLock(
      account,
      folder,
      async (client) => {
        const uid = await resolveUidInMailbox(client, uidOrMessageId, 'mensagem')
        if (uid === null) return false
        throwIfAborted(options.signal)
        const operation = read
          ? client.messageFlagsAdd(uid, ['\\Seen'], { uid: true })
          : client.messageFlagsRemove(uid, ['\\Seen'], { uid: true })
        await withTimeout(
          Promise.resolve(operation),
          IMAP_OPERATION_TIMEOUT_MS,
          `Timeout ao atualizar status da mensagem UID ${uid}`,
          options.signal
        )
        return true
      },
      { signal: options.signal }
    )
  } catch (err: any) {
    releaseImapClient(account.id || account.email)
    throw new Error(formatImapError(err))
  }
}

/**
 * Toggle starred flag on a message.
 */
async function setMessageStarredStatus(
  account: any,
  uidOrMessageId: string | number,
  starred: boolean,
  folder = 'INBOX',
  options: { signal?: any } = {}
): Promise<boolean> {
  try {
    return await withMailboxLock(
      account,
      folder,
      async (client) => {
        const uid = await resolveUidInMailbox(client, uidOrMessageId, 'mensagem')
        if (uid === null) return false
        throwIfAborted(options.signal)
        const operation = starred
          ? client.messageFlagsAdd(uid, ['\\Flagged'], { uid: true })
          : client.messageFlagsRemove(uid, ['\\Flagged'], { uid: true })
        await withTimeout(
          Promise.resolve(operation),
          IMAP_OPERATION_TIMEOUT_MS,
          `Timeout ao atualizar favorito da mensagem UID ${uid}`,
          options.signal
        )
        return true
      },
      { signal: options.signal }
    )
  } catch (err: any) {
    releaseImapClient(account.id || account.email)
    throw new Error(formatImapError(err))
  }
}

/**
 * Delete a message.
 */
async function deleteMessage(
  account: any,
  uidOrMessageId: string | number,
  folder = 'INBOX',
  options: { signal?: any } = {}
): Promise<boolean> {
  try {
    let folderList: any[] = []
    try {
      const client = await getConnectedImapClient(account)
      const list = await withTimeout(
        Promise.resolve(client.list()),
        IMAP_OPERATION_TIMEOUT_MS,
        'Timeout ao listar pastas para decidir a lixeira',
        options.signal
      )
      if (Array.isArray(list)) folderList = list
    } catch (err: any) {
      if (isAbortError(err)) throw err
      // Folder listing is best effort; without it, fall back to messageDelete.
    }
    const trashBox = findTrashFolderInList(folderList)
    return await withMailboxLock(
      account,
      folder,
      async (client) => {
        const uid = await resolveUidInMailbox(client, uidOrMessageId, 'mensagem')
        if (uid === null) return false
        throwIfAborted(options.signal)
        if (trashBox && trashBox.path !== folder) {
          await withTimeout(
            Promise.resolve(client.messageMove(uid, trashBox.path, { uid: true })),
            IMAP_OPERATION_TIMEOUT_MS,
            `Timeout ao mover mensagem UID ${uid} para a lixeira`,
            options.signal
          )
        } else {
          await withTimeout(
            Promise.resolve(client.messageDelete(uid, { uid: true })),
            IMAP_OPERATION_TIMEOUT_MS,
            `Timeout ao excluir mensagem UID ${uid}`,
            options.signal
          )
        }
        invalidateMessageCache(account, folder, uid, getClientUidValidity(client))
        return true
      },
      { signal: options.signal }
    )
  } catch (err: any) {
    releaseImapClient(account.id || account.email)
    throw new Error(formatImapError(err))
  }
}

/**
 * Creates a destination mailbox only when the caller explicitly allows it
 * (e.g. a user-requested draft folder).
 */
async function ensureMailboxExists(account: any, folderPath: string): Promise<void> {
  if (!folderPath) return
  try {
    const client = await getConnectedImapClient(account)
    await withTimeout(
      Promise.resolve(client.mailboxCreate(folderPath)),
      IMAP_OPERATION_TIMEOUT_MS,
      `Timeout ao criar pasta "${folderPath}"`
    )
  } catch {}
  try {
    const prefix = `${account.id || account.email}:`
    for (const key of Array.from(mailboxesCache.keys())) {
      if (key.startsWith(prefix)) mailboxesCache.delete(key)
    }
  } catch {}
}

async function moveMessage(
  account: any,
  uidOrMessageId: string | number,
  fromFolder: string,
  toFolder: string,
  options: { allowCreate?: boolean; signal?: any } = {}
): Promise<boolean> {
  if (!toFolder || !String(toFolder).trim()) {
    throw new Error('Pasta de destino não informada.')
  }
  try {
    throwIfAborted(options.signal)
    let folderList: any[] = []
    try {
      const client = await getConnectedImapClient(account)
      const list = await withTimeout(
        Promise.resolve(client.list()),
        IMAP_OPERATION_TIMEOUT_MS,
        'Timeout ao validar pasta de destino',
        options.signal
      )
      if (Array.isArray(list)) folderList = list
    } catch (err: any) {
      if (isAbortError(err)) throw err
      throw new Error('Não foi possível validar a pasta de destino no servidor IMAP.')
    }
    if (!hasFolderInList(folderList, toFolder)) {
      if (!options.allowCreate) {
        const missingErr = new Error(`Pasta de destino "${toFolder}" não encontrada.`) as Error & {
          mailboxMissing?: boolean
          folder?: string
        }
        missingErr.mailboxMissing = true
        missingErr.folder = toFolder
        throw missingErr
      }
      await ensureMailboxExists(account, toFolder)
    }
    return await withMailboxLock(
      account,
      fromFolder,
      async (client) => {
        const uid = await resolveUidInMailbox(client, uidOrMessageId, 'mensagem')
        if (uid === null) return false
        throwIfAborted(options.signal)
        await withTimeout(
          Promise.resolve(client.messageMove(uid, toFolder, { uid: true })),
          IMAP_OPERATION_TIMEOUT_MS,
          `Timeout ao mover mensagem UID ${uid} para "${toFolder}"`,
          options.signal
        )
        invalidateMessageCache(account, fromFolder, uid, getClientUidValidity(client))
        return true
      },
      { signal: options.signal }
    )
  } catch (err: any) {
    if (err?.mailboxMissing) throw err
    releaseImapClient(account.id || account.email)
    const wrapped = new Error(formatImapError(err)) as Error & { code?: string; name?: string }
    if (isAbortError(err)) {
      wrapped.name = 'AbortError'
      wrapped.code = 'ABORT_ERR'
    }
    throw wrapped
  }
}

/**
 * Downloads a specific attachment from an email and saves it to a persistent temp folder.
 * If already downloaded, returns the cached file path.
 */
async function downloadAttachmentToFile(
  account: any,
  uidOrMessageId: string | number,
  folder = 'INBOX',
  filename?: string
): Promise<string | null> {
  let client: any
  try {
    client = await getConnectedImapClient(account)
  } catch (err: any) {
    releaseImapClient(account.id || account.email)
    return null
  }
  let lock: any = null
  try {
    const acquired = await acquireMailboxLock(account, client, folder)
    client = acquired.client
    lock = acquired.lock
    const resolvedUid = await resolveUidInMailbox(client, uidOrMessageId, 'anexo')
    if (resolvedUid === null) return null

    const uidValidity = getClientUidValidity(client)
    const cacheBaseDir = getMessageCacheDir(account, folder, resolvedUid, uidValidity)
    migrateLegacyMessageCache(account, folder, resolvedUid, cacheBaseDir)
    try {
      if (!fs.existsSync(cacheBaseDir)) fs.mkdirSync(cacheBaseDir, { recursive: true })
    } catch {}
    if (filename) {
      const safeName = sanitizeAttachmentFileName(filename)
      if (safeName && safeName.toLowerCase() !== 'message_parsed.json') {
        const cachedFile = path.join(cacheBaseDir, safeName)
        if (fs.existsSync(cachedFile)) {
          try {
            const st = fs.statSync(cachedFile)
            if (st.isFile() && st.size > 0) return cachedFile
          } catch {}
        }
      }
    }

    const download: any = await withTimeout<any>(
      client.download(resolvedUid, undefined, { uid: true }),
      IMAP_OPERATION_TIMEOUT_MS,
      `Timeout ao baixar anexo UID ${resolvedUid}`
    )
    if (!download || !download.content) return null

    const parsed: any = await withTimeout<any>(
      simpleParser(download.content),
      IMAP_OPERATION_TIMEOUT_MS,
      `Timeout ao processar anexo UID ${resolvedUid}`
    )
    const parsedAttachments = Array.isArray(parsed.attachments) ? parsed.attachments : []
    const selected = findAttachmentForFilename(parsedAttachments, filename)
    // Never fall back to an unrelated attachment when the requested filename
    // is missing: opening the wrong file could expose or execute something else.
    if (!selected) return null

    const usedAttachmentNames = new Set<string>(['message_parsed.json'])
    let selectedPath: string | null = null
    for (const att of parsedAttachments) {
      const attName = att.filename || 'anexo'
      const cleanAttName = allocateAttachmentFileName(attName, usedAttachmentNames)
      const savePath = path.join(cacheBaseDir, cleanAttName)
      if (att.content && Buffer.isBuffer(att.content)) {
        fs.writeFileSync(savePath, att.content)
      }
      if (att === selected && fs.existsSync(savePath)) {
        selectedPath = savePath
      }

      const ext = path.extname(cleanAttName).toLowerCase()
      if (['.pdf', '.docx', '.doc', '.rtf', '.odt', '.xlsx', '.xls', '.csv'].includes(ext) && fs.existsSync(savePath)) {
        warmDocumentThumbnail(savePath)
      }
    }

    return selectedPath
  } catch (err: any) {
    releaseImapClient(account.id || account.email)
    return null
  } finally {
    if (lock && typeof lock.release === 'function') {
      try { lock.release() } catch {}
    }
  }
}

/**
 * Opens a local document file using the operating system's default viewer/application
 * (e.g. Word for .docx, Excel for .xlsx, Acrobat/browser for .pdf).
 */
async function openFileWithDefaultApp(
  filePath: string
): Promise<{ ok: boolean; path?: string; error?: string }> {
  const normalized = path.resolve(String(filePath).trim())
  if (isBlockedAttachmentExtension(normalized)) {
    return {
      ok: false,
      error: 'Por segurança, anexos executáveis ou scripts não podem ser abertos automaticamente.'
    }
  }
  if (!fs.existsSync(normalized)) {
    return { ok: false, error: 'Arquivo não encontrado no disco local.' }
  }

  // spawn (no shell) with an argument array: a file name can never be
  // interpreted as part of a command, unlike the previous string command.
  const command = process.platform === 'win32' ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open'
  const args = process.platform === 'win32' ? [normalized] : process.platform === 'darwin' ? ['--', normalized] : [normalized]
  const res = await runProcessWithTimeout(command, args, {
    timeoutMs: OPEN_FILE_TIMEOUT_MS,
    windowsHide: true
  })
  if (res.timedOut) {
    return { ok: false, error: res.error?.message || 'Timeout ao abrir arquivo no sistema.' }
  }
  // explorer.exe exits with a non-zero code after handing the file to its
  // associated app, so on Windows the exit code is not a failure signal.
  if (!res.ok && process.platform !== 'win32') {
    console.error('[momai-emails] Erro ao abrir arquivo no sistema:', res.error)
    return { ok: false, error: res.error?.message || String(res.error) }
  }
  return { ok: true, path: normalized }
}

/**
 * Prompts the user with a native Windows SaveFileDialog (via PowerShell) to choose
 * where to save the attachment file. If confirmed, copies the file to the chosen path.
 */
async function saveAttachmentWithDialog(
  sourceFilePath: string,
  suggestedName?: string
): Promise<{ ok: boolean; savedPath?: string; cancelled?: boolean; error?: string }> {
  const normalized = path.resolve(String(sourceFilePath).trim())
  if (!fs.existsSync(normalized)) {
    return { ok: false, error: 'Arquivo fonte não encontrado no disco local.' }
  }

  const scriptPath = findRuntimeScript('save-attachment-dialog.ps1')
  const fileName = suggestedName ? path.basename(suggestedName) : path.basename(normalized)

  if (process.platform === 'win32' && scriptPath) {
    const args = [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      scriptPath,
      '-SourcePath',
      normalized,
      '-InitialFileName',
      fileName
    ]

    const res = await runProcessWithTimeout('powershell.exe', args, {
      timeoutMs: SAVE_DIALOG_TIMEOUT_MS,
      windowsHide: true
    })
    if (!res.ok) {
      console.error('[momai-emails] Erro no diálogo de salvar anexo:', res.error, res.stderr)
      return {
        ok: false,
        error: res.stdout.trim() || res.stderr || res.error?.message || 'Falha ao abrir diálogo de salvamento.'
      }
    }

    const out = String(res.stdout).trim()
    if (out.startsWith('SAVED:')) {
      const destPath = out.slice('SAVED:'.length).trim()
      return { ok: true, savedPath: destPath }
    } else if (out.includes('CANCELLED')) {
      return { ok: true, cancelled: true }
    }

    return { ok: false, error: out || 'Operação cancelada ou sem resposta.' }
  }

  // Fallback non-Windows or if script missing: copy to user's Downloads directory
  try {
    const downloadsDir = path.join(os.homedir(), 'Downloads')
    if (!fs.existsSync(downloadsDir)) {
      fs.mkdirSync(downloadsDir, { recursive: true })
    }
    let targetPath = path.join(downloadsDir, fileName)
    let counter = 1
    const ext = path.extname(fileName)
    const nameWithoutExt = path.basename(fileName, ext)
    while (fs.existsSync(targetPath)) {
      targetPath = path.join(downloadsDir, `${nameWithoutExt} (${counter})${ext}`)
      counter++
    }
    fs.copyFileSync(normalized, targetPath)
    return { ok: true, savedPath: targetPath }
  } catch (copyErr: any) {
    return { ok: false, error: copyErr?.message || String(copyErr) }
  }
}

module.exports = {
  createImapClient,
  createSmtpTransporter,
  buildImapClientOptions,
  buildSmtpTransportOptions,
  validateMailServerConfig,
  isPrivateOrLocalHost,
  parseUidIdentifier,
  resolveUidInMailbox,
  resolveSafeAttachmentPath,
  prepareOutgoingAttachments,
  isBlockedAttachmentExtension,
  findAttachmentForFilename,
  sanitizeAttachmentFileName,
  allocateAttachmentFileName,
  sanitizeEmailHtmlForStorage,
  getConnectedImapClient,
  releaseImapClient,
  releaseAllImapClients,
  testAccountConnection,
  listMailboxes,
  getMailboxStatus,
  fetchMessages,
  fetchFullMessage,
  searchMessages,
  sendEmail,
  saveDraft,
  findDraftsFolderInList,
  findTrashFolderInList,
  setMessageReadStatus,
  setMessageStarredStatus,
  deleteMessage,
  moveMessage,
  ensureMailboxExists,
  downloadAttachmentToFile,
  openFileWithDefaultApp,
  saveAttachmentWithDialog,
  generateDocumentThumbnail,
  getAttachmentsBaseDir,
  setAttachmentsBaseDir,
  setDiagnosticSink,
  logDiagnostic,
  setMailboxArrivalListener,
  getMessageCacheDir,
  getLegacyMessageCacheDir,
  migrateLegacyMessageCache,
  invalidateMessageCache,
  pruneMessageCache,
  pruneMessageCacheAsync,
  MESSAGE_CACHE_MAX_AGE_MS,
  MAX_INLINE_IMAGE_BYTES,
  MAX_INLINE_PDF_BYTES,
  mapGmailCategoryToUi,
  normalizeGmailCategory,
  resolveGmailCategories,
  applyGmailCategories,
  resolveGmailCategoriesForMessages,
  listCategoryMessages,
  getUnreadWindowStart,
  countUnreadInWindowInFolder,
  withTimeout,
  withMailboxLock,
  findRuntimeScript,
  acquireMailboxLock,
  isMissingMailboxError,
  isRetryableFolderReadError,
  IMAP_LOCK_TIMEOUT_MS,
  IMAP_OPERATION_TIMEOUT_MS
}
