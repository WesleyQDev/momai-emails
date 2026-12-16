import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

const { findRuntimeScript, generateDocumentThumbnail } = require('../email-client.ts')

describe('findRuntimeScript', () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'momai-emails-scripts-'))
  })

  afterEach(() => {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    } catch {}
  })

  it('resolves a script shipped under dist/scripts (packaged layout)', () => {
    const distScripts = path.join(tmpDir, 'dist', 'scripts')
    fs.mkdirSync(distScripts, { recursive: true })
    fs.writeFileSync(path.join(distScripts, 'save-attachment-dialog.ps1'), '# dialog', 'utf8')
    expect(findRuntimeScript('save-attachment-dialog.ps1', [tmpDir])).toBe(
      path.join(distScripts, 'save-attachment-dialog.ps1')
    )
  })

  it('resolves a script from the root scripts/ layout (dev checkout)', () => {
    const rootScripts = path.join(tmpDir, 'scripts')
    fs.mkdirSync(rootScripts, { recursive: true })
    fs.writeFileSync(path.join(rootScripts, 'render-pdf-thumb.ps1'), '# pdf', 'utf8')
    expect(findRuntimeScript('render-pdf-thumb.ps1', [tmpDir])).toBe(
      path.join(rootScripts, 'render-pdf-thumb.ps1')
    )
  })

  it('returns null when the script is absent or the name is not a single file name', () => {
    expect(findRuntimeScript('missing.ps1', [tmpDir])).toBeNull()
    expect(findRuntimeScript('', [tmpDir])).toBeNull()
    expect(findRuntimeScript('../outside.ps1', [tmpDir])).toBeNull()
    expect(findRuntimeScript('..\\outside.ps1', [tmpDir])).toBeNull()
  })
})

describe('generateDocumentThumbnail platform guard', () => {
  it('returns null off Windows without spawning PowerShell', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'momai-emails-thumb-'))
    const pdf = path.join(dir, 'doc.pdf')
    fs.writeFileSync(pdf, '%PDF-fake', 'utf8')
    const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')
    Object.defineProperty(process, 'platform', { value: 'linux' })
    try {
      expect(await generateDocumentThumbnail(pdf)).toBeNull()
      // The Windows renderer marks failures with a `.thumb.failed` file;
      // the guard must short-circuit before any render attempt.
      expect(fs.existsSync(`${pdf}.thumb.failed`)).toBe(false)
      expect(fs.existsSync(`${pdf}.thumb.png`)).toBe(false)
    } finally {
      if (descriptor) Object.defineProperty(process, 'platform', descriptor)
      try {
        fs.rmSync(dir, { recursive: true, force: true })
      } catch {}
    }
  })
})
