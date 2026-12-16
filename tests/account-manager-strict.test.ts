import { describe, expect, it, afterEach } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

const { AccountManager } = require('../account-manager.ts')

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

describe('AccountManager account resolution and notification prefs', () => {
  const tmpDirs: string[] = []

  function makeManager() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'momai-emails-strict-'))
    tmpDirs.push(dir)
    return new AccountManager(dir, { storage: memoryStorage() })
  }

  afterEach(() => {
    for (const dir of tmpDirs.splice(0)) {
      try {
        fs.rmSync(dir, { recursive: true, force: true })
      } catch {}
    }
  })

  it('does not fall back to another account when the explicit id is missing', () => {
    const manager = makeManager()
    manager.accounts.set('acc_a', { id: 'acc_a', email: 'a@example.com' })
    manager.activeAccountId = 'acc_a'

    expect(manager.getAccountForTool('acc_missing')).toBeNull()
    expect(manager.getAccountForTool('acc_a')?.id).toBe('acc_a')
    expect(manager.getAccountForTool()?.id).toBe('acc_a')
  })

  it('resolves an account by e-mail as documented in the tool contract', () => {
    const manager = makeManager()
    manager.accounts.set('acc_a', { id: 'acc_a', email: 'A@Example.com' })

    expect(manager.getAccountForTool('a@example.com')?.id).toBe('acc_a')
    expect(manager.getAccountForTool('someone@else.com')).toBeNull()
  })

  it('getAccount returns null for an unknown explicit id instead of falling back to another account (BE-26)', () => {
    const manager = makeManager()
    manager.accounts.set('acc_a', { id: 'acc_a', email: 'a@example.com' })
    manager.activeAccountId = 'acc_a'

    expect(manager.getAccount('acc_missing')).toBeNull()
    expect(manager.getAccount('acc_a')?.id).toBe('acc_a')
    expect(manager.getAccount()?.id).toBe('acc_a')
  })

  it('round-trips the native notifications switch', async () => {
    const manager = makeManager()
    expect((await manager.getNotificationPrefs()).notificationsEnabled).toBe(true)
    expect((await manager.getNotificationPrefs()).notificationsAudioEnabled).toBe(true)

    await manager.setNotificationPrefs({ notificationsEnabled: false, notificationsAudioEnabled: false })
    expect((await manager.getNotificationPrefs()).notificationsEnabled).toBe(false)
    expect((await manager.getNotificationPrefs()).notificationsAudioEnabled).toBe(false)

    await manager.setNotificationPrefs({ notificationsEnabled: true, notificationsAudioEnabled: true })
    expect((await manager.getNotificationPrefs()).notificationsEnabled).toBe(true)
    expect((await manager.getNotificationPrefs()).notificationsAudioEnabled).toBe(true)
  })

  it('caches notification prefs in memory and invalidates on set (BE-19)', async () => {
    const storage = memoryStorage()
    const originalGet = storage.get.bind(storage)
    let getCalls = 0
    storage.get = async (key: string) => {
      if (key === 'notify-prefs') getCalls += 1
      return originalGet(key)
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'momai-emails-strict-'))
    tmpDirs.push(dir)
    const manager = new AccountManager(dir, { storage })

    await manager.getNotificationPrefs()
    await manager.getNotificationPrefs()
    expect(getCalls).toBe(1)

    await manager.setNotificationPrefs({ primaryOnly: false })
    expect(getCalls).toBe(1)
    expect((await manager.getNotificationPrefs()).primaryOnly).toBe(false)

    const fresh = new AccountManager(dir, { storage })
    expect((await fresh.getNotificationPrefs()).primaryOnly).toBe(false)
  })
})
