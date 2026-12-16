import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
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

describe('AccountManager remembered passwords', () => {
  let tmpDir: string
  let restoreKeychain: () => void

  beforeEach(() => {
    restoreKeychain = installFakeKeychain()
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'momai-emails-remember-'))
    // Keep account creation offline: accept the connection and let the UID
    // priming finish without touching the network.
    vi.spyOn(emailClient, 'testAccountConnection').mockResolvedValue({ ok: true })
    vi.spyOn(emailClient, 'getMailboxStatus').mockResolvedValue({ ok: false, error: 'offline in test' })
    vi.spyOn(emailClient, 'fetchMessages').mockResolvedValue({ messages: [] })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    restoreKeychain()
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    } catch {}
  })

  it('stores the password when connecting with "remember password" enabled', async () => {
    const manager = new AccountManager(tmpDir, { storage: createFakeHostStorage() })
    const res = await manager.addOrUpdateAccount({
      email: 'User@Gmail.com',
      password: 'abcd efgh ijkl mnop',
      rememberPassword: true
    })

    expect(res.ok).toBe(true)
    expect(manager.getRememberedPassword('user@gmail.com')).toBe('abcdefghijklmnop')
    expect(manager.getRememberedPassword(res.account.id)).toBe('abcdefghijklmnop')
  })

  it('never remembers a password when the option is not sent', async () => {
    const manager = new AccountManager(tmpDir, { storage: createFakeHostStorage() })
    await manager.addOrUpdateAccount({
      email: 'plain@example.com',
      password: 'secret123',
      imap: { host: 'imap.example.com', port: 993, secure: true },
      smtp: { host: 'smtp.example.com', port: 465, secure: true }
    })
    expect(manager.getRememberedPassword('plain@example.com')).toBeNull()
  })

  it('keeps the remembered password after the account is disconnected', async () => {
    const manager = new AccountManager(tmpDir, { storage: createFakeHostStorage() })
    const res = await manager.addOrUpdateAccount({
      email: 'user@gmail.com',
      password: 'abcdefghijklmnop',
      rememberPassword: true
    })

    await manager.removeAccount(res.account.id)

    expect(manager.getAccountForTool(res.account.id)).toBeNull()
    expect(manager.getRememberedPassword('user@gmail.com')).toBe('abcdefghijklmnop')
  })

  it('forgets a previously remembered password when reconnecting with the option unchecked', async () => {
    const manager = new AccountManager(tmpDir, { storage: createFakeHostStorage() })
    await manager.addOrUpdateAccount({
      email: 'user@gmail.com',
      password: 'abcdefghijklmnop',
      rememberPassword: true
    })
    expect(manager.getRememberedPassword('user@gmail.com')).toBe('abcdefghijklmnop')

    await manager.addOrUpdateAccount({
      email: 'user@gmail.com',
      password: 'newpassword123',
      rememberPassword: false
    })
    expect(manager.getRememberedPassword('user@gmail.com')).toBeNull()
  })

  it('forgets on demand without touching other entries', async () => {
    const manager = new AccountManager(tmpDir, { storage: createFakeHostStorage() })
    await manager.rememberPassword('a@example.com', 'pass-a')
    await manager.rememberPassword('b@example.com', 'pass-b')

    await manager.forgetRememberedPassword('a@example.com')

    expect(manager.getRememberedPassword('a@example.com')).toBeNull()
    expect(manager.getRememberedPassword('b@example.com')).toBe('pass-b')
  })
})
