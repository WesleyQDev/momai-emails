// account-manager.ts
// Manages multi-account persistence, encryption, active account state, and new email monitoring
// Pure CommonJS + erasable TypeScript

'use strict'

const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { encryptForStorage, decryptFromStorageDetailed } = require('./secure-storage-bridge.ts')
const { PROVIDERS, detectProviderFromEmail } = require('./providers-data.ts')
const emailClient = require('./email-client.ts')
const connectionPolicy = require('./imap-connection-policy.ts')

const MAX_REMOTE_AVATAR_BYTES = 75_000
const AVATAR_FETCH_TIMEOUT_MS = 6_000
// Explicit empty value written to host storage when an avatar is removed so
// the legacy `avatar_<id>.txt` file can never be read back by mistake.
const AVATAR_TOMBSTONE = ''

let legacyMigrationLogged = false
let legacyFallbackLogged = false

function describeError(err: any): string {
  return err?.message || String(err)
}

function logDiag(message: string): void {
  try {
    if (typeof emailClient.logDiagnostic === 'function') {
      emailClient.logDiagnostic(message)
      return
    }
  } catch (sinkErr: any) {
    console.warn('[AccountManager] Diagnostic sink failed:', describeError(sinkErr))
  }
  console.log(`[momai-emails] ${message}`)
}

async function downloadAvatarDataUrl(
  url: string,
  fetchFn: typeof fetch
): Promise<string | null> {
  try {
    const res = await fetchFn(url, {
      headers: { 'User-Agent': 'MomAI-Emails/1.0' },
      signal: typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
        ? AbortSignal.timeout(AVATAR_FETCH_TIMEOUT_MS)
        : undefined
    } as any)
    if (!res || !res.ok) return null
    const rawType = String(res.headers?.get?.('content-type') || '').toLowerCase()
    const match = rawType.match(/^image\/(png|jpeg|jpg|webp|gif)/)
    if (!match) return null
    const subtype = match[1] === 'jpg' ? 'jpeg' : match[1]
    const buf = Buffer.from(await res.arrayBuffer())
    if (buf.length === 0 || buf.length > MAX_REMOTE_AVATAR_BYTES) return null
    return `data:image/${subtype};base64,${buf.toString('base64')}`
  } catch (err: any) {
    logDiag(`[AccountManager] Avatar download failed: ${describeError(err)}`)
    return null
  }
}

function appendAvatarSize(url: string, size: number): string {
  const sep = url.includes('?') ? '&' : '?'
  return `${url}${sep}s=${size}`
}

/**
 * Resolves the user's original public profile photo associated with an e-mail
 * address (Gravatar, Libravatar, or verified GitHub account/commit author for
 * that exact address) and returns a bounded base64 data URL ready for storage.
 */
async function fetchAccountAvatar(
  email: string,
  fetchImpl?: typeof fetch
): Promise<string | null> {
  const normalized = String(email || '').trim().toLowerCase()
  if (!normalized || !normalized.includes('@')) return null
  const fetchFn: typeof fetch | undefined =
    fetchImpl || (typeof fetch === 'function' ? fetch : undefined)
  if (!fetchFn) return null

  const md5 = crypto.createHash('md5').update(normalized).digest('hex')

  // 1. Gravatar (d=404 ensures we only accept a real user-uploaded photo)
  for (const size of [128, 80]) {
    const gravatar = await downloadAvatarDataUrl(
      `https://www.gravatar.com/avatar/${md5}?d=404&s=${size}`,
      fetchFn
    )
    if (gravatar) return gravatar
  }

  // 2. Libravatar
  for (const size of [128, 80]) {
    const libravatar = await downloadAvatarDataUrl(
      `https://seccdn.libravatar.org/avatar/${md5}?d=404&s=${size}`,
      fetchFn
    )
    if (libravatar) return libravatar
  }

  // 3. GitHub public user lookup by exact email
  try {
    const userRes = await fetchFn(
      `https://api.github.com/search/users?q=${encodeURIComponent(normalized)}+in:email&per_page=1`,
      {
        headers: {
          'User-Agent': 'MomAI-Emails/1.0',
          Accept: 'application/vnd.github+json'
        },
        signal: typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
          ? AbortSignal.timeout(AVATAR_FETCH_TIMEOUT_MS)
          : undefined
      } as any
    )
    if (userRes && userRes.ok) {
      const data: any = await userRes.json()
      const first = Array.isArray(data?.items) ? data.items[0] : null
      if (first && first.type !== 'Bot' && typeof first.avatar_url === 'string' && first.avatar_url) {
        for (const size of [128, 80]) {
          const img = await downloadAvatarDataUrl(appendAvatarSize(first.avatar_url, size), fetchFn)
          if (img) return img
        }
      }
    }
  } catch (err: any) {
    logDiag(`[AccountManager] GitHub avatar user lookup failed: ${describeError(err)}`)
  }

  // 4. GitHub commit author lookup by exact author email
  try {
    const commitRes = await fetchFn(
      `https://api.github.com/search/commits?q=author-email:${encodeURIComponent(normalized)}&per_page=1`,
      {
        headers: {
          'User-Agent': 'MomAI-Emails/1.0',
          Accept: 'application/vnd.github.cloak-preview+json'
        },
        signal: typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
          ? AbortSignal.timeout(AVATAR_FETCH_TIMEOUT_MS)
          : undefined
      } as any
    )
    if (commitRes && commitRes.ok) {
      const data: any = await commitRes.json()
      const first = Array.isArray(data?.items) ? data.items[0] : null
      const authorEmail = String(first?.commit?.author?.email || '').trim().toLowerCase()
      const committerEmail = String(first?.commit?.committer?.email || '').trim().toLowerCase()
      const avatarUrl = first?.author?.avatar_url
      if (
        first?.author?.type !== 'Bot' &&
        typeof avatarUrl === 'string' &&
        avatarUrl &&
        (authorEmail === normalized || committerEmail === normalized)
      ) {
        for (const size of [128, 80]) {
          const img = await downloadAvatarDataUrl(appendAvatarSize(avatarUrl, size), fetchFn)
          if (img) return img
        }
      }
    }
  } catch (err: any) {
    logDiag(`[AccountManager] GitHub avatar commit lookup failed: ${describeError(err)}`)
  }

  return null
}

class AccountManager {
  private storageDir: string
  private accountsFile: string
  private notifyPrefsFile: string
  private rememberedPasswordsFile: string
  private injectedStorage: {
    get?: (key: string) => Promise<any>
    set?: (key: string, value: any) => Promise<void>
    delete?: (key: string) => Promise<void>
  } | null = null
  private avatarFetcher: ((email: string) => Promise<string | null>) | null = null
  private accounts: Map<string, any> = new Map()
  private avatars: Map<string, string> = new Map()
  // Passwords the user opted to remember on the connection screen, keyed by
  // normalized e-mail. Kept apart from `accounts` so they survive a disconnect.
  private rememberedPasswords: Map<string, string> = new Map()
  private autoAvatarAttempted: Set<string> = new Set()
  private removedAvatars: Set<string> = new Set()
  private activeAccountId: string | null = null
  private pollInterval: any = null
  private immediateCheckTimer: any = null
  private initialLoadPromise: Promise<boolean> | null = null
  private accountsLoaded = false
  private accountsLoadError: string | null = null
  private lastSeenUids: Map<string, number> = new Map()
  private seenUids: Map<string, Set<number>> = new Map()
  private unreadCounts: Map<string, number> = new Map()
  private isChecking = false
  private quotaCooldownUntil: Map<string, number> = new Map()
  private quotaFailures: Map<string, number> = new Map()
  private lastQuotaLogAt: Map<string, number> = new Map()
  private suppressedQuotaWarnings: Map<string, number> = new Map()
  private lastNetworkLogAt: Map<string, number> = new Map()
  private suppressedNetworkWarnings: Map<string, number> = new Map()
  private onNewEmailCallback?: (event: { accountId: string; email: any; totalUnread: number }) => void

