import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

vi.mock('momai:sdk', () => ({ default: {} }))
// Isolate the composer test from the host SDK ContextMenu import.
vi.mock('../src/components/ContextMenu', () => ({ default: () => null }))

import {
  EmailComposer,
  ATTACHMENT_FETCH_TIMEOUT_MS,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENT_FILES,
  MAX_INLINE_IMAGE_BYTES,
  MAX_URL_IMAGE_BYTES,
  getAllowedImageContentType,
  isHttpUrl
} from '../src/components/EmailComposer'

describe('composer attachment guards (UI-05)', () => {
  it('only accepts http(s) URLs for remote attachment ingestion', () => {
    expect(isHttpUrl('https://example.com/image.png')).toBe(true)
    expect(isHttpUrl('  http://example.com/image.png  ')).toBe(true)
    expect(isHttpUrl('data:image/png;base64,AAAA')).toBe(false)
    expect(isHttpUrl('blob:https://example.com/123')).toBe(false)
    expect(isHttpUrl('file:///C:/secret.txt')).toBe(false)
    expect(isHttpUrl('javascript:alert(1)')).toBe(false)
    expect(isHttpUrl('relative/path.png')).toBe(false)
    expect(isHttpUrl('')).toBe(false)
  })

  it('allows only safe image content types', () => {
    expect(getAllowedImageContentType('image/png')).toBe('image/png')
    expect(getAllowedImageContentType('IMAGE/JPEG; charset=binary')).toBe('image/jpeg')
    expect(getAllowedImageContentType('image/jpg')).toBe('image/jpeg')
    expect(getAllowedImageContentType('image/webp')).toBe('image/webp')
    expect(getAllowedImageContentType('text/html')).toBeNull()
    expect(getAllowedImageContentType('application/octet-stream')).toBeNull()
    expect(getAllowedImageContentType('')).toBeNull()
  })

  it('exposes bounded limits and a fetch timeout', () => {
    expect(MAX_ATTACHMENT_FILES).toBeGreaterThan(0)
    expect(MAX_ATTACHMENT_FILES).toBeLessThanOrEqual(50)
    expect(MAX_ATTACHMENT_BYTES).toBeGreaterThan(0)
    expect(MAX_URL_IMAGE_BYTES).toBeGreaterThan(0)
    expect(MAX_URL_IMAGE_BYTES).toBeLessThanOrEqual(MAX_ATTACHMENT_BYTES)
    expect(MAX_INLINE_IMAGE_BYTES).toBeGreaterThan(0)
    expect(ATTACHMENT_FETCH_TIMEOUT_MS).toBeGreaterThan(0)
    expect(ATTACHMENT_FETCH_TIMEOUT_MS).toBeLessThanOrEqual(30_000)
  })
})

describe('composer render', () => {
  it('keeps the rich contentEditable editor and localized labels', () => {
    const markup = renderToStaticMarkup(
      createElement(EmailComposer, {
        isOpen: true,
        accounts: [
          {
            id: 'acc-1',
            name: 'Me',
            email: 'me@example.com',
            provider: 'gmail',
            imap: { host: 'imap.gmail.com', port: 993, secure: true },
            smtp: { host: 'smtp.gmail.com', port: 465, secure: true },
            createdAt: 0,
            updatedAt: 0,
            active: true,
            status: 'connected'
          }
        ],
        activeAccountId: 'acc-1',
        onClose: vi.fn(),
        onSend: vi.fn().mockResolvedValue({ ok: true })
      })
    )

    expect(markup).toContain('contentEditable="true"')
    expect(markup).toContain('Nova Mensagem')
  })
})

// Source-level guards for editor APIs that cannot be exercised without a
// browser DOM in the Node test environment.
describe('EmailComposer editor regressions (UI-02, UI-03, UI-04)', () => {
  const source = readFileSync(
    fileURLToPath(new URL('../src/components/EmailComposer.tsx', import.meta.url)),
    'utf8'
  )

  it('UI-02: intercepts rich paste and sanitizes the body before send/save', () => {
    expect(source).toContain("getData('text/html')")
    expect(source).toContain('sanitizeEmailHtml(html)')
    expect(source).toMatch(/const getCurrentBody = \(\) => \{[\s\S]*?sanitizeEmailHtml\(raw\)/)
    expect(source).toContain('inferIsHtml(currentContent)')
    expect(source).not.toContain("currentContent.includes('<img')")
  })

  it('UI-03: migrates editor formatting/insertion off deprecated execCommand paths', () => {
    expect(source).not.toMatch(
      /execCommand\(\s*['"](?:insertHTML|insertText|removeFormat|selectAll|cut)['"]/
    )
    expect(source).not.toContain('useState<HTMLImageElement')
    expect(source).toContain('selectedInlineImageId')
    expect(source).not.toContain("e.key === 'Tab' || e.key === 'ArrowRight'")
    expect(source).toContain("e.key === 'Tab' && !e.shiftKey")
  })

  it('UI-04: caches history in a ref, debounces suggestions and avoids per-key setBody', () => {
    expect(source).toContain('bodyHistoryRef')
    expect(source).toContain('scheduleBodySuggestion')
    const onInputBlock = source.slice(
      source.indexOf('onInput={() => {'),
      source.indexOf('onKeyUp={saveSelection}')
    )
    expect(onInputBlock).toContain('scheduleBodySuggestion')
    expect(onInputBlock).not.toContain('setBody')
    expect(onInputBlock).not.toContain('updateBodySuggestion')
    const suggestionBody = source.slice(
      source.indexOf('const updateBodySuggestion'),
      source.indexOf('const cancelScheduledBodySuggestion')
    )
    expect(suggestionBody).toContain('bodyHistoryRef.current')
    expect(suggestionBody).not.toContain('bodyHistoryStore.load()')
  })

  it('UI-05: bounds URL fetching with http(s), timeout and size guards', () => {
    expect(source).toContain('AbortController')
    expect(source).toContain('isHttpUrl(cleanUrl)')
    expect(source).toContain('MAX_URL_IMAGE_BYTES')
    expect(source).toContain('MAX_ATTACHMENT_FILES')
    const addUrlsBlock = source.slice(
      source.indexOf('const addUrlsAsAttachments'),
      source.indexOf('// 1. DRAG & DROP')
    )
    expect(addUrlsBlock).not.toContain("startsWith('data:image/')")
    expect(addUrlsBlock).not.toContain('startsWith(\'blob:\')')
  })

  it('UI-27/UI-33: does not mount closed composer hooks and drops dead blob revoke branch', () => {
    const closedMarkup = renderToStaticMarkup(
      createElement(EmailComposer, {
        isOpen: false,
        accounts: [],
        activeAccountId: null,
        onClose: vi.fn(),
        onSend: vi.fn().mockResolvedValue({ ok: true })
      })
    )
    expect(closedMarkup).toBe('')
    expect(source).toContain('if (!props.isOpen) return null')
    expect(source).not.toContain('URL.revokeObjectURL')
    expect(source).not.toContain('createObjectURL')
  })
})
