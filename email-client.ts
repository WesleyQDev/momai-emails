// email-client.ts
// Handles real SMTP (nodemailer) and IMAP (imapflow) operations with mailparser
// Pure CommonJS + erasable TypeScript
// Includes persistent connection pooling to eliminate cold TLS/TCP handshakes

'use strict'

const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const net = require('node:net')
const { execFile } = require('node:child_process')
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
 * Per-message cache directory scoped by account, folder and UID. IMAP UIDs are
 * only unique inside a mailbox, so the folder must be part of the path or the
 * same UID in two folders would share (and cross-contaminate) the cache.
 */
function getMessageCacheDir(account: any, folder: string, uid: string | number): string {
  const accountKey = sanitizeCacheSegment(account?.email || account?.id || 'default') || 'default'
  const folderKey = sanitizeCacheSegment(folder || 'inbox') || 'inbox'
  const uidKey = sanitizeCacheSegment(uid) || 'unknown'
  return path.join(getAttachmentsBaseDir(), accountKey, folderKey, uidKey)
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
    .replace(/&/g, '&amp;')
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
 * message. Called after delete/move so content the user removed stops living
 * on disk; the copy on the mail server is never touched.
 */
function invalidateMessageCache(account: any, folder: string, uid: string | number): void {
  try {
    fs.rmSync(getMessageCacheDir(account, folder, uid), { recursive: true, force: true })
  } catch {
    // Cache removal is best effort and must never break the mail operation.
  }
}

/**
 * Age-based cleanup of the whole message cache (base/account/folder/uid).
 * Runs in the background on worker startup; returns how many message
 * directories were removed. Failures are ignored on purpose.
 */
function pruneMessageCache(maxAgeMs: number = MESSAGE_CACHE_MAX_AGE_MS): number {
  const base = getAttachmentsBaseDir()
  let removed = 0
  const now = Date.now()

  const walk = (dir: string, depth: number): void => {
    let entries: any[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const full = path.join(dir, entry.name)
      const childDepth = depth + 1
      if (childDepth >= 3) {
        try {
          const st = fs.statSync(full)
          if (now - st.mtimeMs > maxAgeMs) {
            fs.rmSync(full, { recursive: true, force: true })
            removed += 1
            continue
          }
        } catch {
          continue
        }
      }
      walk(full, childDepth)
    }
  }

  walk(base, 0)
  return removed
}

// Document previews are rendered at this width; PDFs up to this size also keep
// an inline base64 copy so the reader can draw a fallback preview without I/O.
const DOCUMENT_THUMBNAIL_WIDTH = 400
const MAX_INLINE_PDF_BYTES = 15 * 1024 * 1024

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

/**
 * Upper bound for reading one folder page (lock + search + fetch). Kept below
 * the renderer's command timeout so a slow server always produces a real error
 * with a cause, instead of an opaque client-side timeout.
 */
const IMAP_LIST_TIMEOUT_MS = 25000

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

/**
 * Wraps a promise with a timeout. Rejects with an error if the timeout expires.
 */
function withTimeout<T>(promise: Promise<T>, ms: number, errorMsg: string): Promise<T> {
  let timer: NodeJS.Timeout | null = null
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(errorMsg))
    }, ms)
  })
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer) clearTimeout(timer)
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
function createImapClient(account: any, logger = false) {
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
    try {
      if (client) {
        try { client.logout().catch(() => {}) } catch {}
        imapPool.delete(key)
      }

      client = createImapClient(account)
      client.on('close', () => {
        imapPool.delete(key)
      })
      client.on('error', () => {
        imapPool.delete(key)
      })
      client.on('exists', (event: any) => {
        try {
          const count = Number(event?.count || 0)
          const prevCount = Number(event?.prevCount || 0)
          const pathUpper = String(event?.path || client?.mailbox?.path || 'INBOX').toUpperCase()
          if (count > prevCount && pathUpper === 'INBOX') {
            mailboxArrivalListener?.(key)
          }
        } catch {}
      })

      const connectPromise = client.connect()
      let timer: NodeJS.Timeout | null = null
      const timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(() => {
          try { client.close() } catch {}
          reject(new Error(`Timeout de conexão IMAP após ${IMAP_CONNECTION_TIMEOUT_MS}ms para ${account.imap?.host || account.email}`))
        }, IMAP_CONNECTION_TIMEOUT_MS)
      })

      try {
        await Promise.race([connectPromise, timeoutPromise])
      } finally {
        if (timer) clearTimeout(timer)
      }

      imapPool.set(key, client)
      return client
    } catch (err) {
      imapPool.delete(key)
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
    try { client.logout().catch(() => {}) } catch {}
    imapPool.delete(accountId)
  }
}