  constructor(storageDir?: string, deps?: {
    storage?: {
      get?: (key: string) => Promise<any>
      set?: (key: string, value: any) => Promise<void>
      delete?: (key: string) => Promise<void>
    }
    avatarFetcher?: ((email: string) => Promise<string | null>) | null
  }) {
    const defaultDataDir = process.env.MOMAI_NODE_CORE_DATA_DIR || process.env.MOMAI_DATA_DIR || path.join(process.cwd(), 'data')
    // MOMAI_EXTENSION_STORAGE_DIR is mode-scoped (Symlink vs Testar Loja), so
    // accounts and preferences never leak across environments.
    this.storageDir =
      storageDir ||
      process.env.MOMAI_EXTENSION_STORAGE_DIR ||
      path.join(defaultDataDir, 'extensions', 'momai-emails')
    this.accountsFile = path.join(this.storageDir, 'accounts.json.enc')
    this.notifyPrefsFile = path.join(this.storageDir, 'notify-prefs.json')
    this.rememberedPasswordsFile = path.join(this.storageDir, 'remembered-passwords.json.enc')
    if (deps && deps.storage) this.injectedStorage = deps.storage
    if (deps && 'avatarFetcher' in deps) {
      this.avatarFetcher = deps.avatarFetcher ?? null
    } else if (!process.env.VITEST) {
      this.avatarFetcher = (email: string) => fetchAccountAvatar(email)
    }
    if (typeof emailClient.setMailboxArrivalListener === 'function') {
      emailClient.setMailboxArrivalListener(() => {
        this.scheduleImmediateCheck()
      })
    }
    fs.mkdirSync(this.storageDir, { recursive: true })
  }

  private useHostStorage(): boolean {
    return !!(
      this.injectedStorage &&
      typeof this.injectedStorage.get === 'function' &&
      typeof this.injectedStorage.set === 'function'
    )
  }

  /**
   * Removes a legacy file after its data was migrated into host storage. If
   * removal fails the file is overwritten with an empty tombstone so a later
   * boot can never import stale accounts/passwords/preferences again.
   */
  private removeLegacyFile(legacyFile: string, label: string): boolean {
    try {
      if (!fs.existsSync(legacyFile)) return true
      try {
        fs.rmSync(legacyFile, { force: true })
      } catch (rmErr: any) {
        try {
          fs.writeFileSync(legacyFile, '', 'utf8')
        } catch (tombstoneErr: any) {
          logDiag(
            `[AccountManager] Failed to remove or tombstone legacy "${label}" file: ${describeError(rmErr)}; tombstone failed: ${describeError(tombstoneErr)}`
          )
          return false
        }
      }
      return true
    } catch (err: any) {
      logDiag(`[AccountManager] Failed to inspect legacy "${label}" file: ${describeError(err)}`)
      return false
    }
  }

  private async readStoredText(key: string, legacyFile: string): Promise<string | null> {
    if (this.useHostStorage()) {
      let stored: any
      try {
        stored = await this.injectedStorage!.get!(key)
      } catch (err: any) {
        // Storage failure is not "no data": surface it so loaders can refuse
        // to mark the account cache as loaded instead of showing zero accounts.
        logDiag(`[AccountManager] Host storage read failed for "${key}": ${describeError(err)}`)
        throw err
      }
      if (stored !== null && stored !== undefined) {
        // Host storage is authoritative; clean up any legacy file left behind
        // by older versions that imported without deleting it.
        this.removeLegacyFile(legacyFile, key)
        if (typeof stored === 'string') return stored.length > 0 ? stored : null
        return JSON.stringify(stored)
      }
      try {
        if (!fs.existsSync(legacyFile)) return null
        const raw = fs.readFileSync(legacyFile, 'utf8')
        if (!raw || !raw.trim()) {
          this.removeLegacyFile(legacyFile, key)
          return null
        }
        try {
          await this.injectedStorage!.set!(key, raw)
          this.removeLegacyFile(legacyFile, key)
        } catch (migrationErr: any) {
          logDiag(
            `[AccountManager] Failed to migrate legacy "${key}" into host storage: ${describeError(migrationErr)}`
          )
        }
        return raw
      } catch (readErr: any) {
        logDiag(`[AccountManager] Failed to read legacy "${key}" file: ${describeError(readErr)}`)
        throw readErr
      }
    }
    return null
  }

  private async writeStoredText(key: string, value: string, legacyFile: string): Promise<void> {
    if (this.useHostStorage()) {
      await this.injectedStorage!.set!(key, value)
      return
    }
    fs.writeFileSync(legacyFile, value, 'utf8')
  }

  private async readStoredJson(key: string, legacyFile: string): Promise<any | null> {
    if (this.useHostStorage()) {
      let stored: any
      try {
        stored = await this.injectedStorage!.get!(key)
      } catch (err: any) {
        logDiag(`[AccountManager] Host storage read failed for "${key}": ${describeError(err)}`)
        throw err
      }
      if (stored !== null && stored !== undefined) {
        this.removeLegacyFile(legacyFile, key)
        return stored
      }
      try {
        if (!fs.existsSync(legacyFile)) return null
        const raw = fs.readFileSync(legacyFile, 'utf8')
        if (!raw || !raw.trim()) {
          this.removeLegacyFile(legacyFile, key)
          return null
        }
        const parsed = JSON.parse(raw)
        try {
          await this.injectedStorage!.set!(key, parsed)
          this.removeLegacyFile(legacyFile, key)
        } catch (migrationErr: any) {
          logDiag(
            `[AccountManager] Failed to migrate legacy "${key}" into host storage: ${describeError(migrationErr)}`
          )
        }
        return parsed
      } catch (readErr: any) {
        logDiag(`[AccountManager] Failed to import legacy "${key}" JSON: ${describeError(readErr)}`)
        throw readErr
      }
    }
    return null
  }

  private async writeStoredJson(key: string, value: any, legacyFile: string): Promise<void> {
    if (this.useHostStorage()) {
      await this.injectedStorage!.set!(key, value)
      return
    }
    fs.writeFileSync(legacyFile, JSON.stringify(value), 'utf8')
  }

  private async migrateLegacyEncryption(
    key: string,
    legacyFile: string,
    detail: { plain: string | null; legacy: boolean; migratedCiphertext: string | null }
  ): Promise<void> {
    if (!detail.legacy || detail.plain === null) return
    if (!detail.migratedCiphertext) {
      if (!legacyFallbackLogged) {
        legacyFallbackLogged = true
        logDiag(
          '[AccountManager] Legacy aes: credentials were read in fallback mode because the OS keychain is unavailable. The aes: format is deprecated and will be removed in a future release.'
        )
      }
      return
    }
    try {
      await this.writeStoredText(key, detail.migratedCiphertext, legacyFile)
      if (this.useHostStorage()) this.removeLegacyFile(legacyFile, key)
      if (!legacyMigrationLogged) {
        legacyMigrationLogged = true
        logDiag(
          '[AccountManager] Legacy aes: credentials were migrated to the OS keychain. The aes: format is deprecated and will be removed in a future release.'
        )
      }
    } catch (err: any) {
      // The plaintext we already decrypted remains usable for this session;
      // migration will be retried on the next load.
      logDiag(
        `[AccountManager] Failed to migrate legacy "${key}" credentials to the OS keychain: ${describeError(err)}`
      )
    }
  }

