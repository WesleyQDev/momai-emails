import { describe, it, expect, afterEach } from 'vitest'
import * as crypto from 'node:crypto'
import * as path from 'node:path'
const { getMessageCacheDir, setAttachmentsBaseDir } = require('../email-client.ts')

function segment(value: string): string {
  const readable = value.toLowerCase().replace(/[^a-z0-9_-]/g, '_').slice(0, 48) || 'x'
  const hash = crypto.createHash('sha256').update(value).digest('hex').slice(0, 12)
  return `${readable}-${hash}`
}

describe('getMessageCacheDir (collision-safe, folder/UIDVALIDITY-scoped cache)', () => {
  afterEach(() => {
    setAttachmentsBaseDir(null)
  })

  it('scopes the message cache by account, folder, UIDVALIDITY and uid', () => {
    setAttachmentsBaseDir(path.join('C:', 'cache'))
    const account = { email: 'User@Example.com' }

    expect(getMessageCacheDir(account, 'INBOX', 42, 7)).toBe(
      path.join('C:', 'cache', segment('user@example.com'), segment('INBOX'), 'v7', segment('42'))
    )
    expect(getMessageCacheDir(account, 'Sent', 42, 7)).not.toBe(
      getMessageCacheDir(account, 'INBOX', 42, 7)
    )
    expect(getMessageCacheDir(account, 'INBOX', 42, 7)).not.toBe(
      getMessageCacheDir(account, 'INBOX', 42, 8)
    )
  })

  it('prevents collisions between values that the old lossy sanitizer mapped to the same segment', () => {
    setAttachmentsBaseDir(path.join('C:', 'cache'))
    const a = getMessageCacheDir({ email: 'a+b@x.test' }, 'INBOX', 1)
    const b = getMessageCacheDir({ email: 'a_b@x.test' }, 'INBOX', 1)
    expect(a).not.toBe(b)
  })

  it('sanitizes folder paths and message ids into portable hashed segments', () => {
    setAttachmentsBaseDir(path.join('C:', 'cache'))
    const dir = getMessageCacheDir({ id: 'acc_1' }, '[Gmail]/Todos os E-mails', '<abc@x>', 99)
    const segments = path.relative(path.join('C:', 'cache'), dir).split(path.sep)
    expect(segments).toHaveLength(4)
    expect(segments[1]).toBe(segment('[Gmail]/Todos os E-mails'))
    expect(segments[2]).toBe('v99')
    expect(segments[3]).toBe(segment('<abc@x>'))
    for (const part of segments) {
      expect(part).not.toMatch(/[<>/\\:]/)
    }
  })

  it('falls back to stable defaults for missing values', () => {
    setAttachmentsBaseDir(path.join('C:', 'cache'))
    expect(getMessageCacheDir({}, '', '')).toBe(
      path.join('C:', 'cache', segment('default'), segment('inbox'), 'v0', segment('unknown'))
    )
  })
})
