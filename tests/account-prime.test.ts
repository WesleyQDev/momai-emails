import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type { AccountManagerModule, EmailClientTestApi, NewEmailEvent } from './helpers/worker-test-types'

const { AccountManager } = require('../account-manager.ts') as AccountManagerModule
const emailClient = require('../email-client.ts') as EmailClientTestApi

describe('AccountManager primeAccount resilience', () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'momai-emails-prime-'))
  })

  afterEach(() => {
    vi.restoreAllMocks()
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    } catch {}
  })

  it('establishes baseline from uidNext when fetchMessages fails', async () => {
    const manager = new AccountManager(tmpDir)
    const fakeAccount = { id: 'acc_test_1', email: 'test@example.com' }

    vi.spyOn(emailClient, 'getMailboxStatus').mockResolvedValue({
      ok: true,
      messages: 10,
      unseen: 2,
      uidNext: 105
    })
    // Simulate fetchMessages throwing "Command failed"
    vi.spyOn(emailClient, 'fetchMessages').mockRejectedValue(new Error('Command failed'))

    await manager.primeAccount(fakeAccount.id, fakeAccount)
    // Should not throw, and should establish baseline 104 (uidNext - 1)
    expect(manager.lastSeenUids.get(fakeAccount.id)).toBe(104)
    expect(manager.unreadCounts.get(fakeAccount.id)).toBe(2)
  })

  it('leaves baseline unset on catastrophic connection failure so the next poll retries', async () => {
    const manager = new AccountManager(tmpDir)
    const fakeAccount = { id: 'acc_test_2', email: 'broken@example.com' }

    vi.spyOn(emailClient, 'getMailboxStatus').mockRejectedValue(new Error('Connection refused'))
    vi.spyOn(emailClient, 'fetchMessages').mockRejectedValue(new Error('Connection refused'))

    await manager.primeAccount(fakeAccount.id, fakeAccount)
    expect(manager.lastSeenUids.has(fakeAccount.id)).toBe(false)
  })

  it('coalesces concurrent primeAccount calls per account (single-flight)', async () => {
    const manager = new AccountManager(tmpDir)
    const fakeAccount = { id: 'acc_single', email: 'single@example.com' }

    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const statusSpy = vi.fn(async () => {
      await gate
      return { ok: true, messages: 1, unseen: 1, uidNext: 10 }
    })
    vi.spyOn(emailClient, 'getMailboxStatus').mockImplementation(statusSpy)
    vi.spyOn(emailClient, 'fetchMessages').mockResolvedValue({ messages: [], total: 0, hasMore: false })

    const first = manager.primeAccount(fakeAccount.id, fakeAccount)
    const second = manager.primeAccount(fakeAccount.id, fakeAccount)
    release()
    await Promise.all([first, second])
    expect(statusSpy).toHaveBeenCalledTimes(1)
    expect(manager.lastSeenUids.get(fakeAccount.id)).toBe(9)
  })

  it('dispose clears background timers', () => {
    const manager = new AccountManager(tmpDir)
    manager.startBackgroundPoller()
    manager.scheduleImmediateCheck(50)
    const poll = manager.pollInterval
    const immediate = manager.immediateCheckTimer
    expect(poll).toBeTruthy()
    expect(immediate).toBeTruthy()
    manager.dispose()
    expect(manager.pollInterval).toBeNull()
    expect(manager.immediateCheckTimer).toBeNull()
  })

  it('skips redundant 50-message fetch during primeAccount when STATUS already provides uidNext', async () => {
    const manager = new AccountManager(tmpDir)
    const fakeAccount = { id: 'acc_fast_prime', email: 'fast@example.com' }

    vi.spyOn(emailClient, 'getMailboxStatus').mockResolvedValue({
      ok: true,
      messages: 42,
      unseen: 3,
      uidNext: 201
    })
    const fetchSpy = vi.fn(async () => ({ messages: [], total: 0, hasMore: false }))
    vi.spyOn(emailClient, 'fetchMessages').mockImplementation(fetchSpy)

    await manager.primeAccount(fakeAccount.id, fakeAccount)
    expect(manager.lastSeenUids.get(fakeAccount.id)).toBe(200)
    expect(manager.unreadCounts.get(fakeAccount.id)).toBe(3)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('emits onNewEmail immediately when foreground INBOX listing observes a newer UID', async () => {
    const manager = new AccountManager(tmpDir)
    const fakeAccount = { id: 'acc_fg', email: 'fg@example.com' }
    manager.accounts.set(fakeAccount.id, fakeAccount)
    manager.lastSeenUids.set(fakeAccount.id, 100)

    const events: NewEmailEvent[] = []
    manager.setOnNewEmail((evt) => events.push(evt))

    await manager.observeFetchedInboxMessages(fakeAccount.id, [
      { id: '102', uid: 102, subject: 'Newest arrival', from: { name: 'Alice', address: 'alice@example.com' } },
      { id: '101', uid: 101, subject: 'First arrival', from: { name: 'Bob', address: 'bob@example.com' } },
      { id: '100', uid: 100, subject: 'Already seen', from: { name: 'Old', address: 'old@example.com' } }
    ])

    expect(manager.lastSeenUids.get(fakeAccount.id)).toBe(102)
    expect(events.map((e) => e.email.uid)).toEqual([101, 102])

    // Calling again with the same messages does not emit duplicate notifications
    await manager.observeFetchedInboxMessages(fakeAccount.id, [
      { id: '102', uid: 102, subject: 'Newest arrival', from: { name: 'Alice', address: 'alice@example.com' } }
    ])
    expect(events).toHaveLength(2)
  })
})