  public setOnNewEmail(callback: (event: { accountId: string; email: any; totalUnread: number }) => void) {
    this.onNewEmailCallback = callback
  }

  public getTotalUnreadCount(): number {
    let total = 0
    for (const count of this.unreadCounts.values()) {
      total += count
    }
    return total
  }

  public async getNotificationPrefs(): Promise<{
    primaryOnly: boolean
    notificationsEnabled: boolean
    notificationsAudioEnabled: boolean
    unreadWindowHours: 24 | 48
  }> {
    if (this.useHostStorage()) {
      try {
        const stored = await this.readStoredJson('notify-prefs', this.notifyPrefsFile)
        if (stored && typeof stored === 'object') {
          return {
            primaryOnly: typeof stored.primaryOnly === 'boolean' ? stored.primaryOnly : true,
            notificationsEnabled:
              typeof stored.notificationsEnabled === 'boolean' ? stored.notificationsEnabled : true,
            notificationsAudioEnabled:
              typeof stored.notificationsAudioEnabled === 'boolean' ? stored.notificationsAudioEnabled : true,
            unreadWindowHours: stored.unreadWindowHours === 24 ? 24 : 48
          }
        }
      } catch (err: any) {
        logDiag(`[AccountManager] Failed to read notification prefs from host storage: ${describeError(err)}`)
      }
      return { primaryOnly: true, notificationsEnabled: true, notificationsAudioEnabled: true, unreadWindowHours: 48 }
    }
    try {
      if (fs.existsSync(this.notifyPrefsFile)) {
        const parsed = JSON.parse(fs.readFileSync(this.notifyPrefsFile, 'utf8')) || {}
        return {
          primaryOnly: typeof parsed.primaryOnly === 'boolean' ? parsed.primaryOnly : true,
          notificationsEnabled:
            typeof parsed.notificationsEnabled === 'boolean' ? parsed.notificationsEnabled : true,
          notificationsAudioEnabled:
            typeof parsed.notificationsAudioEnabled === 'boolean' ? parsed.notificationsAudioEnabled : true,
          unreadWindowHours: parsed.unreadWindowHours === 24 ? 24 : 48
        }
      }
    } catch (err: any) {
      logDiag(`[AccountManager] Failed to read notification prefs: ${describeError(err)}`)
    }
    return { primaryOnly: true, notificationsEnabled: true, notificationsAudioEnabled: true, unreadWindowHours: 48 }
  }

  public async setNotificationPrefs(prefs: {
    primaryOnly?: boolean
    notificationsEnabled?: boolean
    notificationsAudioEnabled?: boolean
    unreadWindowHours?: number
  }): Promise<{
    primaryOnly: boolean
    notificationsEnabled: boolean
    notificationsAudioEnabled: boolean
    unreadWindowHours: 24 | 48
  }> {
    const current = await this.getNotificationPrefs()
    const next = {
      primaryOnly: typeof prefs.primaryOnly === 'boolean' ? prefs.primaryOnly : current.primaryOnly,
      notificationsEnabled:
        typeof prefs.notificationsEnabled === 'boolean' ? prefs.notificationsEnabled : current.notificationsEnabled,
      notificationsAudioEnabled:
        typeof prefs.notificationsAudioEnabled === 'boolean'
          ? prefs.notificationsAudioEnabled
          : current.notificationsAudioEnabled,
      unreadWindowHours: (prefs.unreadWindowHours === 24 ? 24 : prefs.unreadWindowHours === 48 ? 48 : current.unreadWindowHours) as 24 | 48
    }
    try {
      await this.writeStoredJson('notify-prefs', next, this.notifyPrefsFile)
    } catch (err: any) {
      logDiag(`[AccountManager] Failed to persist notification prefs: ${describeError(err)}`)
      throw new Error(`Não foi possível salvar as preferências de notificação: ${describeError(err)}`)
    }
    return next
  }

  private avatarStorageKey(accountId: string): string {
    return `avatar_${accountId}`
  }

  private isSupportedAvatar(value: unknown): value is string {
    if (typeof value !== 'string') return false
    if (!/^data:image\/(png|jpeg|jpg|webp|gif);base64,/.test(value)) return false
    // Keep thumbnails well under the 1 MB host storage limit per key.
    if (value.length > 400_000) return false
    return true
  }

  /**
   * Account ids reach the avatar paths from tool args, so they must never be
   * trusted as path fragments: only a single safe segment is accepted (no
   * separators, no traversal, no leading dot). Generated ids look like
   * `acc_<hex>`, which this covers without changing their storage keys.
   */
  private sanitizeAvatarAccountId(accountId: unknown): string | null {
    if (typeof accountId !== 'string') return null
    const id = accountId.trim()
    if (!id || id.length > 128) return null
    if (!/^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/.test(id)) return null
    return id
  }

  /**
   * Defence in depth for the legacy avatar file: resolve it and require the
   * result to stay directly inside the storage directory.
   */
  private legacyAvatarFilePath(safeAccountId: string): string | null {
    const storageDir = path.resolve(this.storageDir)
    const file = path.resolve(storageDir, `avatar_${safeAccountId}.txt`)
    if (path.dirname(file) !== storageDir) return null
    return file
  }

  /**
   * Avatar reads/writes must target an existing account. Before the first
   * account load finishes, the in-memory map is not authoritative yet (boot
   * and tests seed avatars ahead of registration), so the check only applies
   * once accounts have been loaded.
   */
  private isKnownAvatarAccount(safeAccountId: string): boolean {
    if (!this.accountsLoaded) return true
    return this.accounts.has(safeAccountId)
  }

  private removeLegacyAvatarFile(safeAccountId: string): void {
    const legacyFile = this.legacyAvatarFilePath(safeAccountId)
    if (legacyFile) this.removeLegacyFile(legacyFile, `avatar_${safeAccountId}`)
  }

