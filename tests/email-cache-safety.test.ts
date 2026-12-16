import { afterEach, describe, expect, it } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

const {
  setAttachmentsBaseDir,
  allocateAttachmentFileName,
  sanitizeAttachmentFileName,
  getMessageCacheDir,
  getLegacyMessageCacheDir,
  migrateLegacyMessageCache,
  findTrashFolderInList,
  findDraftsFolderInList,
  MAX_INLINE_IMAGE_BYTES,
  MAX_INLINE_PDF_BYTES
} = require('../email-client.ts')

const tmpDirs: string[] = []
function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tmpDirs.push(dir)
  return dir
}

afterEach(() => {
  setAttachmentsBaseDir(null)
  for (const dir of tmpDirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {}
  }
})

describe('attachment cache naming safety (BE-08)', () => {
  it('deduplicates duplicate names case-insensitively and preserves extension', () => {
    const used = new Set<string>(['message_parsed.json'])
    expect(allocateAttachmentFileName('report.pdf', used)).toBe('report.pdf')
    expect(allocateAttachmentFileName('Report.PDF', used)).toBe('Report (2).PDF')
    expect(allocateAttachmentFileName('report.pdf', used)).toBe('report (3).pdf')
  })

  it('reserves message_parsed.json and Windows reserved device names', () => {
    expect(sanitizeAttachmentFileName('message_parsed.json')).toBe('_message_parsed.json')
    expect(sanitizeAttachmentFileName('MESSAGE_PARSED.JSON')).toBe('_MESSAGE_PARSED.JSON')
    expect(sanitizeAttachmentFileName('CON.txt')).toBe('_CON.txt')
    expect(sanitizeAttachmentFileName('lpt1')).toBe('_lpt1')
    expect(sanitizeAttachmentFileName('..\\..\\evil<name>.txt')).toBe('evil_name_.txt')
    expect(sanitizeAttachmentFileName('trailing. . ')).toBe('trailing')
  })

  it('caps inline image payloads below the PDF cap', () => {
    expect(MAX_INLINE_IMAGE_BYTES).toBeGreaterThan(0)
    expect(MAX_INLINE_IMAGE_BYTES).toBeLessThanOrEqual(MAX_INLINE_PDF_BYTES)
  })
})

describe('legacy cache migration and folder lookups (BE-08, BE-25)', () => {
  it('migrates a legacy cache dir only when metadata matches account/folder/uid', () => {
    const base = makeTmp('momai-cache-migrate-')
    setAttachmentsBaseDir(base)
    const account = { id: 'acc_1', email: 'user@example.com' }
    const legacy = getLegacyMessageCacheDir(account, 'INBOX', 42)
    fs.mkdirSync(legacy, { recursive: true })
    fs.writeFileSync(
      path.join(legacy, 'message_parsed.json'),
      JSON.stringify({ id: '42', uid: 42, accountId: 'acc_1', folder: 'INBOX' }),
      'utf8'
    )
    const target = getMessageCacheDir(account, 'INBOX', 42, 5)
    expect(migrateLegacyMessageCache(account, 'INBOX', 42, target)).toBe(true)
    expect(fs.existsSync(path.join(target, 'message_parsed.json'))).toBe(true)
    expect(fs.existsSync(legacy)).toBe(false)
  })

  it('leaves a colliding legacy cache dir untouched instead of leaking another account body', () => {
    const base = makeTmp('momai-cache-orphan-')
    setAttachmentsBaseDir(base)
    const owner = { email: 'other+tag@example.com' }
    const colliding = { email: 'other_tag@example.com' }
    const legacy = getLegacyMessageCacheDir(owner, 'INBOX', 7)
    fs.mkdirSync(legacy, { recursive: true })
    fs.writeFileSync(
      path.join(legacy, 'message_parsed.json'),
      JSON.stringify({ id: '7', uid: 7, accountId: 'acc_other', folder: 'INBOX' }),
      'utf8'
    )
    const target = getMessageCacheDir(colliding, 'INBOX', 7, 1)
    expect(migrateLegacyMessageCache(colliding, 'INBOX', 7, target)).toBe(false)
    expect(fs.existsSync(legacy)).toBe(true)
    expect(fs.existsSync(target)).toBe(false)
  })

  it('selects Trash by specialUse or exact localized name, never substring', () => {
    expect(
      findTrashFolderInList([
        { path: 'Trash Archive', specialUse: '' },
        { path: '[Gmail]/Lixeira', specialUse: '\\Trash' }
      ])?.path
    ).toBe('[Gmail]/Lixeira')
    expect(findTrashFolderInList([{ path: 'Lixeira' }])?.path).toBe('Lixeira')
    expect(findTrashFolderInList([{ path: 'My Trash Stuff' }])).toBeNull()
    expect(findTrashFolderInList([{ path: 'Not In Box' }])).toBeNull()
  })

  it('keeps exact drafts matching without substring heuristics', () => {
    expect(findDraftsFolderInList([{ path: 'Draft Backup' }])).toBeNull()
    expect(findDraftsFolderInList([{ path: 'Rascunhos', name: 'Rascunhos' }])).toBe('Rascunhos')
  })
})
