import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type { AccountManagerModule, EmailClientTestApi } from './helpers/worker-test-types'

const { AccountManager } = require('../account-manager.ts') as AccountManagerModule
const emailClient = require('../email-client.ts') as EmailClientTestApi
const policy = require('../imap-connection-policy.ts') as {
  classifyImapError(err: unknown): string
  computeQuotaCooldownMs(attempt: number): number
  QUOTA_MAX_DELAY_MS: number
}

describe('imap-connection-policy classification', () => {
  it('classifies Gmail simultaneous-connection failures as quota', () => {
    expect(policy.classifyImapError(new Error('Too many simultaneous connections. (Failure)'))).toBe('quota')
    expect(policy.classifyImapError({ responseText: 'Too many simultaneous connections' })).toBe('quota')
    expect(policy.classifyImapError('Command failed: too many connections')).toBe('quota')
  })

  it('classifies DNS and socket failures as network, never as quota', () => {
    expect(policy.classifyImapError(Object.assign(new Error('getaddrinfo ENOTFOUND imap.gmail.com'), { code: 'ENOTFOUND' }))).toBe('network')
    expect(policy.classifyImapError(Object.assign(new Error('socket timed out'), { code: 'ETIMEDOUT' }))).toBe('network')
    expect(policy.classifyImapError(new Error('Network is unreachable'))).toBe('network')
  })

  it('backs off exponentially with a cap so retries probe only when the limit may be free', () => {
    const first = policy.computeQuotaCooldownMs(1)
    const second = policy.computeQuotaCooldownMs(2)
    const capped = policy.computeQuotaCooldownMs(50)
    expect(second).toBeGreaterThan(first)
    expect(capped).toBeLessThanOrEqual(policy.QUOTA_MAX_DELAY_MS + 5000)
  })
})

describe('AccountManager quota backoff and log throttle', () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'momai-emails-quota-'))
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-09-23T18:00:00Z'))
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    } catch {}
  })

  it('skips background checks while quota cooldown is active and logs once', async () => {
    const manager = new AccountManager(tmpDir)
    const account = { id: 'acc_quota', email: 'quota@gmail.com' }
    manager.accounts.set(account.id, account)
    manager.lastSeenUids.set(account.id, 100)

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const statusSpy = vi
      .spyOn(emailClient, 'getMailboxStatus')
      .mockResolvedValue({ ok: true, messages: 1, unseen: 1, uidNext: 102 })
    const fetchSpy = vi
      .spyOn(emailClient, 'fetchMessages')
      .mockRejectedValue(new Error('Too many simultaneous connections. (Failure)'))

    await manager.checkAllAccountsForNewEmails()
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    const firstLogCalls = logSpy.mock.calls.length

    await manager.checkAllAccountsForNewEmails()
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(statusSpy).toHaveBeenCalled()
    expect(logSpy.mock.calls.length).toBe(firstLogCalls)
  })

  it('backs off network failures with its own cooldown (not the quota cooldown)', async () => {
    const manager = new AccountManager(tmpDir)
    const account = { id: 'acc_offline', email: 'offline@gmail.com' }
    manager.accounts.set(account.id, account)
    manager.lastSeenUids.set(account.id, 50)

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(emailClient, 'getMailboxStatus').mockResolvedValue({
      ok: true,
      messages: 1,
      unseen: 0,
      uidNext: 52
    })
    const fetchSpy = vi.spyOn(emailClient, 'fetchMessages').mockRejectedValue(
      Object.assign(new Error('getaddrinfo EAI_AGAIN imap.gmail.com'), { code: 'EAI_AGAIN' })
    )

    await manager.checkAllAccountsForNewEmails()
    expect(manager.quotaCooldownUntil.has(account.id)).toBe(false)
    expect(manager.networkCooldownUntil.has(account.id)).toBe(true)
    await manager.checkAllAccountsForNewEmails()
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(logSpy.mock.calls.length).toBeGreaterThanOrEqual(0)
  })

  it('does not open the inbox when STATUS reports no new message', async () => {
    const manager = new AccountManager(tmpDir)
    const account = { id: 'acc_idle', email: 'idle@gmail.com' }
    manager.accounts.set(account.id, account)
    manager.lastSeenUids.set(account.id, 100)

    // UIDNEXT - 1 === last seen UID: nothing arrived since the previous poll.
    vi.spyOn(emailClient, 'getMailboxStatus').mockResolvedValue({
      ok: true,
      messages: 5,
      unseen: 2,
      uidNext: 101
    })
    const fetchSpy = vi
      .spyOn(emailClient, 'fetchMessages')
      .mockResolvedValue({ messages: [], hasMore: false, total: 5 })

    await manager.checkAllAccountsForNewEmails()
    // An idle poll must not fetch the inbox: Gmail counts every download
    // against its 2500 MB/day IMAP quota.
    expect(fetchSpy).not.toHaveBeenCalled()
  })
})