  private async readStoredAvatar(accountId: string): Promise<string | null> {
    const safeId = this.sanitizeAvatarAccountId(accountId)
    if (!safeId || !this.isKnownAvatarAccount(safeId)) return null
    if (this.avatars.has(safeId)) {
      return this.avatars.get(safeId)!
    }
    if (this.useHostStorage()) {
      let stored: any
      try {
        stored = await this.injectedStorage!.get!(this.avatarStorageKey(safeId))
      } catch (err: any) {
        logDiag(`[AccountManager] Failed to read avatar for "${safeId}" from host storage: ${describeError(err)}`)
        return null
      }
      if (stored !== null && stored !== undefined) {
        // Explicit tombstone (or corrupt value) suppresses any legacy file so
        // a removed avatar cannot be resurrected after a storage reset.
        this.removeLegacyAvatarFile(safeId)
        if (this.isSupportedAvatar(stored)) {
          this.avatars.set(safeId, stored)
          return stored
        }
        return null
      }
      try {
        const legacyFile = this.legacyAvatarFilePath(safeId)
        if (!legacyFile || !fs.existsSync(legacyFile)) return null
        const raw = fs.readFileSync(legacyFile, 'utf8')
        if (!this.isSupportedAvatar(raw)) {
          this.removeLegacyAvatarFile(safeId)
          return null
        }
        try {
          await this.injectedStorage!.set!(this.avatarStorageKey(safeId), raw)
          this.removeLegacyAvatarFile(safeId)
        } catch (migrationErr: any) {
          logDiag(
            `[AccountManager] Failed to migrate legacy avatar for "${safeId}": ${describeError(migrationErr)}`
          )
        }
        this.avatars.set(safeId, raw)
        return raw
      } catch (err: any) {
        logDiag(`[AccountManager] Failed to import legacy avatar for "${safeId}": ${describeError(err)}`)
        return null
      }
    }
    try {
      const legacyFile = this.legacyAvatarFilePath(safeId)
      if (legacyFile && fs.existsSync(legacyFile)) {
        const raw = fs.readFileSync(legacyFile, 'utf8')
        if (this.isSupportedAvatar(raw)) {
          this.avatars.set(safeId, raw)
          return raw
        }
      }
    } catch (err: any) {
      logDiag(`[AccountManager] Failed to read legacy avatar for "${safeId}": ${describeError(err)}`)
    }
    return null
  }

  public async getAvatar(accountId: string, emailHint?: string): Promise<string | null> {
    const safeId = this.sanitizeAvatarAccountId(accountId)
    if (!safeId) return null
    const existing = await this.readStoredAvatar(safeId)
    if (existing) return existing

    if (
      this.avatarFetcher &&
      !this.removedAvatars.has(safeId) &&
      !this.autoAvatarAttempted.has(safeId)
    ) {
      if (this.accounts.size === 0 && !emailHint) {
        try {
          await this.loadAccounts()
        } catch (err: any) {
          logDiag(`[AccountManager] Failed to load accounts for avatar resolution: ${describeError(err)}`)
        }
      }
      const email = String(emailHint || this.accounts.get(safeId)?.email || '').trim()
      if (email) {
        this.autoAvatarAttempted.add(safeId)
        try {
          const resolved = await this.avatarFetcher(email)
          if (resolved && this.isSupportedAvatar(resolved)) {
            await this.setAvatar(safeId, resolved)
            return resolved
          }
        } catch (err: any) {
          logDiag(`[AccountManager] Avatar resolution failed: ${describeError(err)}`)
        }
      }
    }
    return null
  }

  public async setAvatar(accountId: string, dataUrl: string): Promise<boolean> {
    const safeId = this.sanitizeAvatarAccountId(accountId)
    if (!safeId || !this.isKnownAvatarAccount(safeId) || !this.isSupportedAvatar(dataUrl)) return false
    try {
      if (this.useHostStorage()) {
        await this.injectedStorage!.set!(this.avatarStorageKey(safeId), dataUrl)
        this.removeLegacyAvatarFile(safeId)
      } else {
        const legacyFile = this.legacyAvatarFilePath(safeId)
        if (!legacyFile) return false
        fs.writeFileSync(legacyFile, dataUrl, 'utf8')
      }
      this.avatars.set(safeId, dataUrl)
      this.removedAvatars.delete(safeId)
      return true
    } catch (err: any) {
      logDiag(`[AccountManager] Failed to save avatar for "${safeId}": ${describeError(err)}`)
      return false
    }
  }

  public async removeAvatar(accountId: string): Promise<boolean> {
    const safeId = this.sanitizeAvatarAccountId(accountId)
    if (!safeId || !this.isKnownAvatarAccount(safeId)) return false
    try {
      if (this.useHostStorage()) {
        // Write an explicit tombstone instead of deleting the key: a deleted
        // key would let readStoredAvatar fall back to the legacy file.
        await this.injectedStorage!.set!(this.avatarStorageKey(safeId), AVATAR_TOMBSTONE)
        this.removeLegacyAvatarFile(safeId)
      } else {
        const legacyFile = this.legacyAvatarFilePath(safeId)
        if (!legacyFile) return false
        if (fs.existsSync(legacyFile)) fs.rmSync(legacyFile, { force: true })
      }
      this.avatars.delete(safeId)
      this.removedAvatars.add(safeId)
      return true
    } catch (err: any) {
      logDiag(`[AccountManager] Failed to remove avatar for "${safeId}": ${describeError(err)}`)
      return false
    }
  }

  private resolveRememberedPasswordKey(idOrEmail?: string): string | null {
    const value = String(idOrEmail || '').trim()
    if (!value) return null
    const account = this.accounts.get(value)
    if (account?.email) return String(account.email).trim().toLowerCase()
    if (value.includes('@')) return value.toLowerCase()
    return null
  }

  /**
   * Password saved for the connection form autofill. Stored encrypted through
   * the host keychain, never in plain text and never in localStorage.
   */
  public getRememberedPassword(idOrEmail?: string): string | null {
    const key = this.resolveRememberedPasswordKey(idOrEmail)
    if (!key) return null
    return this.rememberedPasswords.get(key) || null
  }

  public async rememberPassword(idOrEmail: string, password: string): Promise<boolean> {
    const loaded = await this.ensureAccountsLoaded()
    if (!loaded) {
      logDiag('[AccountManager] Cannot remember password before account storage finishes loading')
      return false
    }
    const key = this.resolveRememberedPasswordKey(idOrEmail)
    if (!key || typeof password !== 'string' || !password) return false
    const candidate = new Map(this.rememberedPasswords)
    candidate.set(key, password)
    const persisted = await this.writeRememberedPasswords(candidate)
    if (!persisted) return false
    this.rememberedPasswords.set(key, password)
    return true
  }

  public async forgetRememberedPassword(idOrEmail: string): Promise<boolean> {
    const loaded = await this.ensureAccountsLoaded()
    if (!loaded) {
      logDiag('[AccountManager] Cannot forget password before account storage finishes loading')
      return false
    }
    const key = this.resolveRememberedPasswordKey(idOrEmail)
    if (!key) return true
    if (!this.rememberedPasswords.has(key)) return true
    const candidate = new Map(this.rememberedPasswords)
    candidate.delete(key)
    const persisted = await this.writeRememberedPasswords(candidate)
    if (!persisted) return false
    this.rememberedPasswords.delete(key)
    return true
  }

  private async writeRememberedPasswords(map: Map<string, string>): Promise<boolean> {
    try {
      const plain = JSON.stringify(Object.fromEntries(map))
      const encrypted = await encryptForStorage(plain)
      if (!encrypted) {
        logDiag(
          '[AccountManager] Secure storage unavailable; remembered passwords are kept for this session only and will not be persisted'
        )
        return false
      }
      await this.writeStoredText('remembered-passwords', encrypted, this.rememberedPasswordsFile)
      if (this.useHostStorage()) {
        this.removeLegacyFile(this.rememberedPasswordsFile, 'remembered-passwords')
      }
      return true
    } catch (err: any) {
      logDiag(`[AccountManager] Failed to save remembered passwords: ${describeError(err)}`)
      return false
    }
  }

  private async saveRememberedPasswords(): Promise<boolean> {
    return this.writeRememberedPasswords(this.rememberedPasswords)
  }

