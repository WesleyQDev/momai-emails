import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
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
const { installFakeKeychain } = require('./helpers/fake-keychain.ts') as {
  installFakeKeychain: (options?: FakeKeychainOptions) => () => void
}

describe('AccountManager custom server validation (BE-13, BE-16)', () => {
  let tmpDir: string
  let restoreKeychain: (() => void) | null = null

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'momai-emails-server-validation-'))
    restoreKeychain = installFakeKeychain()
    vi.spyOn(emailClient, 'testAccountConnection').mockResolvedValue({
      ok: true,
      imapOk: true,
      smtpOk: true
    })
    vi.spyOn(emailClient, 'getMailboxStatus').mockResolvedValue({ ok: false, error: 'offline in test' })
    vi.spyOn(emailClient, 'fetchMessages').mockResolvedValue({ messages: [], total: 0, hasMore: false })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    restoreKeychain?.()
    restoreKeychain = null
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    } catch {}
  })

  it('rejects missing e-mail/password and malformed or out-of-range server configs', async () => {
    const manager = new AccountManager(tmpDir, { storage: createFakeHostStorage(), avatarFetcher: null })
    expect((await manager.addOrUpdateAccount({ email: '', password: 'pw' })).ok).toBe(false)
    expect((await manager.addOrUpdateAccount({ email: 'a@b.com' })).ok).toBe(false)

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
    const manager = new AccountManager(tmpDir, { storage: createFakeHostStorage(), avatarFetcher: null })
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
    expect(allowed.account.imap?.host).toBe('127.0.0.1')
  })

  it('strips password spaces only for app-password providers (BE-26)', async () => {
    const manager = new AccountManager(tmpDir, { storage: createFakeHostStorage(), avatarFetcher: null })
    const gmail = await manager.addOrUpdateAccount({
      email: 'gmail.user@gmail.com',
      password: 'abcd efgh ijkl mnop'
    })
    expect(gmail.ok).toBe(true)
    expect(manager.accounts.get(gmail.account.id)?.password).toBe('abcdefghijklmnop')

    const custom = await manager.addOrUpdateAccount({
      email: 'custom@example.com',
      password: ' pass with spaces ',
      imap: { host: 'imap.example.com', port: 993, secure: true },
      smtp: { host: 'smtp.example.com', port: 465, secure: true }
    })
    expect(custom.ok).toBe(true)
    expect(manager.accounts.get(custom.account.id)?.password).toBe(' pass with spaces ')
  })
})
