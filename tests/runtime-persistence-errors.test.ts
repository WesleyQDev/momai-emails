import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

describe('worker tool persistence error propagation (BE-04, BE-10, BE-20)', () => {
  let tmpDir: string
  let runtime: any
  let intervalSpy: any
  let originalStorageDir: string | undefined
  let originalProcessSend: any
  const addedListeners: Array<{ event: string; listener: (...args: any[]) => void }> = []

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'momai-emails-runtime-'))
    originalStorageDir = process.env.MOMAI_EXTENSION_STORAGE_DIR
    process.env.MOMAI_EXTENSION_STORAGE_DIR = tmpDir
    originalProcessSend = (process as any).send
    ;(process as any).send = undefined

    // Make the accounts read fail deterministically so loading does not look like "no accounts".
    fs.mkdirSync(path.join(tmpDir, 'accounts.json.enc'))
    // Make notify-prefs writes fail by occupying the target path with a directory.
    fs.mkdirSync(path.join(tmpDir, 'notify-prefs.json'))

    const watchedEvents = ['message', 'uncaughtException', 'unhandledRejection']
    const before = new Map<string, Set<Function>>(
      watchedEvents.map((event) => [event, new Set(process.listeners(event as any))])
    )
    intervalSpy = vi.spyOn(globalThis, 'setInterval').mockImplementation((() => 0) as any)

    runtime = require('../runtime.ts')

    for (const event of watchedEvents) {
      const previous = before.get(event)!
      for (const listener of process.listeners(event as any)) {
        if (!previous.has(listener)) {
          addedListeners.push({ event, listener: listener as any })
        }
      }
    }
    // Let the background initialize() settle on the same failed load promise.
    await runtime.executeTool('list_accounts')
  })

  afterAll(() => {
    for (const { event, listener } of addedListeners) {
      process.removeListener(event as any, listener as any)
    }
    intervalSpy?.mockRestore()
    ;(process as any).send = originalProcessSend
    if (originalStorageDir === undefined) delete process.env.MOMAI_EXTENSION_STORAGE_DIR
    else process.env.MOMAI_EXTENSION_STORAGE_DIR = originalStorageDir
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    } catch {}
  })

  it('reports account storage load failure instead of returning an empty account list', async () => {
    const res = await runtime.executeTool('list_accounts')
    expect(res.ok).toBe(false)
    expect(res.errorCode).toBe('storage_unavailable')
    expect(res.error).toBeTruthy()
    expect(res.accounts).toEqual([])
  })

  it('refuses add_account when stored accounts could not be loaded', async () => {
    const res = await runtime.executeTool('add_account', {
      email: 'runtime@example.com',
      password: 'secret'
    })
    expect(res.ok).toBe(false)
    expect(res.persisted).toBe(false)
    expect(res.errorCode).toBe('storage_unavailable')
  })

  it('returns ok:false/persisted:false when notification prefs cannot be saved', async () => {
    const res = await runtime.executeTool('set_notification_prefs', { primaryOnly: false })
    expect(res.ok).toBe(false)
    expect(res.persisted).toBe(false)
    expect(String(res.error)).toMatch(/preferências de notificação/i)
  })
})