  public async loadRememberedPasswords(maxRetries: number = 2): Promise<void> {
    try {
      const rawEnc = await this.readStoredText('remembered-passwords', this.rememberedPasswordsFile)
      if (!rawEnc || !rawEnc.trim()) return
      let detail = await decryptFromStorageDetailed(rawEnc)
      if (!detail.plain && maxRetries > 0) {
        await new Promise((resolve) => setTimeout(resolve, 1500))
        detail = await decryptFromStorageDetailed(rawEnc)
      }
      if (!detail.plain) {
        logDiag('[AccountManager] Could not decrypt remembered passwords (secure storage unavailable?)')
        return
      }
      await this.migrateLegacyEncryption('remembered-passwords', this.rememberedPasswordsFile, detail)
      const parsed = JSON.parse(detail.plain)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
      this.rememberedPasswords.clear()
      for (const [email, password] of Object.entries(parsed)) {
        if (typeof password === 'string' && password) {
          this.rememberedPasswords.set(String(email).trim().toLowerCase(), password)
        }
      }
    } catch (err: any) {
      logDiag(`[AccountManager] Failed to load remembered passwords: ${describeError(err)}`)
    }
  }

  public isAccountsLoaded(): boolean {
    return this.accountsLoaded
  }

  public getAccountsLoadError(): string | null {
    return this.accountsLoadError
  }

  /**
   * Loads accounts (and remembered passwords) once per boot, coalescing
   * concurrent callers. Returns false and keeps `accountsLoaded` false when the
   * stored data could not be read/decrypted, so mutators never overwrite real
   * persisted accounts with an empty in-memory map during a boot failure.
   */
  public async ensureAccountsLoaded(): Promise<boolean> {
    if (this.accountsLoaded) return true
    if (this.initialLoadPromise) return this.initialLoadPromise
    const promise = (async () => {
      try {
        const loaded = await this.loadAccounts()
        if (!loaded) {
          this.accountsLoaded = false
          return false
        }
        await this.loadRememberedPasswords()
        this.accountsLoaded = true
        this.accountsLoadError = null
        return true
      } catch (err: any) {
        this.accountsLoaded = false
        if (!this.accountsLoadError) {
          this.accountsLoadError = `Falha ao carregar contas: ${describeError(err)}`
        }
        logDiag(`[AccountManager] Failed to initialize account storage: ${describeError(err)}`)
        return false
      } finally {
        this.initialLoadPromise = null
      }
    })()
    this.initialLoadPromise = promise
    return promise
  }

  public async initialize(): Promise<void> {
    await this.ensureAccountsLoaded()
    this.startBackgroundPoller()
    await this.primeInitialUids()
    // Disk cleanup runs after startup so a large cache never delays the worker.
    const pruneTimer = setTimeout(() => {
      try {
        const removed = emailClient.pruneMessageCache()
        if (removed > 0) {
          console.log(`[AccountManager] Pruned ${removed} expired message cache dir(s)`)
        }
      } catch (err: any) {
        console.warn('[AccountManager] Cache prune failed:', err?.message || err)
      }
    }, 5000)
    if (typeof pruneTimer.unref === 'function') pruneTimer.unref()
  }

  private isQuotaCoolingDown(accountId: string, now: number = Date.now()): boolean {
    const until = this.quotaCooldownUntil.get(accountId)
    if (!until) return false
    if (now >= until) {
      this.quotaCooldownUntil.delete(accountId)
      return false
    }
    return true
  }

  private noteQuotaSuccess(accountId: string): void {
    this.quotaFailures.delete(accountId)
    this.quotaCooldownUntil.delete(accountId)
    this.suppressedQuotaWarnings.delete(accountId)
  }

  private noteQuotaHit(accountId: string, email: string, now: number = Date.now()): void {
    const failures = (this.quotaFailures.get(accountId) || 0) + 1
    this.quotaFailures.set(accountId, failures)
    this.quotaCooldownUntil.set(accountId, now + connectionPolicy.computeQuotaCooldownMs(failures))
    const lastLogged = this.lastQuotaLogAt.get(accountId)
    if (connectionPolicy.shouldEmitLog(lastLogged, now, connectionPolicy.QUOTA_LOG_COOLDOWN_MS)) {
      const suppressed = this.suppressedQuotaWarnings.get(accountId) || 0
      const suffix = suppressed > 0 ? ` (${suppressed} similar warnings suppressed)` : ''
      console.log(`[AccountManager] IMAP connection limit reached for ${email}, backing off${suffix}`)
      this.lastQuotaLogAt.set(accountId, now)
      this.suppressedQuotaWarnings.delete(accountId)
    } else {
      this.suppressedQuotaWarnings.set(accountId, (this.suppressedQuotaWarnings.get(accountId) || 0) + 1)
    }
  }

  private noteNetworkBlip(accountId: string, email: string, detail: string, now: number = Date.now()): void {
    const lastLogged = this.lastNetworkLogAt.get(accountId)
    if (connectionPolicy.shouldEmitLog(lastLogged, now, connectionPolicy.NETWORK_LOG_COOLDOWN_MS)) {
      const suppressed = this.suppressedNetworkWarnings.get(accountId) || 0
      const suffix = suppressed > 0 ? ` (${suppressed} similar warnings suppressed)` : ''
      console.log(`[AccountManager] Network unreachable while checking ${email}: ${detail}${suffix}`)
      this.lastNetworkLogAt.set(accountId, now)
      this.suppressedNetworkWarnings.delete(accountId)
    } else {
      this.suppressedNetworkWarnings.set(accountId, (this.suppressedNetworkWarnings.get(accountId) || 0) + 1)
    }
  }

  private clearConnectionState(accountId: string): void {
    this.quotaCooldownUntil.delete(accountId)
    this.quotaFailures.delete(accountId)
    this.lastQuotaLogAt.delete(accountId)
    this.suppressedQuotaWarnings.delete(accountId)
    this.lastNetworkLogAt.delete(accountId)
    this.suppressedNetworkWarnings.delete(accountId)
  }

  public async primeAccount(accId: string, acc: any): Promise<void> {
    try {
      if (!this.seenUids.has(accId)) {
        this.seenUids.set(accId, new Set())
      }
      const accountSeen = this.seenUids.get(accId)!

      // 1. Read INBOX status (unseen count, total messages, uidNext).
      const status = await emailClient.getMailboxStatus(acc, 'INBOX')
      if (status.ok) {
        this.unreadCounts.set(accId, status.unseen || 0)
      } else if (connectionPolicy.classifyImapError(status.error || '') === 'quota') {
        this.noteQuotaHit(accId, acc.email)
      }

      const hasValidUidNext = status.ok && typeof status.uidNext === 'number' && status.uidNext > 1
      let validUids: number[] = []
      let hadConnectivityIssue = !status.ok
      if (!hasValidUidNext) {
        try {
          // 2. Fallback: fetch recent messages only when STATUS did not provide uidNext.
          const res = await emailClient.fetchMessages(acc, 'INBOX', 50, false)
          const messages = Array.isArray(res) ? res : (res?.messages || [])
          validUids = messages.map((m: any) => m.uid || 0).filter((u: number) => u > 0)
          for (const u of validUids) {
            accountSeen.add(u)
          }
        } catch (fetchErr: any) {
          hadConnectivityIssue = true
          const kind = connectionPolicy.classifyImapError(fetchErr)
          const detail = fetchErr?.message || String(fetchErr)
          if (kind === 'quota') {
            this.noteQuotaHit(accId, acc.email)
          } else if (kind === 'network') {
            this.noteNetworkBlip(accId, acc.email, detail)
          } else {
            console.warn(`[AccountManager] Prime fetch warning for ${acc.email}:`, detail)
          }
        }
      }

      // 3. Resolve the UID baseline:
      // Per RFC 3501, uidNext is strictly greater than any existing UID.
      let latestUid = 0
      if (hasValidUidNext) {
        latestUid = status.uidNext - 1
      } else if (validUids.length > 0) {
        latestUid = Math.max(...validUids)
      }

      if (!hadConnectivityIssue) this.noteQuotaSuccess(accId)

      this.lastSeenUids.set(accId, latestUid)
      console.log(`[AccountManager] Primed account ${acc.email}. lastSeenUid: ${latestUid}, unseen: ${status.unseen || 0}`)
    } catch (err: any) {
      this.lastSeenUids.set(accId, 0)
      const kind = connectionPolicy.classifyImapError(err)
      const detail = err?.message || String(err)
      if (kind === 'quota') {
        this.noteQuotaHit(accId, acc.email)
      } else if (kind === 'network') {
        this.noteNetworkBlip(accId, acc.email, detail)
      } else {
        console.warn(`[AccountManager] Prime failed for ${acc.email}:`, detail)
      }
    }
  }

