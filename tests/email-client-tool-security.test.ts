import { afterEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

const {
  setAttachmentsBaseDir,
  getAttachmentsBaseDir,
  prepareOutgoingAttachments,
  resolveSafeAttachmentPath,
  isBlockedAttachmentExtension,
  findAttachmentForFilename,
  openFileWithDefaultApp,
  parseUidIdentifier,
  resolveUidInMailbox,
  sanitizeEmailHtmlForStorage,
  validateMailServerConfig,
  isPrivateOrLocalHost,
  buildImapClientOptions,
  buildSmtpTransportOptions,
  sendEmail,
  saveDraft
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

describe('outgoing attachment path safety (BE-01, MD-06)', () => {
  it('accepts content and base64Data without touching the filesystem', () => {
    const res = prepareOutgoingAttachments([
      { filename: 'a.txt', content: Buffer.from('hello').toString('base64'), contentId: 'cid-1' },
      { filename: 'b.txt', base64Data: 'data:text/plain;base64,d29ybGQ=' }
    ])
    expect(res.ok).toBe(true)
    expect(res.items).toHaveLength(2)
    expect(res.items[0].content.toString('utf8')).toBe('hello')
    expect(res.items[0].cid).toBe('cid-1')
    expect(res.items[1].content.toString('utf8')).toBe('world')
  })

  it('rejects arbitrary local paths and accepts files inside the attachment cache', () => {
    const base = makeTmp('momai-att-base-')
    const outsideDir = makeTmp('momai-att-out-')
    const outsideFile = path.join(outsideDir, 'secret.txt')
    fs.writeFileSync(outsideFile, 'secret', 'utf8')
    const insideFile = path.join(base, 'report.txt')
    fs.writeFileSync(insideFile, 'report', 'utf8')
    setAttachmentsBaseDir(base)

    const rejectedOutside = prepareOutgoingAttachments([{ filename: 'secret.txt', path: outsideFile }])
    expect(rejectedOutside.ok).toBe(false)
    expect(rejectedOutside.error).toMatch(/cache de anexos/i)

    const rejectedTraversal = resolveSafeAttachmentPath({ localPath: path.join(base, '..', path.basename(outsideFile)) })
    expect(rejectedTraversal.ok).toBe(false)

    const accepted = prepareOutgoingAttachments([{ filename: 'report.txt', localPath: insideFile }])
    expect(accepted.ok).toBe(true)
    expect(accepted.items[0].path).toBe(fs.realpathSync(insideFile))
  })

  it('rejects unsafe attachment paths at sendEmail/saveDraft boundaries before any SMTP/IMAP work', async () => {
    const base = makeTmp('momai-att-base2-')
    const outsideFile = path.join(makeTmp('momai-att-out2-'), 'loot.txt')
    fs.writeFileSync(outsideFile, 'loot', 'utf8')
    setAttachmentsBaseDir(base)
    const account = {
      email: 'sender@example.com',
      password: 'pw',
      imap: { host: 'imap.example.com', port: 993, secure: true },
      smtp: { host: 'smtp.example.com', port: 465, secure: true }
    }

    const sent = await sendEmail(account, {
      to: 'dest@example.com',
      subject: 's',
      body: 'b',
      attachments: [{ filename: 'loot.txt', path: outsideFile }]
    })
    expect(sent.ok).toBe(false)
    expect(sent.error).toMatch(/cache de anexos/i)

    const drafted = await saveDraft(account, {
      to: 'dest@example.com',
      subject: 's',
      body: 'b',
      attachments: [{ filename: 'loot.txt', localPath: outsideFile }]
    })
    expect(drafted.ok).toBe(false)
    expect(drafted.error).toMatch(/cache de anexos/i)
  })
})

describe('attachment opening guards (BE-07)', () => {
  it('blocks executable and script extensions', async () => {
    for (const name of ['evil.exe', 'script.ps1', 'run.bat', 'shortcut.lnk', 'page.hta', 'payload.js', 'win.scr']) {
      expect(isBlockedAttachmentExtension(name), name).toBe(true)
    }
    expect(isBlockedAttachmentExtension('report.pdf')).toBe(false)
    expect(isBlockedAttachmentExtension('photo.PNG')).toBe(false)

    const dir = makeTmp('momai-open-')
    const exe = path.join(dir, 'evil.exe')
    fs.writeFileSync(exe, 'MZ', 'utf8')
    const res = await openFileWithDefaultApp(exe)
    expect(res.ok).toBe(false)
    expect(res.error).toMatch(/seguran|execut/i)
  })

  it('matches attachments strictly by name instead of falling back to the first one', () => {
    const attachments = [
      { filename: 'first.pdf' },
      { filename: 'Report.PDF' },
      { filename: 'other.txt' }
    ]
    expect(findAttachmentForFilename(attachments, 'report.pdf')?.filename).toBe('Report.PDF')
    expect(findAttachmentForFilename(attachments, 'missing.pdf')).toBeNull()
    expect(findAttachmentForFilename(attachments)?.filename).toBe('first.pdf')
  })
})

describe('message identifier resolution (BE-06, MD-04)', () => {
  it('parses only strict positive integer UIDs', () => {
    expect(parseUidIdentifier(42)).toBe(42)
    expect(parseUidIdentifier(' 42 ')).toBe(42)
    for (const bad of ['123abc', '<abc@x>', '0', '-1', '1.5', '', ' ', null, undefined, 0, -2, 1.2, NaN]) {
      expect(parseUidIdentifier(bad), String(bad)).toBeNull()
    }
  })

  it('resolves Message-ID headers via IMAP search and never parses junk as a UID', async () => {
    const search = vi.fn(async () => [77])
    const client = { search }
    expect(await resolveUidInMailbox(client, '<abc@example.com>', 'mensagem')).toBe(77)
    expect(search).toHaveBeenCalledWith(
      { header: ['message-id', '<abc@example.com>'] },
      { uid: true }
    )

    search.mockClear()
    expect(await resolveUidInMailbox(client, '12', 'mensagem')).toBe(12)
    expect(search).not.toHaveBeenCalled()

    // Non-numeric junk is never parsed as a UID and only resolves if the
    // literal header lookup actually finds a message.
    search.mockResolvedValueOnce([])
    expect(await resolveUidInMailbox(client, '123abc', 'mensagem')).toBeNull()
    expect(search).toHaveBeenCalledWith({ header: ['message-id', '123abc'] }, { uid: true })
    expect(await resolveUidInMailbox(client, '', 'mensagem')).toBeNull()
  })
})

describe('backend HTML sanitizer (BE-15)', () => {
  it('removes scripts, event handlers and dangerous URL schemes while keeping safe markup', () => {
    const dirty = [
      '<div onclick="alert(1)"><script>alert(2)</script><b>Hi</b></div>',
      '<img src="x" onerror="alert(3)">',
      '<img src="data:image/png;base64,AAAA" alt="ok">',
      '<a href="javascript:alert(4)">bad</a>',
      '<a href="https://example.com?a=1&b=2">good</a>',
      '<iframe src="https://evil.example"></iframe>',
      '<svg onload="alert(5)"><circle /></svg>',
      '<div style="background:url(javascript:alert(6));color:red">styled</div>',
      '<style>.a{color:red}@import url(https://evil);.b{background:url(javascript:x)}</style>'
    ].join('')

    const clean = sanitizeEmailHtmlForStorage(dirty)
    expect(clean).not.toMatch(/<script/i)
    expect(clean).not.toMatch(/onerror|onclick|onload/i)
    expect(clean).not.toMatch(/javascript:/i)
    expect(clean).not.toMatch(/<iframe|<svg/i)
    expect(clean).not.toMatch(/@import/i)
    expect(clean).toContain('<b>Hi</b>')
    expect(clean).toContain('data:image/png;base64,AAAA')
    expect(clean).toContain('https://example.com?a=1&amp;b=2')
    expect(clean).toContain('color:red')
  })
})

describe('custom server validation (BE-13)', () => {
  it('validates ports and blocks loopback/private/link-local hosts without opt-in', () => {
    expect(validateMailServerConfig('IMAP', { host: 'imap.example.com', port: 993, secure: true })).toBeNull()
    expect(validateMailServerConfig('SMTP', { host: 'smtp.example.com', port: 587, secure: false }, {})).toBeNull()
    expect(validateMailServerConfig('IMAP', { host: '', port: 993 })).toMatch(/servidor imap/i)
    expect(validateMailServerConfig('IMAP', { host: 'bad host', port: 993 })).toMatch(/inválido/i)
    expect(validateMailServerConfig('IMAP', { host: 'imap.example.com', port: 0 })).toMatch(/porta/i)
    expect(validateMailServerConfig('IMAP', { host: 'imap.example.com', port: 65536 })).toMatch(/porta/i)
    expect(validateMailServerConfig('IMAP', { host: 'imap.example.com', port: 993.5 })).toMatch(/porta/i)

    for (const host of ['localhost', '127.0.0.1', '10.0.0.2', '192.168.1.5', '169.254.1.1', '::1', 'fe80::1']) {
      expect(isPrivateOrLocalHost(host), host).toBe(true)
      expect(
        validateMailServerConfig('IMAP', { host, port: 993, secure: true }),
        host
      ).toMatch(/allowPrivateHost/i)
      expect(
        validateMailServerConfig('IMAP', { host, port: 993, secure: true }, { allowPrivateHost: true }),
        host
      ).toBeNull()
    }
  })

  it('rejects invalid ports in transport builders', () => {
    const account = {
      email: 'user@example.com',
      password: 'secret',
      imap: { host: 'imap.example.com', port: 70000, secure: true },
      smtp: { host: 'smtp.example.com', port: 0, secure: false }
    }
    expect(() => buildImapClientOptions(account)).toThrow(/porta imap/i)
    expect(() => buildSmtpTransportOptions(account)).toThrow(/porta smtp/i)
  })

  it('uses requireTLS true by default on plaintext SMTP and respects explicit opt-out', () => {
    const base = {
      email: 'user@example.com',
      password: 'secret',
      imap: { host: 'imap.example.com', port: 993, secure: true }
    }
    expect(
      buildSmtpTransportOptions({ ...base, smtp: { host: 'smtp.example.com', port: 587, secure: false } })
        .requireTLS
    ).toBe(true)
    expect(
      buildSmtpTransportOptions({
        ...base,
        smtp: { host: 'smtp.example.com', port: 587, secure: false, requireTLS: false }
      }).requireTLS
    ).toBe(false)
  })
})

describe('backend HTML sanitizer entity handling (BE-15)', () => {
  it('does not double-escape &amp; in attribute URLs', () => {
    const html =
      '<a href="https://example.com/job?a=1&amp;b=2">Link</a>' +
      '<img src="https://media.licdn.com/a.jpg?e=1&amp;t=abc" alt="x">' +
      '<td style="background-image:url(https://cdn.example.com/bg.png?x=1&amp;y=2)">cell</td>'
    const safe = sanitizeEmailHtmlForStorage(html)
    expect(safe).toContain('href="https://example.com/job?a=1&amp;b=2"')
    expect(safe).toContain('src="https://media.licdn.com/a.jpg?e=1&amp;t=abc"')
    expect(safe).toContain('background-image:url(https://cdn.example.com/bg.png?x=1&amp;y=2)')
    expect(safe).not.toContain('&amp;amp;')
  })
})
