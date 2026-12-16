import { afterEach, describe, expect, it, vi } from 'vitest'
import { sanitizeEmailHtml, escapeHtmlAttribute, inferIsHtml } from '../src/services/sanitize-html'

describe('sanitizeEmailHtml', () => {
  it('delegates to the purifier with the email sanitize config', async () => {
    // The Node test environment has no window, so the real DOMPurify cannot
    // instantiate there (that path is covered by the fail-closed tests
    // below). Mock a minimal purifier to verify the delegation + config.
    vi.resetModules()
    let seenConfig: any
    vi.doMock('dompurify', () => ({
      default: {
        sanitize: (raw: string, config: any) => {
          seenConfig = config
          return raw
            .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
            .replace(/<iframe\b[^>]*>[\s\S]*?<\/iframe>/gi, '')
        }
      }
    }))

    try {
      const mod = await import('../src/services/sanitize-html')
      const dirty =
        '<div><style>.a{color:red}</style><b>Hi</b><img src="https://x/y.png"><script>alert(3)</script><iframe src="https://evil"></iframe></div>'

      const clean = mod.sanitizeEmailHtml(dirty)

      expect(clean).not.toContain('<script')
      expect(clean).not.toContain('<iframe')
      expect(clean).toContain('<b>Hi</b>')
      expect(clean).toContain('https://x/y.png')
      expect(seenConfig.FORBID_TAGS).toContain('script')
      expect(seenConfig.FORBID_TAGS).toContain('iframe')
      // Useful rich formatting survives sanitization while handlers are forbidden.
      expect(seenConfig.ADD_TAGS).toContain('style')
      expect(seenConfig.ADD_ATTR).toEqual(
        expect.arrayContaining(['style', 'class', 'width', 'height', 'colspan', 'rowspan'])
      )
      expect(seenConfig.FORBID_ATTR).toEqual(
        expect.arrayContaining(['onerror', 'onload', 'onclick', 'formaction'])
      )
    } finally {
      vi.doUnmock('dompurify')
      vi.resetModules()
    }
  })

  it('returns an empty string for empty input', () => {
    expect(sanitizeEmailHtml('')).toBe('')
  })

  // UI-01: without a working DOMPurify the sanitizer must fail closed.
  // Returning raw (or regex-stripped) markup would let onerror/javascript:
  // handlers reach the composer contentEditable in the main renderer window.
  describe('fail-closed fallback (UI-01)', () => {
    afterEach(() => {
      vi.doUnmock('dompurify')
      vi.resetModules()
    })

    it('returns empty string when DOMPurify exposes no sanitize', async () => {
      vi.resetModules()
      vi.doMock('dompurify', () => ({ default: {} }))

      const mod = await import('../src/services/sanitize-html')
      const dirty = '<p onclick="alert(1)">Hi</p><img src=x onerror="alert(2)"><a href="javascript:alert(3)">x</a>'

      expect(mod.sanitizeEmailHtml(dirty)).toBe('')
    })

    it('returns empty string when DOMPurify.sanitize throws', async () => {
      vi.resetModules()
      vi.doMock('dompurify', () => ({
        default: {
          sanitize: () => {
            throw new Error('purifier unavailable')
          }
        }
      }))

      const mod = await import('../src/services/sanitize-html')
      const dirty = '<svg onload="alert(1)"></svg><script>alert(2)</script>'

      expect(mod.sanitizeEmailHtml(dirty)).toBe('')
    })
  })
})

describe('inferIsHtml (UI-02)', () => {
  it('keeps plain text and escaped markup as non-HTML', () => {
    expect(inferIsHtml('')).toBe(false)
    expect(inferIsHtml('Olá, tudo bem?')).toBe(false)
    expect(inferIsHtml('&lt;b&gt;não é tag&lt;/b&gt;')).toBe(false)
    expect(inferIsHtml('a < b e c > d')).toBe(false)
  })

  it('detects rich content, links, lists, tables, line breaks and inline images', () => {
    expect(inferIsHtml('<b>Olá</b>')).toBe(true)
    expect(inferIsHtml('<div style="color:red">Olá</div>')).toBe(true)
    expect(inferIsHtml('<a href="https://example.com">link</a>')).toBe(true)
    expect(inferIsHtml('<ul><li>item</li></ul>')).toBe(true)
    expect(inferIsHtml('<table><tr><td>célula</td></tr></table>')).toBe(true)
    expect(inferIsHtml('linha 1<br>linha 2')).toBe(true)
    expect(inferIsHtml('<img src="data:image/png;base64,AAAA" alt="x">')).toBe(true)
  })
})

describe('escapeHtmlAttribute', () => {
  it('neutralizes quotes and markup in interpolated attributes', () => {
    expect(escapeHtmlAttribute('x" onerror="alert(1)')).toBe('x&quot; onerror=&quot;alert(1)')
    expect(escapeHtmlAttribute('<b>&</b>')).toBe('&lt;b&gt;&amp;&lt;/b&gt;')
  })
})