  private async primeInitialUids(): Promise<void> {
    for (const [accId, acc] of this.accounts.entries()) {
      await this.primeAccount(accId, acc)
    }
  }

  private applyLoadedAccounts(list: any[]): void {
    this.accounts.clear()
    for (const acc of list) {
      this.accounts.set(acc.id, acc)
      if (acc.active && !this.activeAccountId) {
        this.activeAccountId = acc.id
      }
    }
    if (!this.activeAccountId && this.accounts.size > 0) {
      this.activeAccountId = Array.from(this.accounts.keys())[0]
    }
  }

  /**
   * Loads persisted accounts. Returns true only when storage was actually read
   * (or confirmed empty); decryption/parse/storage failures return false so
   * callers never treat a failed boot as "zero accounts".
   */
  public async loadAccounts(maxRetries: number = 2): Promise<boolean> {
    if (this.useHostStorage()) {
      try {
        const rawEnc = await this.readStoredText('accounts', this.accountsFile)
        if (!rawEnc || !rawEnc.trim()) {
          this.accountsLoadError = null
          return true
        }

        let detail = await decryptFromStorageDetailed(rawEnc)
        if (!detail.plain && maxRetries > 0) {
          // Retry with a delay in case IPC was congested during host bootstrap
          await new Promise((resolve) => setTimeout(resolve, 1500))
          detail = await decryptFromStorageDetailed(rawEnc)
        }
        if (!detail.plain) {
          const message = 'Não foi possível descriptografar as contas armazenadas (armazenamento seguro indisponível).'
          this.accountsLoadError = message
          logDiag('[AccountManager] Could not decrypt accounts (secure storage unavailable?)')
          return false
        }
        await this.migrateLegacyEncryption('accounts', this.accountsFile, detail)

        const list: any[] = JSON.parse(detail.plain)
        if (!Array.isArray(list)) throw new Error('Formato de contas inválido')
        this.applyLoadedAccounts(list)
        this.accountsLoadError = null
        return true
      } catch (err: any) {
        this.accountsLoadError = `Falha ao carregar contas: ${describeError(err)}`
        logDiag(`[AccountManager] Failed to load accounts: ${describeError(err)}`)
        return false
      }
    }
    try {
      if (!fs.existsSync(this.accountsFile)) {
        this.accountsLoadError = null
        return true
      }
      const rawEnc = fs.readFileSync(this.accountsFile, 'utf8')
      if (!rawEnc || !rawEnc.trim()) {
        this.accountsLoadError = null
        return true
      }

      let detail = await decryptFromStorageDetailed(rawEnc)
      if (!detail.plain && maxRetries > 0) {
        await new Promise((resolve) => setTimeout(resolve, 1500))
        detail = await decryptFromStorageDetailed(rawEnc)
      }
      if (!detail.plain) {
        const message = 'Não foi possível descriptografar as contas armazenadas (armazenamento seguro indisponível).'
        this.accountsLoadError = message
        logDiag('[AccountManager] Could not decrypt accounts (secure storage unavailable?)')
        return false
      }
      await this.migrateLegacyEncryption('accounts', this.accountsFile, detail)

      const list: any[] = JSON.parse(detail.plain)
      if (!Array.isArray(list)) throw new Error('Formato de contas inválido')
      this.applyLoadedAccounts(list)
      this.accountsLoadError = null
      return true
    } catch (err: any) {
      this.accountsLoadError = `Falha ao carregar contas: ${describeError(err)}`
      logDiag(`[AccountManager] Failed to load accounts: ${describeError(err)}`)
      return false
    }
  }

  private async writeAccountsList(list: any[]): Promise<boolean> {
    try {
      const plain = JSON.stringify(list, null, 2)
      const encrypted = await encryptForStorage(plain)
      if (!encrypted) {
        // No OS keychain available: never write reversible "encryption".
        // Accounts stay usable in memory for this session only.
        logDiag(
          '[AccountManager] Secure storage unavailable; accounts are kept for this session only and will not be persisted'
        )
        return false
      }
      await this.writeStoredText('accounts', encrypted, this.accountsFile)
      if (this.useHostStorage()) this.removeLegacyFile(this.accountsFile, 'accounts')
      return true
    } catch (err: any) {
      logDiag(`[AccountManager] Failed to save accounts: ${describeError(err)}`)
      throw err
    }
  }

  public async saveAccounts(): Promise<boolean> {
    return this.writeAccountsList(Array.from(this.accounts.values()))
  }

  public getPublicAccounts(): any[] {
    return Array.from(this.accounts.values()).map((acc) => {
      const { password, ...rest } = acc
      const avatar = this.avatars.get(acc.id)
      return {
        ...rest,
        ...(avatar ? { avatar } : {}),
        active: acc.id === this.activeAccountId
      }
    })
  }

  /**
   * Resolves the account for a tool call. Accepts an account id or e-mail
   * address (both are documented in the tool contract). An explicit value
   * that matches nothing is an error (null): silently falling back to the
   * active account could send, move or delete a message on the wrong account.
   */
  public getAccountForTool(idOrEmail?: string): any | null {
    if (idOrEmail) {
      if (this.accounts.has(idOrEmail)) return this.accounts.get(idOrEmail)!
      const wanted = String(idOrEmail).trim().toLowerCase()
      for (const account of this.accounts.values()) {
        if (String(account.email || '').trim().toLowerCase() === wanted) return account
      }
      return null
    }
    return this.getAccount()
  }

  public getAccount(id?: string): any | null {
    if (id && this.accounts.has(id)) {
      return this.accounts.get(id)!
    }
    if (this.activeAccountId && this.accounts.has(this.activeAccountId)) {
      return this.accounts.get(this.activeAccountId)!
    }
    if (this.accounts.size > 0) {
      return Array.from(this.accounts.values())[0]
    }
    return null
  }

  public async setActiveAccount(id: string): Promise<boolean> {
    const loaded = await this.ensureAccountsLoaded()
    if (!loaded) {
      logDiag('[AccountManager] Cannot change active account before account storage finishes loading')
      return false
    }
    if (!this.accounts.has(id)) return false
    const nextList = Array.from(this.accounts.values()).map((acc) => ({
      ...acc,
      active: acc.id === id
    }))
    let persisted = false
    try {
      persisted = await this.writeAccountsList(nextList)
    } catch (err: any) {
      return false
    }
    if (!persisted) return false
    this.activeAccountId = id
    for (const [accId, acc] of this.accounts.entries()) {
      acc.active = accId === id
    }
    return true
  }

