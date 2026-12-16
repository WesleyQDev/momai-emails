import { afterEach, describe, expect, it, vi } from 'vitest'
import { sanitizeEmailHtml, escapeHtmlAttribute } from '../src/services/sanitize-html'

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

describe('escapeHtmlAttribute', () => {
  it('neutralizes quotes and markup in interpolated attributes', () => {
    expect(escapeHtmlAttribute('x" onerror="alert(1)')).toBe('x&quot; onerror=&quot;alert(1)')
    expect(escapeHtmlAttribute('<b>&</b>')).toBe('&lt;b&gt;&amp;&lt;/b&gt;')
  })
})
