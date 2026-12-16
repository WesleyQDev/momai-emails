import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

const { AccountManager } = require('../account-manager.ts')
const emailClient = require('../email-client.ts')
const { installFakeKeychain } = require('./helpers/fake-keychain.ts')

function memoryStorage() {
  const map = new Map<string, any>()
  return {
    map,
    async get(key: string) {
      return map.has(key) ? map.get(key) : null
    },
    async set(key: string, value: any) {
      map.set(key, value)
    },
    async delete(key: string) {
      map.delete(key)
    }
  }
}

const originalTestAccountConnection = emailClient.testAccountConnection
const originalGetMailboxStatus = emailClient.getMailboxStatus
const originalFetchMessages = emailClient.fetchMessages

describe('AccountManager custom server validation (BE-13, BE-16)', () => {
  let tmpDir: string
  let restoreKeychain: (() => void) | null = null

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'momai-emails-server-validation-'))
    restoreKeychain = installFakeKeychain()
    emailClient.testAccountConnection = async () => ({ ok: true, imapOk: true, smtpOk: true })
    emailClient.getMailboxStatus = async () => ({ ok: false, error: 'offline in test' })
    emailClient.fetchMessages = async () => ({ messages: [], total: 0, hasMore: false })
  })

  afterEach(() => {
    emailClient.testAccountConnection = originalTestAccountConnection
    emailClient.getMailboxStatus = originalGetMailboxStatus
    emailClient.fetchMessages = originalFetchMessages
    restoreKeychain?.()
    restoreKeychain = null
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    } catch {}
  })

  it('rejects missing e-mail/password and malformed or out-of-range server configs', async () => {
    const manager = new AccountManager(tmpDir, { storage: memoryStorage(), avatarFetcher: null })
    expect((await manager.addOrUpdateAccount({ email: '', password: 'pw' })).ok).toBe(false)
    expect((await manager.addOrUpdateAccount({ email: 'a@b.com', password: undefined as any })).ok).toBe(false)

    const missingCustomHost = await manager.addOrUpdateAccount({
      email: 'user@example.com',
      password: 'pw'
    })
    expect(missingCustomHost.ok).toBe(false)
    expect(missingCustomHost.error).toMatch(/servidor/i)

    const badPort = await manager.addOrUpdateAccount({
      email: 'user@gmail.com',
      password: 'pw',
      smtp: { port: 70000 }
    })
    expect(badPort.ok).toBe(false)
    expect(badPort.error).toMatch(/porta/i)

    const fractionalPort = await manager.addOrUpdateAccount({
      email: 'user@gmail.com',
      password: 'pw',
      imap: { port: 993.5 }
    })
    expect(fractionalPort.ok).toBe(false)
    expect(fractionalPort.error).toMatch(/porta/i)
  })

  it('blocks loopback/private/link-local hosts unless allowPrivateHost is explicitly true', async () => {
    const manager = new AccountManager(tmpDir, { storage: memoryStorage(), avatarFetcher: null })
    const blocked = await manager.addOrUpdateAccount({
      email: 'user@example.com',
      password: 'pw',
      imap: { host: '127.0.0.1', port: 993, secure: true },
      smtp: { host: 'smtp.example.com', port: 465, secure: true }
    })
    expect(blocked.ok).toBe(false)
    expect(blocked.error).toMatch(/allowPrivateHost|loopback|privado/i)

    const linkLocal = await manager.addOrUpdateAccount({
      email: 'user@example.com',
      password: 'pw',
      imap: { host: 'imap.example.com', port: 993, secure: true },
      smtp: { host: '169.254.1.10', port: 587, secure: false }
    })
    expect(linkLocal.ok).toBe(false)

    const allowed = await manager.addOrUpdateAccount({
      email: 'user@example.com',
      password: 'pw',
      allowPrivateHost: true,
      imap: { host: '127.0.0.1', port: 993, secure: true },
      smtp: { host: '127.0.0.1', port: 1025, secure: false }
    })
    expect(allowed.ok).toBe(true)
    expect(allowed.account.imap.host).toBe('127.0.0.1')
  })

  it('strips password spaces only for app-password providers (BE-26)', async () => {
    const manager = new AccountManager(tmpDir, { storage: memoryStorage(), avatarFetcher: null })
    const gmail = await manager.addOrUpdateAccount({
      email: 'gmail.user@gmail.com',
      password: 'abcd efgh ijkl mnop'
    })
    expect(gmail.ok).toBe(true)
    expect(manager.accounts.get(gmail.account.id).password).toBe('abcdefghijklmnop')

    const custom = await manager.addOrUpdateAccount({
      email: 'custom@example.com',
      password: ' pass with spaces ',
      imap: { host: 'imap.example.com', port: 993, secure: true },
      smtp: { host: 'smtp.example.com', port: 465, secure: true }
    })
    expect(custom.ok).toBe(true)
    expect(manager.accounts.get(custom.account.id).password).toBe(' pass with spaces ')
  })
})