  public async addOrUpdateAccount(data: {
    id?: string
    name?: string
    email: string
    password: string
    provider?: string
    rememberPassword?: boolean
    allowPrivateHost?: boolean
    imap?: { host?: string; port?: number; secure?: boolean; user?: string }
    smtp?: { host?: string; port?: number; secure?: boolean; requireTLS?: boolean; user?: string }
  }): Promise<{ ok: boolean; account?: any; error?: string; persisted?: boolean; warning?: string }> {
    // Wait for the persisted account list before mutating/overwriting it.
    const loaded = await this.ensureAccountsLoaded()
    if (!loaded) {
      return {
        ok: false,
        error: this.accountsLoadError || 'Não foi possível carregar as contas armazenadas.',
        persisted: false
      }
    }

    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return { ok: false, error: 'Dados da conta inválidos.', persisted: false }
    }
    if (typeof data.email !== 'string' || !data.email.trim() || !data.email.includes('@')) {
      return { ok: false, error: 'Informe um endereço de e-mail válido.', persisted: false }
    }
    if (typeof data.password !== 'string' || !data.password.replace(/\s+/g, '')) {
      return { ok: false, error: 'Informe a senha ou senha de aplicativo da conta.', persisted: false }
    }
    if (data.provider !== undefined && typeof data.provider !== 'string') {
      return { ok: false, error: 'Provedor inválido.', persisted: false }
    }
    const validateOverride = (value: any, label: string): string | null => {
      if (value === undefined || value === null) return null
      if (typeof value !== 'object' || Array.isArray(value)) return `Configuração ${label} inválida.`
      if (value.host !== undefined && typeof value.host !== 'string') return `Host ${label} deve ser texto.`
      if (value.port !== undefined && (typeof value.port !== 'number' || !Number.isInteger(value.port) || value.port < 1 || value.port > 65535)) {
        return `Porta ${label} inválida: use um número inteiro entre 1 e 65535.`
      }
      if (value.secure !== undefined && typeof value.secure !== 'boolean') return `Campo secure ${label} deve ser booleano.`
      if (value.requireTLS !== undefined && typeof value.requireTLS !== 'boolean') return `Campo requireTLS ${label} deve ser booleano.`
      if (value.user !== undefined && typeof value.user !== 'string') return `Usuário ${label} deve ser texto.`
      return null
    }
    const imapShapeError = validateOverride(data.imap, 'IMAP')
    if (imapShapeError) return { ok: false, error: imapShapeError, persisted: false }
    const smtpShapeError = validateOverride(data.smtp, 'SMTP')
    if (smtpShapeError) return { ok: false, error: smtpShapeError, persisted: false }

    const email = data.email.trim()
    const password = data.password.replace(/\s+/g, '') // remove spaces from 16-digit app passwords
    const detected = detectProviderFromEmail(email)
    const providerId = (data.provider && data.provider.trim() ? data.provider.trim() : detected) as string
    const preset = (PROVIDERS as any)[providerId] || PROVIDERS.custom
    const allowPrivateHost = data.allowPrivateHost === true

    const id = data.id || `acc_${Buffer.from(email.toLowerCase()).toString('hex').slice(0, 16)}`
    const imapConfig = {
      host: String(data.imap?.host ?? preset.imap.host ?? '').trim(),
      port: data.imap?.port ?? preset.imap.port,
      secure: data.imap?.secure ?? preset.imap.secure,
      user: data.imap?.user || email
    }
    const smtpConfig = {
      host: String(data.smtp?.host ?? preset.smtp.host ?? '').trim(),
      port: data.smtp?.port ?? preset.smtp.port,
      secure: data.smtp?.secure ?? preset.smtp.secure,
      requireTLS: data.smtp?.requireTLS ?? preset.smtp.requireTLS,
      user: data.smtp?.user || email
    }
    const imapConfigError = emailClient.validateMailServerConfig('IMAP', imapConfig, { allowPrivateHost })
    if (imapConfigError) return { ok: false, error: imapConfigError, persisted: false }
    const smtpConfigError = emailClient.validateMailServerConfig('SMTP', smtpConfig, { allowPrivateHost })
    if (smtpConfigError) return { ok: false, error: smtpConfigError, persisted: false }

    const accountConfig: any = {
      id,
      name: data.name || email.split('@')[0],
      email,
      provider: providerId,
      password,
      allowPrivateHost,
      imap: imapConfig,
      smtp: smtpConfig,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      active: this.accounts.size === 0 || id === this.activeAccountId,
      status: 'connecting'
    }

    // Test connection
    const test = await emailClient.testAccountConnection(accountConfig)
    if (!test.ok) {
      return { ok: false, error: test.error || 'Falha ao autenticar no servidor de e-mail.', persisted: false }
    }

    accountConfig.status = 'connected'
    // Persist the candidate list before mutating in-memory state so a storage
    // failure cannot leave an account that only exists in this session.
    const nextAccounts = new Map(this.accounts)
    nextAccounts.set(id, accountConfig)
    let persisted = false
    try {
      persisted = await this.writeAccountsList(Array.from(nextAccounts.values()))
    } catch (err: any) {
      return {
        ok: false,
        error: `Não foi possível salvar a conta: ${describeError(err)}`,
        persisted: false
      }
    }
    if (!persisted) {
      return {
        ok: false,
        error: 'Armazenamento seguro indisponível; a conta não foi salva.',
        persisted: false
      }
    }

    this.accounts.set(id, accountConfig)
    if (!this.activeAccountId) {
      this.activeAccountId = id
    }

    this.removedAvatars.delete(id)
    this.autoAvatarAttempted.delete(id)
    let avatar: string | null = null
    try {
      avatar = await this.getAvatar(id, email)
    } catch (err: any) {
      logDiag(`[AccountManager] Failed to resolve avatar for ${id}: ${describeError(err)}`)
      avatar = null
    }

    // Seed the UID baseline immediately so older messages never trigger notifications.
    await this.primeAccount(id, accountConfig)

