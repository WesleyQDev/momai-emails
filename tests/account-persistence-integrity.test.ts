import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type {
  AccountManagerModule,
  EmailClientTestApi,
  FakeKeychainOptions
} from './helpers/worker-test-types'
import { createFakeHostStorage, type FakeHostStorage } from './helpers/fake-storage'
import { deferred } from './helpers/async'

const { AccountManager } = require('../account-manager.ts') as AccountManagerModule
const emailClient = require('../email-client.ts') as EmailClientTestApi
const { installFakeKeychain, encryptLegacyForTest } = require('./helpers/fake-keychain.ts') as {
  installFakeKeychain: (options?: FakeKeychainOptions) => () => void
  encryptLegacyForTest: (plain: string) => string
}

function decodeFakeStored<T>(value: unknown): T {
  const raw = String(value || '')
  expect(raw.startsWith('ss:')).toBe(true)
  return JSON.parse(Buffer.from(raw.slice(3), 'base64').toString('utf8')) as T
}

const TEST_IMAP = { host: 'imap.example.com', port: 993, secure: true }
const TEST_SMTP = { host: 'smtp.example.com', port: 465, secure: true }

describe('AccountManager persistence integrity (BE-04, BE-05, BE-10, BE-20)', () => {
  let tmpDir: string
  let restoreKeychain: (() => void) | null = null

  function useFakeKeychain(options?: FakeKeychainOptions): void {
    restoreKeychain = installFakeKeychain(options)
  }

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'momai-emails-persist-'))
    vi.spyOn(emailClient, 'testAccountConnection').mockResolvedValue({ ok: true })
    vi.spyOn(emailClient, 'getMailboxStatus').mockResolvedValue({ ok: false, error: 'offline in test' })
    vi.spyOn(emailClient, 'fetchMessages').mockResolvedValue({ messages: [] })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    restoreKeychain?.()
    restoreKeychain = null
    emailClient.setDiagnosticSink(null)
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    } catch {}
  })

  // BE-04
  it('does not mark accounts loaded on decrypt failure and refuses to overwrite stored accounts', async () => {
    useFakeKeychain({ rejectDecrypt: () => true })
    const storage = createFakeHostStorage({ accounts: 'ss:existing-ciphertext' })
    const manager = new AccountManager(tmpDir, { storage, avatarFetcher: null })

    expect(await manager.ensureAccountsLoaded()).toBe(false)
    expect(manager.isAccountsLoaded()).toBe(false)
    expect(manager.getAccountsLoadError()).toBeTruthy()

    const res = await manager.addOrUpdateAccount({ email: 'new@example.com', password: 'pw', imap: TEST_IMAP, smtp: TEST_SMTP })
    expect(res.ok).toBe(false)
    expect(res.persisted).toBe(false)
    expect(manager.getAccountForTool('new@example.com')).toBeNull()
    expect(storage.map.get('accounts')).toBe('ss:existing-ciphertext')
  })

  it('waits for the in-flight boot load and preserves existing persisted accounts on add', async () => {
    useFakeKeychain()
    const storage = createFakeHostStorage()
    const seed = new AccountManager(tmpDir, { storage, avatarFetcher: null })
    const seeded = await seed.addOrUpdateAccount({ email: 'old@example.com', password: 'oldpass', imap: TEST_IMAP, smtp: TEST_SMTP })
    expect(seeded.ok).toBe(true)
    expect(seeded.persisted).toBe(true)

    const loadStarted = deferred()
    const releaseLoad = deferred()
    const slowStorage: FakeHostStorage = {
      map: storage.map,
      async get(key: string) {
        if (key === 'accounts') {
          loadStarted.resolve()
          await releaseLoad.promise
        }
        return storage.get(key)
      },
      set: storage.set,
      delete: storage.delete
    }
    const manager = new AccountManager(tmpDir, { storage: slowStorage, avatarFetcher: null })
    const addPromise = manager.addOrUpdateAccount({ email: 'new@example.com', password: 'newpass', imap: TEST_IMAP, smtp: TEST_SMTP })
    await loadStarted.promise
    releaseLoad.resolve()
    const res = await addPromise
    expect(res.ok).toBe(true)
    expect(res.persisted).toBe(true)

    const emails = manager.getPublicAccounts().map((acc) => acc.email).sort()
    expect(emails).toEqual(['new@example.com', 'old@example.com'])
    const stored = decodeFakeStored<Array<{ email: string }>>(storage.map.get('accounts'))
    expect(stored.map((acc) => acc.email).sort()).toEqual(['new@example.com', 'old@example.com'])
  })

  // BE-05
  it('removes legacy notify-prefs and avatar files after host storage migration', async () => {
    const storage = createFakeHostStorage()
    const manager = new AccountManager(tmpDir, { storage, avatarFetcher: null })
    const prefsFile = path.join(tmpDir, 'notify-prefs.json')
    fs.writeFileSync(prefsFile, JSON.stringify({ primaryOnly: false, unreadWindowHours: 24 }), 'utf8')

    const prefs = await manager.getNotificationPrefs()
    expect(prefs.primaryOnly).toBe(false)
    expect(storage.map.has('notify-prefs')).toBe(true)
    expect(fs.existsSync(prefsFile)).toBe(false)

    const avatar = `data:image/jpeg;base64,${'A'.repeat(20_000)}`
    const legacyAvatar = path.join(tmpDir, 'avatar_acc_legacy.txt')
    fs.writeFileSync(legacyAvatar, avatar, 'utf8')
    expect(await manager.getAvatar('acc_legacy')).toBe(avatar)
    expect(storage.map.get('avatar_acc_legacy')).toBe(avatar)
    expect(fs.existsSync(legacyAvatar)).toBe(false)
  })

  it('removeAvatar writes a tombstone, deletes the legacy file and prevents resurrection', async () => {
    const storage = createFakeHostStorage()
    const avatar = `data:image/jpeg;base64,${'A'.repeat(20_000)}`
    const legacyFile = path.join(tmpDir, 'avatar_acc_1.txt')
    fs.writeFileSync(legacyFile, avatar, 'utf8')
    const manager = new AccountManager(tmpDir, { storage, avatarFetcher: null })

    expect(await manager.getAvatar('acc_1')).toBe(avatar)
    expect(await manager.removeAvatar('acc_1')).toBe(true)
    expect(storage.map.get('avatar_acc_1')).toBe('')
    expect(fs.existsSync(legacyFile)).toBe(false)

    // Even a recreated legacy file must lose to the explicit tombstone.
    fs.writeFileSync(legacyFile, avatar, 'utf8')
    const fresh = new AccountManager(tmpDir, { storage, avatarFetcher: null })
    expect(await fresh.getAvatar('acc_1')).toBeNull()
    expect(fs.existsSync(legacyFile)).toBe(false)
  })

  it('persists explicit empty removals so removed accounts and forgotten passwords cannot resurrect', async () => {
    useFakeKeychain()
    const storage = createFakeHostStorage()
    const legacyAccounts = path.join(tmpDir, 'accounts.json.enc')
    const legacyPasswords = path.join(tmpDir, 'remembered-passwords.json.enc')
    fs.writeFileSync(
      legacyAccounts,
      encryptLegacyForTest(
        JSON.stringify([
          { id: 'acc_remove', email: 'user@gmail.com', password: 'secret', active: true }
        ])
      ),
      'utf8'
    )
    fs.writeFileSync(
      legacyPasswords,
      encryptLegacyForTest(JSON.stringify({ 'user@gmail.com': 'secret' })),
      'utf8'
    )

    const manager = new AccountManager(tmpDir, { storage, avatarFetcher: null })
    expect(await manager.ensureAccountsLoaded()).toBe(true)
    expect(manager.getRememberedPassword('user@gmail.com')).toBe('secret')
    expect(fs.existsSync(legacyAccounts)).toBe(false)
    expect(fs.existsSync(legacyPasswords)).toBe(false)

    expect(await manager.removeAccount('acc_remove')).toBe(true)
    expect(decodeFakeStored<unknown[]>(storage.map.get('accounts'))).toEqual([])
    expect(await manager.forgetRememberedPassword('user@gmail.com')).toBe(true)
    expect(decodeFakeStored<Record<string, unknown>>(storage.map.get('remembered-passwords'))).toEqual({})

    const fresh = new AccountManager(tmpDir, { storage, avatarFetcher: null })
    expect(await fresh.ensureAccountsLoaded()).toBe(true)
    expect(fresh.getPublicAccounts()).toEqual([])
    expect(fresh.getRememberedPassword('user@gmail.com')).toBeNull()
  })

  // BE-10
  it('reports persistence failure on add without leaving an in-memory-only account', async () => {
    const storage = createFakeHostStorage()
    const manager = new AccountManager(tmpDir, { storage, avatarFetcher: null })
    const res = await manager.addOrUpdateAccount({ email: 'nosave@example.com', password: 'pw', imap: TEST_IMAP, smtp: TEST_SMTP })
    expect(res.ok).toBe(false)
    expect(res.persisted).toBe(false)
    expect(res.error).toBeTruthy()
    expect(manager.getAccountForTool('nosave@example.com')).toBeNull()
    expect(storage.map.has('accounts')).toBe(false)
  })

  it('throws when notification prefs cannot be persisted instead of reporting success', async () => {
    const storage = createFakeHostStorage()
    storage.set = async () => {
      throw new Error('disk full')
    }
    const manager = new AccountManager(tmpDir, { storage, avatarFetcher: null })
    await expect(manager.setNotificationPrefs({ primaryOnly: false })).rejects.toThrow(/disk full/i)
    expect((await manager.getNotificationPrefs()).primaryOnly).toBe(true)
  })

  it('keeps account/password state unchanged when persistence fails on mutators', async () => {
    const storage = createFakeHostStorage()
    const manager = new AccountManager(tmpDir, { storage, avatarFetcher: null })
    expect(await manager.ensureAccountsLoaded()).toBe(true)
    manager.accounts.set('acc_a', { id: 'acc_a', email: 'a@example.com', active: true })
    manager.accounts.set('acc_b', { id: 'acc_b', email: 'b@example.com', active: false })
    manager.activeAccountId = 'acc_a'
    manager.rememberedPasswords.set('a@example.com', 'pass-a')

    expect(await manager.removeAccount('acc_a')).toBe(false)
    expect(manager.getAccountForTool('acc_a')).not.toBeNull()
    expect(await manager.setActiveAccount('acc_b')).toBe(false)
    expect(manager.activeAccountId).toBe('acc_a')
    expect(await manager.rememberPassword('b@example.com', 'pass-b')).toBe(false)
    expect(manager.getRememberedPassword('b@example.com')).toBeNull()
    expect(await manager.forgetRememberedPassword('a@example.com')).toBe(false)
    expect(manager.getRememberedPassword('a@example.com')).toBe('pass-a')
  })

  it('keeps avatar memory consistent when avatar storage writes fail', async () => {
    const storage = createFakeHostStorage()
    let failWrites = false
    const wrapped: FakeHostStorage = {
      map: storage.map,
      async get(key: string) {
        return storage.get(key)
      },
      async set(key: string, value: unknown) {
        if (failWrites) throw new Error('storage down')
        return storage.set(key, value)
      },
      async delete(key: string) {
        return storage.delete(key)
      }
    }
    const manager = new AccountManager(tmpDir, { storage: wrapped, avatarFetcher: null })
    const avatar = `data:image/jpeg;base64,${'A'.repeat(20_000)}`
    const replacement = `data:image/jpeg;base64,${'B'.repeat(20_000)}`
    expect(await manager.setAvatar('acc_1', avatar)).toBe(true)
    failWrites = true
    expect(await manager.removeAvatar('acc_1')).toBe(false)
    expect(await manager.getAvatar('acc_1')).toBe(avatar)
    expect(await manager.setAvatar('acc_1', replacement)).toBe(false)
    expect(await manager.getAvatar('acc_1')).toBe(avatar)
  })

  // BE-20
  it('logs storage read failures through the diagnostic sink instead of masking them as empty', async () => {
    const logs: string[] = []
    emailClient.setDiagnosticSink((message: string) => logs.push(message))
    const storage = createFakeHostStorage()
    storage.get = async () => {
      throw new Error('ipc denied')
    }
    const manager = new AccountManager(tmpDir, { storage, avatarFetcher: null })
    expect(await manager.ensureAccountsLoaded()).toBe(false)
    expect(manager.getAccountsLoadError()).toBeTruthy()
    expect(logs.some((line) => line.includes('Host storage read failed') && line.includes('ipc denied'))).toBe(true)

    const prefs = await manager.getNotificationPrefs()
    expect(prefs.primaryOnly).toBe(true)
    expect(logs.some((line) => line.includes('Failed to read notification prefs'))).toBe(true)
  })
})
