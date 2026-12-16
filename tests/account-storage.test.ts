import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type { AccountManagerModule } from './helpers/worker-test-types'
import { createFakeHostStorage } from './helpers/fake-storage'

const { AccountManager, fetchAccountAvatar } = require('../account-manager.ts') as AccountManagerModule

interface MockFetchResponse {
  ok: boolean
  status: number
  headers: { get: (name: string) => string }
  json?: () => Promise<unknown>
  arrayBuffer?: () => Promise<ArrayBuffer>
}

describe('AccountManager host storage migration', () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'momai-emails-acct-'))
  })

  afterEach(() => {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    } catch {}
  })

  it('persists notification prefs through injected host storage without touching JSON files', async () => {
    const storage = createFakeHostStorage()
    const manager = new AccountManager(tmpDir, { storage })
    const prefs = await manager.setNotificationPrefs({ primaryOnly: false, unreadWindowHours: 24 })
    expect(prefs.primaryOnly).toBe(false)
    expect(storage.map.has('notify-prefs')).toBe(true)
    expect(fs.existsSync(path.join(tmpDir, 'notify-prefs.json'))).toBe(false)
    expect(await manager.getNotificationPrefs()).toEqual(prefs)
  })

  it('imports legacy notify-prefs.json into host storage once', async () => {
    fs.writeFileSync(
      path.join(tmpDir, 'notify-prefs.json'),
      JSON.stringify({ primaryOnly: false, unreadWindowHours: 24 }),
      'utf8'
    )
    const storage = createFakeHostStorage()
    const manager = new AccountManager(tmpDir, { storage })
    const prefs = await manager.getNotificationPrefs()
    expect(prefs.primaryOnly).toBe(false)
    expect(storage.map.has('notify-prefs')).toBe(true)
  })

  it('persists a custom avatar through host storage across restarts', async () => {
    const storage = createFakeHostStorage()
    const manager = new AccountManager(tmpDir, { storage })
    const avatar = `data:image/jpeg;base64,${'A'.repeat(20_000)}`
    expect(await manager.setAvatar('acc_1', avatar)).toBe(true)
    expect(await manager.getAvatar('acc_1')).toBe(avatar)
    const fresh = new AccountManager(tmpDir, { storage })
    expect(await fresh.getAvatar('acc_1')).toBe(avatar)
    await fresh.removeAvatar('acc_1')
    expect(await fresh.getAvatar('acc_1')).toBeNull()
  })

  it('rejects oversized or non-image avatars instead of storing them', async () => {
    const storage = createFakeHostStorage()
    const manager = new AccountManager(tmpDir, { storage })
    expect(await manager.setAvatar('acc_1', 'not-a-data-url')).toBe(false)
    expect(await manager.setAvatar('acc_1', `data:image/jpeg;base64,${'A'.repeat(1_500_000)}`)).toBe(false)
    expect(await manager.getAvatar('acc_1')).toBeNull()
  })

  it('preserves avatar when account is removed so reconnecting restores the profile photo', async () => {
    const storage = createFakeHostStorage()
    const manager = new AccountManager(tmpDir, { storage })
    const avatar = `data:image/jpeg;base64,${'A'.repeat(20_000)}`
    await manager.setAvatar('acc_1', avatar)
    expect(await manager.getAvatar('acc_1')).toBe(avatar)

    // Simulating account removal
    manager.accounts.set('acc_1', { id: 'acc_1', email: 'test@example.com' })
    await manager.removeAccount('acc_1')

    // Avatar must remain available for when account is reconnected
    expect(await manager.getAvatar('acc_1')).toBe(avatar)
  })

  it('automatically resolves and persists the original account avatar when connecting or querying an account', async () => {
    const samplePng = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64'
    )
    const mockFetch = async (url: string): Promise<MockFetchResponse> => {
      if (url.includes('gravatar.com')) {
        return { ok: false, status: 404, headers: { get: () => 'text/plain' } }
      }
      if (url.includes('libravatar.org')) {
        return { ok: false, status: 404, headers: { get: () => 'text/plain' } }
      }
      if (url.includes('api.github.com/search/users')) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          json: async () => ({ items: [] })
        }
      }
      if (url.includes('api.github.com/search/commits')) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          json: async () => ({
            items: [
              {
                commit: { author: { email: 'user@gmail.com' } },
                author: { type: 'User', avatar_url: 'https://avatars.githubusercontent.com/u/123?v=4' }
              }
            ]
          })
        }
      }
      if (url.includes('avatars.githubusercontent.com')) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'image/png' },
          arrayBuffer: async () =>
            samplePng.buffer.slice(samplePng.byteOffset, samplePng.byteOffset + samplePng.byteLength) as ArrayBuffer
        }
      }
      return { ok: false, status: 404, headers: { get: () => 'text/plain' } }
    }
    const fetchImpl = mockFetch as unknown as typeof fetch

    const resolved = await fetchAccountAvatar('user@gmail.com', fetchImpl)
    expect(resolved).toBe(`data:image/png;base64,${samplePng.toString('base64')}`)

    const storage = createFakeHostStorage()
    const manager = new AccountManager(tmpDir, {
      storage,
      avatarFetcher: (email: string) => fetchAccountAvatar(email, fetchImpl)
    })
    manager.accounts.set('acc_user', { id: 'acc_user', email: 'user@gmail.com', active: true })

    const fetched = await manager.getAvatar('acc_user')
    expect(fetched).toBe(resolved)
    expect(storage.map.get('avatar_acc_user')).toBe(resolved)
    expect(manager.getPublicAccounts()[0].avatar).toBe(resolved)
  })

  it('rejects avatar account ids that are not a single safe segment (legacy file mode)', async () => {
    const manager = new AccountManager(tmpDir)
    const avatar = `data:image/jpeg;base64,${'A'.repeat(20_000)}`
    const evilName = `momai-emails-evil-${process.pid}`
    // Where the pre-fix legacy path (`avatar_<id>.txt`) would have escaped to.
    const sentinel = path.join(path.dirname(tmpDir), `${evilName}.txt`)
    fs.writeFileSync(sentinel, 'sentinel', 'utf8')
    try {
      expect(await manager.setAvatar(`../../${evilName}`, avatar)).toBe(false)
      expect(await manager.getAvatar(`../../${evilName}`)).toBeNull()
      await manager.removeAvatar(`../../${evilName}`)
      expect(fs.readFileSync(sentinel, 'utf8')).toBe('sentinel')
      // Backslash separators and traversal segments are rejected too.
      expect(await manager.setAvatar(`..\\${evilName}`, avatar)).toBe(false)
      expect(await manager.setAvatar('..', avatar)).toBe(false)
      expect(fs.readdirSync(tmpDir).filter((f) => f.startsWith('avatar_'))).toEqual([])
    } finally {
      try {
        fs.rmSync(sentinel, { force: true })
      } catch {}
    }
  })

  it('still persists legacy avatar files for a normal single-segment id', async () => {
    const manager = new AccountManager(tmpDir)
    const avatar = `data:image/jpeg;base64,${'A'.repeat(20_000)}`
    expect(await manager.setAvatar('acc_leg1', avatar)).toBe(true)
    expect(fs.readFileSync(path.join(tmpDir, 'avatar_acc_leg1.txt'), 'utf8')).toBe(avatar)
    const fresh = new AccountManager(tmpDir)
    expect(await fresh.getAvatar('acc_leg1')).toBe(avatar)
  })

  it('rejects avatar writes for unknown accounts once accounts are loaded', async () => {
    const manager = new AccountManager(tmpDir)
    manager.accountsLoaded = true
    const avatar = `data:image/jpeg;base64,${'A'.repeat(20_000)}`
    expect(await manager.setAvatar('acc_ghost', avatar)).toBe(false)
    expect(await manager.getAvatar('acc_ghost')).toBeNull()
    manager.accounts.set('acc_real', { id: 'acc_real', email: 'real@example.com' })
    expect(await manager.setAvatar('acc_real', avatar)).toBe(true)
    expect(await manager.getAvatar('acc_real')).toBe(avatar)
  })
})
