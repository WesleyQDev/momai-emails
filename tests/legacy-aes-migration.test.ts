import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type {
  AccountManagerModule,
  EmailClientTestApi,
  FakeKeychainOptions
} from './helpers/worker-test-types'
import { createFakeHostStorage } from './helpers/fake-storage'

const { AccountManager } = require('../account-manager.ts') as AccountManagerModule
const emailClient = require('../email-client.ts') as EmailClientTestApi
const { decryptFromStorage, decryptFromStorageDetailed } = require('../secure-storage-bridge.ts') as {
  decryptFromStorage(cipher: string): Promise<string | null>
  decryptFromStorageDetailed(cipher: string): Promise<{
    plain: string | null
    legacy: boolean
    migratedCiphertext: string | null
  }>
}
const { installFakeKeychain, encryptLegacyForTest } = require('./helpers/fake-keychain.ts') as {
  installFakeKeychain: (options?: FakeKeychainOptions) => () => void
  encryptLegacyForTest: (plain: string) => string
}

describe('legacy aes: metadata migration (BE-09)', () => {
  let tmpDir: string
  let restoreKeychain: (() => void) | null = null

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'momai-emails-legacy-aes-'))
  })

  afterEach(() => {
    restoreKeychain?.()
    restoreKeychain = null
    emailClient.setDiagnosticSink(null)
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    } catch {}
  })

  it('migrates legacy accounts to the keychain on read, deletes legacy file and logs once', async () => {
    restoreKeychain = installFakeKeychain()
    const logs: string[] = []
    emailClient.setDiagnosticSink((message: string) => logs.push(message))

    const accounts = [
      { id: 'acc_legacy', email: 'legacy@example.com', password: 'secret', active: true, provider: 'custom' }
    ]
    const legacyCipher = encryptLegacyForTest(JSON.stringify(accounts))

    for (let i = 0; i < 2; i++) {
      const dir = path.join(tmpDir, `run-${i}`)
      fs.mkdirSync(dir, { recursive: true })
      const legacyFile = path.join(dir, 'accounts.json.enc')
      fs.writeFileSync(legacyFile, legacyCipher, 'utf8')
      const storage = createFakeHostStorage()

      const manager = new AccountManager(dir, { storage, avatarFetcher: null })
      expect(await manager.ensureAccountsLoaded()).toBe(true)
      expect(manager.getAccountForTool('acc_legacy')?.email).toBe('legacy@example.com')
      expect(String(storage.map.get('accounts'))).toMatch(/^ss:/)
      expect(String(storage.map.get('accounts'))).not.toBe(legacyCipher)
      expect(fs.existsSync(legacyFile)).toBe(false)
    }

    const migrationLogs = logs.filter((line) => line.includes('migrated to the OS keychain'))
    expect(migrationLogs).toHaveLength(1)
    expect(migrationLogs[0]).toContain('deprecated')
  })

  it('keeps legacy reads working when the keychain is unavailable so the session is not broken', async () => {
    const storage = createFakeHostStorage()
    const legacyFile = path.join(tmpDir, 'accounts.json.enc')
    const plain = JSON.stringify([
      { id: 'acc_fallback', email: 'fallback@example.com', password: 'pw', active: true }
    ])
    const legacyCipher = encryptLegacyForTest(plain)
    fs.writeFileSync(legacyFile, legacyCipher, 'utf8')

    const manager = new AccountManager(tmpDir, { storage, avatarFetcher: null })
    expect(await manager.ensureAccountsLoaded()).toBe(true)
    expect(manager.getAccountForTool('acc_fallback')?.email).toBe('fallback@example.com')
    // Without a keychain the legacy ciphertext stays untouched for a future retry.
    expect(storage.map.get('accounts')).toBe(legacyCipher)

    const detail = await decryptFromStorageDetailed(legacyCipher)
    expect(detail.plain).toBe(plain)
    expect(detail.legacy).toBe(true)
    expect(detail.migratedCiphertext).toBeNull()
    expect(await decryptFromStorage(legacyCipher)).toBe(plain)
  })

  it('re-encrypts legacy values through the keychain during detailed decryption', async () => {
    restoreKeychain = installFakeKeychain()
    const plain = JSON.stringify({ 'user@example.com': 'secret' })
    const legacyCipher = encryptLegacyForTest(plain)

    const detail = await decryptFromStorageDetailed(legacyCipher)
    expect(detail.plain).toBe(plain)
    expect(detail.legacy).toBe(true)
    expect(detail.migratedCiphertext).toMatch(/^ss:/)
    expect(await decryptFromStorage(detail.migratedCiphertext as string)).toBe(plain)
    const modern = await decryptFromStorageDetailed(detail.migratedCiphertext as string)
    expect(modern.legacy).toBe(false)
    expect(modern.migratedCiphertext).toBeNull()
  })
})