/**
 * Release all active IMAP clients from the pool (e.g. on worker shutdown)
 */
function releaseAllImapClients() {
  for (const client of imapPool.values()) {
    try { client.logout().catch(() => {}) } catch {}
  }
  imapPool.clear()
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
  const tagged = base as Error & { folder?: string; mailboxMissing?: boolean; cause?: unknown }
  tagged.folder = folder
  tagged.cause = err
  if (isMissingMailboxError(err)) tagged.mailboxMissing = true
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

/**
 * Start of the unread badge window. Folder badges count only unread messages
 * received inside the recent window so historic backlogs do not inflate them.
 */
const UNREAD_WINDOW_MS = 48 * 60 * 60 * 1000

function normalizeWindowHours(value: any): number {
  return value === 24 ? 24 : 48
}

function getUnreadWindowStart(windowHours?: number): Date {
  const hours = normalizeWindowHours(windowHours ?? 48)
  return new Date(Date.now() - hours * 60 * 60 * 1000)
}

function getStartOfToday(): Date {
  return getUnreadWindowStart()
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

async function countUnreadTodayInFolder(client: any, folderPath: string): Promise<number | null> {
  return countUnreadInWindowInFolder(client, folderPath)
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
    // collisions on imapflow client.
    const gmailCategories = ['promotions', 'social', 'updates', 'forums']
    for (const gmailCategory of gmailCategories) {
      const found = await client.search({ uid: uidRange, gmraw: `category:${gmailCategory}` }, { uid: true })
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
  let client: any
  try {
    client = await getConnectedImapClient(account)
  } catch {
    return
  }
  let lock: any = null
  try {
    lock = await client.getMailboxLock('INBOX')
    await applyGmailCategories(client, messages, true)
  } catch {
    // Best effort: notifications fall back to the local classifier.
  } finally {
    if (lock && typeof lock.release === 'function') {
      try {
        lock.release()
      } catch {}
    }
  }
}

/** Maps one imapflow fetch result into the message shape used by the extension. */
function toFetchedMessage(msg: any, account: any, folder: string): any {
  const env = msg.envelope || {}
  const fromAddr = env.from?.[0] || { name: '', address: 'desconhecido@email.com' }
  const toAddrs = (env.to || []).map((t: any) => ({ name: t.name || '', address: t.address || '' }))
  const atts = extractAttachmentsFromBodyStructure(msg.bodyStructure)
  const labels = msg.labels ? Array.from(msg.labels) : []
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
    subject: env.subject || '(Sem assunto)',
    from: { name: fromAddr.name || fromAddr.address, address: fromAddr.address },
    to: toAddrs,
    date: env.date ? new Date(env.date).toISOString() : new Date().toISOString(),
    timestamp: env.date ? new Date(env.date).getTime() : Date.now(),
    read: msg.flags ? msg.flags.has('\\Seen') : false,
    starred: msg.flags ? msg.flags.has('\\Flagged') : false,
    draft: msg.flags ? msg.flags.has('\\Draft') : false,
    labels,
    category: detectedCategory,
    snippet: '',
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
    const uids = await client.search({ gmraw: `category:${gmailCategory}` }, { uid: true })
    if (!Array.isArray(uids) || uids.length === 0) return { messages: [], hasMore: false, total: 0 }
    uids.sort((a: number, b: number) => b - a)
    const targetUids = uids.slice(offset, offset + limit)
    const hasMore = (offset + limit) < uids.length
    const messages: any[] = []
    for await (const msg of client.fetch(
      targetUids.join(','),
      { uid: true, envelope: true, flags: true, bodyStructure: true, size: true, labels: true },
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

    if (uiCat === 'promotions') {
      // 1. Marketing & newsletter emails always contain the RFC-standard List-Unsubscribe header
      const promoUids = await client
        .search({ header: ['List-Unsubscribe', ''] }, { uid: true })
        .catch((): unknown[] => [])
      if (Array.isArray(promoUids) && promoUids.length > 0) {
        uids = promoUids.map(Number)
      }
    } else if (uiCat === 'social') {
      // 2. Search social domains via IMAP
      const socialDomains = ['linkedin.com', 'facebookmail.com', 'instagram.com', 'twitter.com', 'x.com', 'tiktok.com', 'pinterest.com', 'redditmail.com', 'discord.com']
      const collected = new Set<number>()
      for (const domain of socialDomains) {
        const found = await client.search({ from: domain }, { uid: true }).catch((): unknown[] => [])
        if (Array.isArray(found)) {
          for (const uid of found) collected.add(Number(uid))
        }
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
        { uid: true, envelope: true, flags: true, bodyStructure: true, size: true, labels: true },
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
  options: { categorize?: boolean; gmailCategory?: string | null } = {}
) {
  const deadline = Date.now() + IMAP_LIST_TIMEOUT_MS
  let lastError: any = null

  for (let attempt = 1; attempt <= FOLDER_READ_MAX_ATTEMPTS; attempt += 1) {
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
          return readMailboxPage(account, acquired.client, folder, limit, unreadOnly, offset, options)
        })(),
        remaining,
        `Timeout (${IMAP_LIST_TIMEOUT_MS}ms) ao ler a pasta "${folder}" no IMAP`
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
  options: { categorize?: boolean; gmailCategory?: string | null }
) {
  const messages: any[] = []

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
      { uid: true, envelope: true, flags: true, bodyStructure: true, size: true, labels: true },
      { uid: true }
    )) {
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
    { uid: true, envelope: true, flags: true, bodyStructure: true, size: true, labels: true },
    { uid: false }
  )) {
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

/**
 * Resolves a bundled PowerShell helper shipped with the extension.
 *
 * The packaged layout differs from the dev checkout: the canonical packager
 * excludes the root `scripts/` folder and ships the `.ps1` files under
 * `dist/scripts/` (copied by build.mjs), while in dev the worker runs from
 * the source tree where `scripts/` sits at the root. Try, for each base
 * directory, both layouts. `baseDirs` is injectable for tests.
 */
function findRuntimeScript(
  scriptName: string,
  baseDirs: string[] = [__dirname, path.join(__dirname, '..'), process.cwd()]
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
 * Concurrent requests for the same file share one render (single-flight).
 */
const documentThumbnailJobs = new Map<string, Promise<string | null>>()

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

  return new Promise((resolve) => {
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

    execFile('powershell.exe', args, { timeout: 25000 }, (err: any) => {
      if (err) {
        markThumbnailFailure(docPath, failMarkerPath, err)
        return resolve(null)
      }
      try {
        if (fs.existsSync(thumbPath)) {
          const buf = fs.readFileSync(thumbPath)
          if (buf.length > 0) {
            try {
              fs.unlinkSync(failMarkerPath)
            } catch {}
            return resolve(`data:image/png;base64,${buf.toString('base64')}`)
          }
        }
      } catch {}
      markThumbnailFailure(docPath, failMarkerPath, null)
      resolve(null)
    })
  })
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

const generatePdfThumbnail = generateDocumentThumbnail

/**
 * Renders a document thumbnail in the background. Generation spawns the PDF
 * renderer or Office through PowerShell, so it must never block returning the
 * message body; the attachment card requests the preview on demand and reuses
 * the <file>.thumb.png left behind by this warm-up.
 */
function warmDocumentThumbnail(filePath: string): void {
  if (process.platform !== 'win32') return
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

async function fetchFullMessage(account: any, uidOrMessageId: string | number, folder = 'INBOX') {
  const targetUidNum = parseUidIdentifier(uidOrMessageId)

  // 0ms Disk Cache: If message was parsed and cached before, return immediately without network overhead
  if (targetUidNum !== null) {
    const quickMetaFile = path.join(getMessageCacheDir(account, folder, targetUidNum), 'message_parsed.json')
    if (fs.existsSync(quickMetaFile)) {
      try {
        const cachedJson = JSON.parse(fs.readFileSync(quickMetaFile, 'utf8'))
        if (cachedJson && cachedJson.id) {
          return sanitizeCachedMessage(cachedJson)
        }
      } catch {}
    }
  }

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
    const resolvedUid = await resolveUidInMailbox(client, uidOrMessageId, 'mensagem')
    if (resolvedUid === null) return null

    const cacheBaseDir = getMessageCacheDir(account, folder, resolvedUid)
    const metaFile = path.join(cacheBaseDir, 'message_parsed.json')
    if (fs.existsSync(metaFile)) {
      try {
        const cachedJson = JSON.parse(fs.readFileSync(metaFile, 'utf8'))
        if (cachedJson && cachedJson.id) {
          return sanitizeCachedMessage(cachedJson)
        }
      } catch {}
    }

    const download: any = await withTimeout<any>(
      client.download(resolvedUid, undefined, { uid: true }),
      IMAP_OPERATION_TIMEOUT_MS,
      `Timeout ao baixar mensagem UID ${resolvedUid} do servidor IMAP`
    )
    if (!download || !download.content) return null

    const parsed: any = await withTimeout<any>(
      simpleParser(download.content),
      IMAP_OPERATION_TIMEOUT_MS,
      `Timeout ao processar conteúdo da mensagem UID ${resolvedUid}`
    )
    const fromAddr = parsed.from?.value?.[0] || { name: '', address: 'desconhecido' }
    const toAddrs = (parsed.to?.value || []).map((t: any) => ({ name: t.name || '', address: t.address || '' }))
    const ccAddrs = (parsed.cc?.value || []).map((c: any) => ({ name: c.name || '', address: c.address || '' }))
    const bccAddrs = (parsed.bcc?.value || []).map((b: any) => ({ name: b.name || '', address: b.address || '' }))

    let isRead = false
    let isStarred = false
    const fetchFlagsPromise = (async () => {
      for await (const msg of client.fetch(String(resolvedUid), { flags: true }, { uid: true })) {
        if (msg.flags) {
          isRead = msg.flags.has('\\Seen')
          isStarred = msg.flags.has('\\Flagged')
        }
      }
    })()
    await withTimeout(fetchFlagsPromise, 10000, 'Timeout ao verificar flags da mensagem').catch(() => {})

    try {
      if (!fs.existsSync(cacheBaseDir)) fs.mkdirSync(cacheBaseDir, { recursive: true })
    } catch {}

    const attachments: any[] = []
    for (const att of (parsed.attachments || [])) {
      const filename = att.filename || 'anexo'
      const cleanName = path.basename(filename)
      let localPath: string | undefined
      let previewDataUrl: string | undefined
      let base64Data: string | undefined

      const filePath = path.join(cacheBaseDir, cleanName)

      if (att.content && Buffer.isBuffer(att.content)) {
        try {
          fs.writeFileSync(filePath, att.content)
          localPath = filePath
        } catch {}

        const mime = (att.contentType || '').toLowerCase()
        const ext = path.extname(filename).toLowerCase()

        if (mime.startsWith('image/')) {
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
      subject: parsed.subject || '(Sem assunto)',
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
  options: { categorize?: boolean } = {}
) {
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
        const q = query.trim()
        const searchCriteria: any = {
          or: [{ subject: q }, { from: q }, { to: q }, { body: q }]
        }
        const uids = await client.search(searchCriteria, { uid: true })
        if (!uids || uids.length === 0) return { messages: [], total: 0 }
        totalMatches = uids.length

        uids.sort((a: number, b: number) => b - a)
        const targetUids = uids.slice(0, limit)

        for await (const msg of client.fetch(
          targetUids.join(','),
          { uid: true, envelope: true, flags: true, bodyStructure: true, labels: true },
          { uid: true }
        )) {
          const env = msg.envelope || {}
          const fromAddr = env.from?.[0] || { name: '', address: '' }
          const toAddrs = (env.to || []).map((t: any) => ({ name: t.name || '', address: t.address || '' }))
          const atts = extractAttachmentsFromBodyStructure(msg.bodyStructure)
          const labels = msg.labels ? Array.from(msg.labels) : []
          messages.push({
            id: String(msg.uid),
            uid: msg.uid,
            messageId: env.messageId || String(msg.uid),
            accountId: account.id || account.email,
            folder,
            subject: env.subject || '(Sem assunto)',
            from: { name: fromAddr.name || fromAddr.address, address: fromAddr.address },
            to: toAddrs,
            date: env.date ? new Date(env.date).toISOString() : new Date().toISOString(),
            timestamp: env.date ? new Date(env.date).getTime() : Date.now(),
            read: msg.flags ? msg.flags.has('\\Seen') : false,
            starred: msg.flags ? msg.flags.has('\\Flagged') : false,
            draft: msg.flags ? msg.flags.has('\\Draft') : false,
            labels,
            snippet: '',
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
      `Timeout (${IMAP_LIST_TIMEOUT_MS}ms) ao buscar na pasta "${folder}" no IMAP`
    )
    return result
  } catch (err: any) {
    releaseImapClient(account.id || account.email)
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
async function sendEmail(account: any, payload: any) {
  const preparedAttachments = prepareOutgoingAttachments(payload?.attachments)
  if (!preparedAttachments.ok) {
    return { ok: false, error: preparedAttachments.error }
  }
  const transporter = createSmtpTransporter(account)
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

    const info = await transporter.sendMail(mailOptions)
    return { ok: true, messageId: info.messageId }
  } catch (err: any) {
    return { ok: false, error: err?.message || String(err) }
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

/**
 * Pure lookup: finds the drafts folder path inside an already-known folder
 * list (server LIST or cached folders) without any network roundtrip.
 */
function findDraftsFolderInList(list: any): string | null {
  if (!Array.isArray(list)) return null
  const found = list.find((m: any) => {
    if (!m) return false
    if ((m.role || '').toLowerCase() === 'drafts') return true
    if (m.specialUse === '\\Drafts') return true
    const pathLower = String(m.path || '').toLowerCase()
    const nameLower = String(m.name || '').toLowerCase()
    return pathLower.includes('draft') || pathLower.includes('rascunh') || nameLower.includes('draft') || nameLower.includes('rascunh')
  })
  return found?.path || null
}

// Drafts folder path per account: resolving it requires a full folder scan,
// so the result is cached and warm scans reuse the in-memory folder cache.
const draftsFolderCache = new Map<string, { path: string; timestamp: number }>()
const DRAFTS_FOLDER_CACHE_TTL_MS = 5 * 60 * 1000

function getDraftsFolderCacheKey(account: any): string {
  return String(account?.id || account?.email || 'default')
}

async function resolveDraftsFolder(account: any, hint?: string): Promise<{ path: string; knownExists: boolean }> {
  if (hint && hint.trim()) return { path: hint.trim(), knownExists: false }
  const cacheKey = getDraftsFolderCacheKey(account)
  const cached = draftsFolderCache.get(cacheKey)
  if (cached && Date.now() - cached.timestamp < DRAFTS_FOLDER_CACHE_TTL_MS) {
    return { path: cached.path, knownExists: true }
  }
  try {
    const prefix = `${account.id || account.email}:`
    for (const [key, entry] of Array.from(mailboxesCache.entries())) {
      if (!key.startsWith(prefix)) continue
      if (Date.now() - entry.timestamp >= MAILBOXES_CACHE_TTL_MS) continue
      const found = findDraftsFolderInList(entry.folders)
      if (found) {
        draftsFolderCache.set(cacheKey, { path: found, timestamp: Date.now() })
        return { path: found, knownExists: true }
      }
    }
  } catch {}
  try {
    const folders = await listMailboxes(account)
    const found = findDraftsFolderInList(folders)
    if (found) {
      draftsFolderCache.set(cacheKey, { path: found, timestamp: Date.now() })
      return { path: found, knownExists: true }
    }
  } catch {}
  try {
    const client = await getConnectedImapClient(account)
    const list = await client.list()
    const found = findDraftsFolderInList(list)
    if (found) {
      draftsFolderCache.set(cacheKey, { path: found, timestamp: Date.now() })
      return { path: found, knownExists: true }
    }
  } catch {}
  return { path: 'Drafts', knownExists: false }
}

/**
 * Save a composer draft into the IMAP Drafts folder via APPEND with \Draft flag.
 * When replaceUid + replaceFolder are provided, the previous draft is removed
 * after a successful append so reopening never duplicates drafts.
 */
async function saveDraft(account: any, payload: any) {
  if (!hasSaveDraftContent(payload)) {
    return { ok: false, error: 'Empty draft' }
  }
  const preparedAttachments = prepareOutgoingAttachments(payload?.attachments)
  if (!preparedAttachments.ok) {
    return { ok: false, error: preparedAttachments.error }
  }
  const resolved = await resolveDraftsFolder(account, payload?.draftFolder)
  const draftsFolder = resolved.path
  if (!resolved.knownExists) {
    await ensureMailboxExists(account, draftsFolder)
  }
  try {
    const fromAddress = account.name ? `"${account.name}" <${account.email}>` : account.email
    const draftTransporter = nodemailer.createTransport({
      streamTransport: true,
      buffer: true,
      newline: 'unix'
    } as any)
    const draftOptions: any = {
      from: fromAddress,
      to: payload.to && String(payload.to).trim() ? payload.to : account.email,
      subject: payload.subject && String(payload.subject).trim() ? payload.subject : '(Sem assunto)',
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
    const raw = await draftTransporter.sendMail(draftOptions)
    const rawContent = (raw as any)?.message
    const content = Buffer.isBuffer(rawContent) ? rawContent : Buffer.from(String(rawContent || ''), 'utf-8')
    const client = await getConnectedImapClient(account)
    const appendResult: any = await client.append(draftsFolder, content, ['\\Draft'], new Date())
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
        const replaceClient = await getConnectedImapClient(account)
        const lock = await replaceClient.getMailboxLock(replaceFolder)
        try {
          await replaceClient.messageDelete(replaceUid, { uid: true })
          invalidateMessageCache(account, replaceFolder, replaceUid)
        } finally {
          lock.release()
        }
      } catch {}
    }
    return { ok: true, draftsFolder, uid: appendResult?.uid ?? null }
  } catch (err: any) {
    return { ok: false, error: err?.message || String(err) }
  }
}

/**
 * Mark a message as read or unread.
 */
async function setMessageReadStatus(account: any, uidOrMessageId: string | number, read: boolean, folder = 'INBOX') {
  let client: any
  try {
    client = await getConnectedImapClient(account)
  } catch (err: any) {
    releaseImapClient(account.id || account.email)
    throw new Error(formatImapError(err))
  }
  let lock: any = null
  try {
    lock = await client.getMailboxLock(folder)
    const uid = await resolveUidInMailbox(client, uidOrMessageId, 'mensagem')
    if (uid === null) return false
    if (read) {
      await client.messageFlagsAdd(uid, ['\\Seen'], { uid: true })
    } else {
      await client.messageFlagsRemove(uid, ['\\Seen'], { uid: true })
    }
    return true
  } catch (err: any) {
    releaseImapClient(account.id || account.email)
    throw new Error(formatImapError(err))
  } finally {
    if (lock && typeof lock.release === 'function') {
      try { lock.release() } catch {}
    }
  }
}

/**
 * Toggle starred flag on a message.
 */
async function setMessageStarredStatus(account: any, uidOrMessageId: string | number, starred: boolean, folder = 'INBOX') {
  let client: any
  try {
    client = await getConnectedImapClient(account)
  } catch (err: any) {
    releaseImapClient(account.id || account.email)
    throw new Error(formatImapError(err))
  }
  let lock: any = null
  try {
    lock = await client.getMailboxLock(folder)
    const uid = await resolveUidInMailbox(client, uidOrMessageId, 'mensagem')
    if (uid === null) return false
    if (starred) {
      await client.messageFlagsAdd(uid, ['\\Flagged'], { uid: true })
    } else {
      await client.messageFlagsRemove(uid, ['\\Flagged'], { uid: true })
    }
    return true
  } catch (err: any) {
    releaseImapClient(account.id || account.email)
    throw new Error(formatImapError(err))
  } finally {
    if (lock && typeof lock.release === 'function') {
      try { lock.release() } catch {}
    }
  }
}

/**
 * Delete a message.
 */
async function deleteMessage(account: any, uidOrMessageId: string | number, folder = 'INBOX') {
  let client: any
  try {
    client = await getConnectedImapClient(account)
  } catch (err: any) {
    releaseImapClient(account.id || account.email)
    throw new Error(formatImapError(err))
  }
  let lock: any = null
  try {
    lock = await client.getMailboxLock(folder)
    const uid = await resolveUidInMailbox(client, uidOrMessageId, 'mensagem')
    if (uid === null) return false
    const list = await client.list()
    const trashBox = list.find((m: any) => m.specialUse === '\\Trash' || m.path.toLowerCase().includes('trash') || m.path.toLowerCase().includes('lixeir'))

    if (trashBox && trashBox.path !== folder) {
      await client.messageMove(uid, trashBox.path, { uid: true })
    } else {
      await client.messageDelete(uid, { uid: true })
    }
    invalidateMessageCache(account, folder, uid)
    return true
  } catch (err: any) {
    releaseImapClient(account.id || account.email)
    throw new Error(formatImapError(err))
  } finally {
    if (lock && typeof lock.release === 'function') {
      try { lock.release() } catch {}
    }
  }
}

/**
 * Move message between mailboxes. Creates the destination mailbox on demand
 * so standard folders like Archive always accept moves.
 */
async function ensureMailboxExists(account: any, folderPath: string): Promise<void> {
  if (!folderPath) return
  try {
    const client = await getConnectedImapClient(account)
    await client.mailboxCreate(folderPath)
  } catch {}
  try {
    const prefix = `${account.id || account.email}:`
    for (const key of Array.from(mailboxesCache.keys())) {
      if (key.startsWith(prefix)) mailboxesCache.delete(key)
    }
  } catch {}
}

async function moveMessage(account: any, uidOrMessageId: string | number, fromFolder: string, toFolder: string) {
  let client: any
  try {
    client = await getConnectedImapClient(account)
  } catch (err: any) {
    releaseImapClient(account.id || account.email)
    throw new Error(formatImapError(err))
  }
  let resolvedUid: number | null = null
  let lock: any = null
  try {
    lock = await client.getMailboxLock(fromFolder)
    resolvedUid = await resolveUidInMailbox(client, uidOrMessageId, 'mensagem')
    if (resolvedUid === null) return false
    try {
      await client.messageMove(resolvedUid, toFolder, { uid: true })
      invalidateMessageCache(account, fromFolder, resolvedUid)
      return true
    } catch (moveErr: any) {
      const message = String(moveErr?.message || moveErr || '').toLowerCase()
      const missingDest =
        message.includes('mailbox') ||
        message.includes('folder') ||
        message.includes('not found') ||
        message.includes('no such') ||
        (moveErr?.code || '').toString().toLowerCase().includes('nonexistent')
      if (!missingDest) throw moveErr
    }
  } catch (err: any) {
    releaseImapClient(account.id || account.email)
    throw new Error(formatImapError(err))
  } finally {
    if (lock && typeof lock.release === 'function') {
      try { lock.release() } catch {}
    }
  }
  await ensureMailboxExists(account, toFolder)
  const retryClient = await getConnectedImapClient(account)
  let retryLock: any = null
  try {
    retryLock = await retryClient.getMailboxLock(fromFolder)
    const uid = resolvedUid ?? (await resolveUidInMailbox(retryClient, uidOrMessageId, 'mensagem'))
    if (uid === null) return false
    await retryClient.messageMove(uid, toFolder, { uid: true })
    invalidateMessageCache(account, fromFolder, uid)
    return true
  } catch (err: any) {
    releaseImapClient(account.id || account.email)
    throw new Error(formatImapError(err))
  } finally {
    if (retryLock && typeof retryLock.release === 'function') {
      try { retryLock.release() } catch {}
    }
  }
}

/**
 * Downloads a specific attachment from an email and saves it to a persistent temp folder.
 * If already downloaded, returns the cached file path immediately (0ms).
 */
async function downloadAttachmentToFile(
  account: any,
  uidOrMessageId: string | number,
  folder = 'INBOX',
  filename?: string
): Promise<string | null> {
  const numericUid = parseUidIdentifier(uidOrMessageId)
  const immediateCacheDir = numericUid !== null ? getMessageCacheDir(account, folder, numericUid) : null

  if (immediateCacheDir) {
    try {
      if (!fs.existsSync(immediateCacheDir)) fs.mkdirSync(immediateCacheDir, { recursive: true })
    } catch {}
    // Check if file is already cached
    if (filename) {
      const cleanName = path.basename(filename)
      if (cleanName && cleanName !== 'message_parsed.json') {
        const cachedFile = path.join(immediateCacheDir, cleanName)
        if (fs.existsSync(cachedFile)) {
          try {
            const st = fs.statSync(cachedFile)
            if (st.isFile() && st.size > 0) return cachedFile
          } catch {}
        }
      }
    }
  }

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

    const cacheBaseDir = getMessageCacheDir(account, folder, resolvedUid)
    try {
      if (!fs.existsSync(cacheBaseDir)) fs.mkdirSync(cacheBaseDir, { recursive: true })
    } catch {}
    if (filename) {
      const cleanName = path.basename(filename)
      if (cleanName && cleanName !== 'message_parsed.json') {
        const cachedFile = path.join(cacheBaseDir, cleanName)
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

    for (const att of parsedAttachments) {
      const attName = att.filename || 'anexo'
      const cleanAttName = path.basename(attName) || 'anexo'
      const savePath = path.join(cacheBaseDir, cleanAttName)
      if (att.content && Buffer.isBuffer(att.content)) {
        fs.writeFileSync(savePath, att.content)
      }

      const ext = path.extname(cleanAttName).toLowerCase()
      if (['.pdf', '.docx', '.doc', '.rtf', '.odt', '.xlsx', '.xls', '.csv'].includes(ext) && fs.existsSync(savePath)) {
        warmDocumentThumbnail(savePath)
      }
    }

    const selectedName = path.basename(selected.filename || 'anexo') || 'anexo'
    const selectedPath = path.join(cacheBaseDir, selectedName)
    return fs.existsSync(selectedPath) ? selectedPath : null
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
function openFileWithDefaultApp(filePath: string): Promise<{ ok: boolean; path?: string; error?: string }> {
  return new Promise((resolve) => {
    const normalized = path.resolve(String(filePath).trim())
    if (isBlockedAttachmentExtension(normalized)) {
      return resolve({
        ok: false,
        error: 'Por segurança, anexos executáveis ou scripts não podem ser abertos automaticamente.'
      })
    }
    if (!fs.existsSync(normalized)) {
      return resolve({ ok: false, error: 'Arquivo não encontrado no disco local.' })
    }

    const done = (err: any) => {
      // explorer.exe exits with a non-zero code after handing the file to its
      // associated app, so on Windows the exit code is not a failure signal.
      if (err && process.platform !== 'win32') {
        console.error('[momai-emails] Erro ao abrir arquivo no sistema:', err)
        return resolve({ ok: false, error: err?.message || String(err) })
      }
      return resolve({ ok: true, path: normalized })
    }

    // execFile (no shell) with an argument array: a file name can never be
    // interpreted as part of a command, unlike the previous string command.
    if (process.platform === 'win32') {
      execFile('explorer.exe', [normalized], done)
    } else if (process.platform === 'darwin') {
      execFile('open', ['--', normalized], done)
    } else {
      execFile('xdg-open', [normalized], done)
    }
  })
}

/**
 * Prompts the user with a native Windows SaveFileDialog (via PowerShell) to choose
 * where to save the attachment file. If confirmed, copies the file to the chosen path.
 */
function saveAttachmentWithDialog(sourceFilePath: string, suggestedName?: string): Promise<{ ok: boolean; savedPath?: string; cancelled?: boolean; error?: string }> {
  return new Promise((resolve) => {
    const normalized = path.resolve(String(sourceFilePath).trim())
    if (!fs.existsSync(normalized)) {
      return resolve({ ok: false, error: 'Arquivo fonte não encontrado no disco local.' })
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

      execFile('powershell.exe', args, { windowsHide: true }, (err: any, stdout: string, stderr: string) => {
        if (err) {
          console.error('[momai-emails] Erro no diálogo de salvar anexo:', err, stderr)
          return resolve({ ok: false, error: stderr || err?.message || 'Falha ao abrir diálogo de salvamento.' })
        }

        const out = String(stdout).trim()
        if (out.startsWith('SAVED:')) {
          const destPath = out.slice('SAVED:'.length).trim()
          return resolve({ ok: true, savedPath: destPath })
        } else if (out.includes('CANCELLED')) {
          return resolve({ ok: true, cancelled: true })
        }

        return resolve({ ok: false, error: out || 'Operação cancelada ou sem resposta.' })
      })
    } else {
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
        return resolve({ ok: true, savedPath: targetPath })
      } catch (copyErr: any) {
        return resolve({ ok: false, error: copyErr?.message || String(copyErr) })
      }
    }
  })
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
  setMessageReadStatus,
  setMessageStarredStatus,
  deleteMessage,
  moveMessage,
  ensureMailboxExists,
  downloadAttachmentToFile,
  openFileWithDefaultApp,
  saveAttachmentWithDialog,
  generatePdfThumbnail,
  generateDocumentThumbnail,
  getAttachmentsBaseDir,
  setAttachmentsBaseDir,
  setDiagnosticSink,
  logDiagnostic,
  setMailboxArrivalListener,
  getMessageCacheDir,
  invalidateMessageCache,
  pruneMessageCache,
  MESSAGE_CACHE_MAX_AGE_MS,
  mapGmailCategoryToUi,
  normalizeGmailCategory,
  resolveGmailCategories,
  applyGmailCategories,
  resolveGmailCategoriesForMessages,
  listCategoryMessages,
  getStartOfToday,
  countUnreadTodayInFolder,
  getUnreadWindowStart,
  countUnreadInWindowInFolder,
  withTimeout,
  findRuntimeScript,
  acquireMailboxLock,
  isMissingMailboxError,
  isRetryableFolderReadError,
  IMAP_LOCK_TIMEOUT_MS,
  IMAP_OPERATION_TIMEOUT_MS
}
