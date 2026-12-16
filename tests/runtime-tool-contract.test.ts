import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

const { installFakeKeychain } = require('./helpers/fake-keychain.ts')
const emailClient = require('../email-client.ts')

const originalEmailClient = {
  testAccountConnection: emailClient.testAccountConnection,
  sendEmail: emailClient.sendEmail,
  fetchFullMessage: emailClient.fetchFullMessage,
  setMessageReadStatus: emailClient.setMessageReadStatus,
  getMailboxStatus: emailClient.getMailboxStatus,
  fetchMessages: emailClient.fetchMessages
}

describe('worker tool contract, validation and dispatcher (BE-02, BE-06, BE-16, BE-17, BE-27, MD-04/05/06/09)', () => {
  let tmpDir: string
  let runtime: any
  let restoreKeychain: (() => void) | null = null
  let originalProcessSend: any
  let originalStorageDir: string | undefined
  let sentMessages: any[] = []
  const addedListeners: Array<{ event: string; listener: (...args: any[]) => void }> = []

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'momai-emails-runtime-contract-'))
    originalStorageDir = process.env.MOMAI_EXTENSION_STORAGE_DIR
    process.env.MOMAI_EXTENSION_STORAGE_DIR = tmpDir
    originalProcessSend = (process as any).send
    ;(process as any).send = undefined

    emailClient.testAccountConnection = vi.fn(async () => ({ ok: true, imapOk: true, smtpOk: true }))
    const prepareOutgoingAttachments = emailClient.prepareOutgoingAttachments
    emailClient.sendEmail = vi.fn(async (_account: any, payload: any) => {
      const prepared = prepareOutgoingAttachments(payload?.attachments)
      if (!prepared.ok) return { ok: false, error: prepared.error }
      return { ok: true, messageId: '<sent@example.com>' }
    })
    emailClient.fetchFullMessage = vi.fn(async () => ({
      id: '10',
      uid: 10,
      messageId: '<orig@example.com>',
      subject: 'Original subject',
      from: { name: 'Alice', address: 'alice@example.com' },
      to: [{ name: 'Me', address: 'me@example.com' }],
      cc: [],
      text: 'Original body',
      snippet: 'Original body',
      date: '2026-01-01T00:00:00.000Z'
    }))
    emailClient.setMessageReadStatus = vi.fn(async () => true)
    emailClient.getMailboxStatus = vi.fn(async () => ({ ok: false, error: 'offline in test' }))
    emailClient.fetchMessages = vi.fn(async () => ({ messages: [], total: 0, hasMore: false }))

    const watchedEvents = ['message', 'uncaughtException', 'unhandledRejection']
    const before = new Map<string, Set<Function>>(
      watchedEvents.map((event) => [event, new Set(process.listeners(event as any))])
    )

    runtime = require('../runtime.ts')

    for (const event of watchedEvents) {
      const previous = before.get(event)!
      for (const listener of process.listeners(event as any)) {
        if (!previous.has(listener)) {
          addedListeners.push({ event, listener: listener as any })
        }
      }
    }

    // Fake keychain enables real encryption of the local test storage; wrap
    // process.send so worker events are captured while keychain IPC keeps working.
    restoreKeychain = installFakeKeychain()
    const keychainSend = (process as any).send
    ;(process as any).send = (msg: any) => {
      if (msg && (msg.type === 'secure-storage:encrypt' || msg.type === 'secure-storage:decrypt')) {
        return keychainSend(msg)
      }
      sentMessages.push(msg)
      return true
    }

    const added = await runtime.executeTool('add_account', {
      email: 'user@gmail.com',
      password: 'abcd efgh ijkl mnop',
      rememberPassword: true
    })
    expect(added.ok).toBe(true)
    sentMessages = []
  })

  afterAll(() => {
    for (const { event, listener } of addedListeners) {
      process.removeListener(event as any, listener as any)
    }
    restoreKeychain?.()
    for (const [key, value] of Object.entries(originalEmailClient)) {
      emailClient[key] = value
    }
    ;(process as any).send = originalProcessSend
    if (originalStorageDir === undefined) delete process.env.MOMAI_EXTENSION_STORAGE_DIR
    else process.env.MOMAI_EXTENSION_STORAGE_DIR = originalStorageDir
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    } catch {}
  })

  it('denies sensitive/uiOnly handlers via command recursion and assistant origin, while UI direct calls still work', async () => {
    const viaCommand = await runtime.executeTool('command', {
      toolName: 'get_remembered_password',
      args: { email: 'user@gmail.com' }
    })
    expect(viaCommand.ok).toBe(false)
    expect(viaCommand.errorCode).toBe('forbidden_tool')

    const viaCommandAdd = await runtime.executeTool('command', {
      toolName: 'add_account',
      args: { email: 'evil@gmail.com', password: 'x' }
    })
    expect(viaCommandAdd.ok).toBe(false)
    expect(viaCommandAdd.errorCode).toBe('forbidden_tool')

    const nested = await runtime.executeTool('command', {
      toolName: 'command',
      args: { toolName: 'search_emails', args: { query: 'x' } }
    })
    expect(nested.ok).toBe(false)
    expect(nested.errorCode).toBe('forbidden_tool')

    const fromAssistant = await runtime.executeTool(
      'get_remembered_password',
      { email: 'user@gmail.com' },
      { fromAssistant: true }
    )
    expect(fromAssistant.ok).toBe(false)
    expect(fromAssistant.errorCode).toBe('forbidden_tool')

    const fromUi = await runtime.executeTool('get_remembered_password', { email: 'user@gmail.com' })
    expect(fromUi.ok).toBe(true)
    expect(fromUi.password).toBe('abcdefghijklmnop')

    const viaCommandAllowed = await runtime.executeTool('command', {
      toolName: 'search_emails',
      args: {}
    })
    expect(viaCommandAllowed.ok).toBe(false)
    expect(viaCommandAllowed.errorCode).toBe('invalid_arguments')
    expect(viaCommandAllowed.error).toMatch(/query/i)
  })

  it('validates required strings, booleans, queries and message identifiers', async () => {
    const missingBody = await runtime.executeTool('reply_email', { messageId: '<orig@example.com>' })
    expect(missingBody).toMatchObject({ ok: false, errorCode: 'invalid_arguments' })
    expect(missingBody.error).toMatch(/body/i)

    const missingTo = await runtime.executeTool('send_email', { subject: 's', body: 'b' })
    expect(missingTo).toMatchObject({ ok: false, errorCode: 'invalid_arguments' })

    const starred = await runtime.executeTool('toggle_starred', { messageId: '<orig@example.com>' })
    expect(starred).toMatchObject({ ok: false, errorCode: 'invalid_arguments' })
    expect(starred.error).toMatch(/starred/i)

    const emptyQuery = await runtime.executeTool('search_emails', { query: '   ' })
    expect(emptyQuery).toMatchObject({ ok: false, errorCode: 'invalid_arguments' })
    expect(emptyQuery.error).toMatch(/query/i)

    const missingId = await runtime.executeTool('mark_as_read', {})
    expect(missingId).toMatchObject({ ok: false, errorCode: 'invalid_arguments' })

    const badUid = await runtime.executeTool('mark_as_read', { uid: 0 })
    expect(badUid).toMatchObject({ ok: false, errorCode: 'invalid_arguments' })

    const badPort = await runtime.executeTool('test_account', {
      email: 'a@gmail.com',
      password: 'pw',
      imap: { port: 70000 }
    })
    expect(badPort).toMatchObject({ ok: false, errorCode: 'invalid_arguments' })

    const wrongPasswordType = await runtime.executeTool('test_account', { email: 'a@gmail.com', password: 123 })
    expect(wrongPasswordType).toMatchObject({ ok: false, errorCode: 'invalid_arguments' })

    const badAttachmentPath = await runtime.executeTool('send_email', {
      to: 'a@example.com',
      subject: 's',
      body: 'b',
      attachments: [{ filename: 'a.txt', path: 'C:\\Windows\\win.ini' }]
    })
    expect(badAttachmentPath).toMatchObject({ ok: false })
    expect(String(badAttachmentPath.error)).toMatch(/cache de anexos/i)
  })

  it('passes Message-ID/UID identifiers consistently to mutating tools (BE-06)', async () => {
    const byHeader = await runtime.executeTool('mark_as_read', {
      messageId: '<orig@example.com>',
      folder: 'INBOX'
    })
    expect(byHeader.ok).toBe(true)
    expect(emailClient.setMessageReadStatus).toHaveBeenLastCalledWith(
      expect.anything(),
      '<orig@example.com>',
      true,
      'INBOX'
    )

    const byAlias = await runtime.executeTool('mark_as_unread', { uid: 42 })
    expect(byAlias.ok).toBe(true)
    expect(emailClient.setMessageReadStatus).toHaveBeenLastCalledWith(expect.anything(), 42, false, 'INBOX')
  })

  it('merges provider presets in test_account and blocks private hosts without opt-in (BE-13/MD-05)', async () => {
    const mockedTest = emailClient.testAccountConnection as any
    mockedTest.mockClear()
    const gmail = await runtime.executeTool('test_account', { email: 'someone@gmail.com', password: 'pw' })
    expect(gmail.ok).toBe(true)
    expect(mockedTest).toHaveBeenLastCalledWith(
      expect.objectContaining({
        email: 'someone@gmail.com',
        imap: expect.objectContaining({ host: 'imap.gmail.com', port: 993, secure: true }),
        smtp: expect.objectContaining({ host: 'smtp.gmail.com', port: 465, secure: true })
      })
    )

    mockedTest.mockClear()
    const privateHost = await runtime.executeTool('test_account', {
      email: 'custom@example.com',
      password: 'pw',
      imap: { host: '127.0.0.1', port: 993, secure: true },
      smtp: { host: 'smtp.example.com', port: 465, secure: true }
    })
    expect(privateHost.ok).toBe(false)
    expect(privateHost.error).toMatch(/allowPrivateHost/i)
    expect(mockedTest).not.toHaveBeenCalled()

    const optedIn = await runtime.executeTool('test_account', {
      email: 'custom@example.com',
      password: 'pw',
      allowPrivateHost: true,
      imap: { host: '127.0.0.1', port: 993, secure: true },
      smtp: { host: 'smtp.example.com', port: 465, secure: true }
    })
    expect(optedIn.ok).toBe(true)
    expect(mockedTest).toHaveBeenCalledTimes(1)
  })

  it('strips spaces only for app-password providers in test_account config (BE-26)', () => {
    const gmail = runtime.buildTestAccountConfig({ email: 'user@gmail.com', password: 'abcd efgh ijkl mnop' })
    expect(gmail.ok).toBe(true)
    expect(gmail.account.password).toBe('abcdefghijklmnop')

    const custom = runtime.buildTestAccountConfig({
      email: 'user@example.com',
      password: ' pass with spaces ',
      imap: { host: 'imap.example.com', port: 993, secure: true },
      smtp: { host: 'smtp.example.com', port: 465, secure: true }
    })
    expect(custom.ok).toBe(true)
    expect(custom.account.password).toBe(' pass with spaces ')
  })

  it('emits email_sent from send/reply/forward and account_status_changed on add/remove (BE-17)', async () => {
    sentMessages = []
    const sent = await runtime.executeTool('send_email', {
      to: 'dest@example.com',
      subject: 'Hello',
      body: 'Body'
    })
    expect(sent.ok).toBe(true)
    expect(sentMessages).toContainEqual({
      type: 'event',
      eventType: 'email_sent',
      data: {
        accountId: expect.any(String),
        to: 'dest@example.com',
        subject: 'Hello',
        messageId: '<sent@example.com>'
      }
    })

    sentMessages = []
    const replied = await runtime.executeTool('reply_email', {
      messageId: '<orig@example.com>',
      body: 'Thanks'
    })
    expect(replied.ok).toBe(true)
    expect(emailClient.fetchFullMessage).toHaveBeenLastCalledWith(expect.anything(), '<orig@example.com>', 'INBOX')
    expect(sentMessages.some((m) => m.eventType === 'email_sent' && m.data.to === 'alice@example.com')).toBe(true)

    sentMessages = []
    const forwarded = await runtime.executeTool('forward_email', {
      messageId: '<orig@example.com>',
      to: 'bob@example.com'
    })
    expect(forwarded.ok).toBe(true)
    expect(sentMessages.some((m) => m.eventType === 'email_sent' && m.data.to === 'bob@example.com')).toBe(true)

    // Removing a secondary account emits the disconnected status event.
    const second = await runtime.executeTool('add_account', {
      email: 'second@gmail.com',
      password: 'pw'
    })
    expect(second.ok).toBe(true)
    sentMessages = []
    const removed = await runtime.executeTool('remove_account', { accountId: second.account.id })
    expect(removed.ok).toBe(true)
    expect(sentMessages).toContainEqual({
      type: 'event',
      eventType: 'account_status_changed',
      data: { accountId: second.account.id, status: 'disconnected' }
    })
  })
})