    // The connection form decides whether this password should be remembered
    // for the autofill. Unchecked also clears a previously remembered password.
    let warning: string | undefined
    if (data.rememberPassword === true) {
      const remembered = await this.rememberPassword(email, password)
      if (!remembered) {
        warning = 'A conta foi salva, mas a senha não pôde ser lembrada nesta sessão.'
      }
    } else if (data.rememberPassword === false) {
      const forgotten = await this.forgetRememberedPassword(email)
      if (!forgotten) {
        warning = 'A conta foi salva, mas não foi possível remover a senha lembrada.'
      }
    }
    const { password: _, ...pub } = accountConfig
    if (avatar) pub.avatar = avatar
    return { ok: true, account: pub, persisted: true, ...(warning ? { warning } : {}) }
  }

  public async removeAccount(id: string): Promise<boolean> {
    const loaded = await this.ensureAccountsLoaded()
    if (!loaded) {
      logDiag('[AccountManager] Cannot remove account before account storage finishes loading')
      return false
    }
    if (!this.accounts.has(id)) return false
    const nextList = Array.from(this.accounts.values()).filter((acc) => acc.id !== id)
    let persisted = false
    try {
      persisted = await this.writeAccountsList(nextList)
    } catch (err: any) {
      return false
    }
    if (!persisted) return false

    this.accounts.delete(id)
    this.lastSeenUids.delete(id)
    this.seenUids.delete(id)
    this.unreadCounts.delete(id)
    this.clearConnectionState(id)
    try {
      if (typeof emailClient.releaseImapClient === 'function') {
        emailClient.releaseImapClient(id)
      }
    } catch (err: any) {
      logDiag(`[AccountManager] Failed to release IMAP client for ${id}: ${describeError(err)}`)
    }
    if (this.activeAccountId === id) {
      const next = Array.from(this.accounts.keys())[0]
      this.activeAccountId = next || null
    }
    // Avatars are preserved across disconnect/reconnect so re-adding the account restores the custom photo.
    return true
  }

  /**
   * Background polling to discover new incoming emails
   */
  private startBackgroundPoller(): void {
    if (this.pollInterval) clearInterval(this.pollInterval)
    this.pollInterval = setInterval(async () => {
      await this.checkAllAccountsForNewEmails()
    }, 8000)
  }

  public scheduleImmediateCheck(delayMs = 300): void {
    if (this.immediateCheckTimer) return
    this.immediateCheckTimer = setTimeout(() => {
      this.immediateCheckTimer = null
      void this.checkAllAccountsForNewEmails()
    }, delayMs)
    if (typeof this.immediateCheckTimer.unref === 'function') {
      this.immediateCheckTimer.unref()
    }
  }

  /**
   * Observes messages fetched by foreground INBOX listings so new arrivals are
   * announced immediately without waiting for the next background poll cycle.
   */
  public async observeFetchedInboxMessages(accId: string, messages: any[]): Promise<void> {
    if (!accId || !Array.isArray(messages) || messages.length === 0) return
    const acc = this.accounts.get(accId)
    if (!acc) return

    if (!this.seenUids.has(accId)) this.seenUids.set(accId, new Set())
    const accountSeen = this.seenUids.get(accId)!

    const validUids = messages.map((m: any) => Number(m?.uid || 0)).filter((u: number) => u > 0)
    if (validUids.length === 0) return

    const latestUid = Math.max(...validUids)
    if (!this.lastSeenUids.has(accId)) {
      for (const u of validUids) accountSeen.add(u)
      this.lastSeenUids.set(accId, latestUid)
      return
    }

    const prevSeen = this.lastSeenUids.get(accId)!
    if (latestUid <= prevSeen) {
      for (const u of validUids) accountSeen.add(u)
      return
    }

    const newMessages = messages
      .filter((m: any) => {
        const uid = Number(m?.uid || 0)
        return uid > prevSeen && !accountSeen.has(uid)
      })
      .sort((a: any, b: any) => (Number(a?.uid || 0)) - (Number(b?.uid || 0)))

    this.lastSeenUids.set(accId, latestUid)

    for (const msg of newMessages) {
      const uid = Number(msg?.uid || 0)
      accountSeen.add(uid)
      if (accountSeen.size > 500) {
        const first = accountSeen.values().next().value
        if (first !== undefined) accountSeen.delete(first)
      }
      if (this.onNewEmailCallback) {
        this.onNewEmailCallback({
          accountId: accId,
          email: msg,
          totalUnread: this.getTotalUnreadCount()
        })
      }
    }
  }

  public async checkAllAccountsForNewEmails(): Promise<void> {
    if (this.isChecking) return
    this.isChecking = true
    try {
      for (const [accId, acc] of this.accounts.entries()) {
        try {
          // Skip background retries while the server limit is cooling down.
          // Foreground user actions still try on demand; only the poller waits.
          if (this.isQuotaCoolingDown(accId)) continue
          if (!this.seenUids.has(accId)) this.seenUids.set(accId, new Set())
          const accountSeen = this.seenUids.get(accId)!

          // Accounts without a UID baseline prime now and skip the cycle.
          // Never emit notifications on the first check of an account.
          if (!this.lastSeenUids.has(accId)) {
            await this.primeAccount(accId, acc)
            continue
          }

          // Fast status check: refreshes the unread count without locking the mailbox.
          const status = await emailClient.getMailboxStatus(acc, 'INBOX')
          if (status.ok) {
            this.unreadCounts.set(accId, status.unseen || 0)
          } else if (connectionPolicy.classifyImapError(status.error || '') === 'quota') {
            this.noteQuotaHit(accId, acc.email)
            continue
          }

          const prevSeen = this.lastSeenUids.get(accId)!

          // Nothing new since the last poll: skip the mailbox read entirely.
          // Gmail caps IMAP downloads at 2500 MB/day and warns that clients
          // which keep repeating actions can reach it, so an idle poll must not
          // open and fetch the inbox again. STATUS already refreshed the badge.
          const uidNext = status.ok ? Number(status.uidNext || 0) : 0
          if (uidNext > 1 && uidNext - 1 <= prevSeen) {
            this.noteQuotaSuccess(accId)
            continue
          }

          // Fetch recent messages (fetchMessages forces client.noop() internally).
          const res = await emailClient.fetchMessages(acc, 'INBOX', 10, false)
          const messages = Array.isArray(res) ? res : (res?.messages || [])
          if (!messages || messages.length === 0) {
            this.noteQuotaSuccess(accId)
            continue
          }

          const validUids = messages.map((m: any) => m.uid || 0).filter((u: number) => u > 0)
          if (validUids.length === 0) {
            this.noteQuotaSuccess(accId)
            continue
          }

          const latestUid = Math.max(...validUids)

          if (latestUid > prevSeen) {
            const newMessages = messages
              .filter((m: any) => {
                const uid = m.uid || 0
                return uid > prevSeen && !accountSeen.has(uid)
              })
              .sort((a: any, b: any) => (a.uid || 0) - (b.uid || 0))

            this.lastSeenUids.set(accId, latestUid)

            if (newMessages.length > 0) {
              // Resolve Gmail's real category for the new arrivals so
              // Primary-only gating does not treat a promotion as Primary.
              // Runs only when mail actually arrived (never on idle polls).
              await emailClient
                .resolveGmailCategoriesForMessages(acc, newMessages)
                .catch((err: any) =>
                  logDiag(`[AccountManager] Gmail category resolution failed: ${describeError(err)}`)
                )
            }

            for (const msg of newMessages) {
              const uid = msg.uid || 0
              accountSeen.add(uid)
              if (accountSeen.size > 500) {
                const first = accountSeen.values().next().value
                if (first !== undefined) accountSeen.delete(first)
              }

              console.log(`[AccountManager] New email detected: ${msg.subject} (UID: ${uid})`)
              if (this.onNewEmailCallback) {
                this.onNewEmailCallback({
                  accountId: accId,
                  email: msg,
                  totalUnread: this.getTotalUnreadCount()
                })
              }
            }
          } else {
            for (const u of validUids) accountSeen.add(u)
          }
          this.noteQuotaSuccess(accId)
        } catch (err: any) {
          const kind = connectionPolicy.classifyImapError(err)
          const detail = err?.message || String(err)
          if (kind === 'quota') {
            this.noteQuotaHit(accId, acc.email)
          } else if (kind === 'network') {
            this.noteNetworkBlip(accId, acc.email, detail)
          } else {
            console.warn(`[AccountManager] Background check error for ${acc.email}:`, detail)
          }
        }
      }
    } finally {
      this.isChecking = false
    }
  }
}

module.exports = {
  AccountManager,
  fetchAccountAvatar
}

