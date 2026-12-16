import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

vi.mock('momai:sdk', () => ({ default: {} }))

// The viewer tests exercise iframe/shell rendering, not DOMPurify itself
// (covered in sanitize-html.test.ts). The Node test environment has no
// window, so the real DOMPurify cannot instantiate there — and the sanitizer
// now fails closed in that case. Mock a minimal purifier that strips
// script/iframe so the rendering assertions stay meaningful.
vi.mock('dompurify', () => ({
  default: {
    sanitize: (raw: string) =>
      raw
        .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
        .replace(/<iframe\b[^>]*>[\s\S]*?<\/iframe>/gi, '')
  }
}))

describe('EmailHtmlViewer', () => {
  it('renders sandboxed iframe with sanitized HTML and external link target', async () => {
    const { EmailHtmlViewer } = await import('../src/components/EmailHtmlViewer')
    const testHtml = '<div class="job-card"><h1>Engenharia de Dados</h1><a href="https://indeed.com/job/123">Ver vaga</a><script>alert("hack")</script></div>'
    
    const markup = renderToStaticMarkup(createElement(EmailHtmlViewer, { html: testHtml }))

    // Iframe must be rendered with proper sandbox attributes
    expect(markup).toContain('<iframe')
    expect(markup).toContain('sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox"')
    
    // Dangerous tags must be stripped
    expect(markup).not.toContain('alert("hack")')
    expect(markup).not.toContain('<script')

    // Safe email content and base target must be present in srcdoc
    expect(markup).toContain('Engenharia de Dados')
    expect(markup).toContain('https://indeed.com/job/123')
    expect(markup).toContain('Ver vaga')
    expect(markup).toContain('base target=&quot;_blank&quot;')
  })

  it('follows the theme canvas instead of a hardcoded white background', async () => {
    const { EmailHtmlViewer } = await import('../src/components/EmailHtmlViewer')
    const darkCanvas = { background: '#191919', foreground: '#e8e8e8', link: '#8ab4f8' }

    const markup = renderToStaticMarkup(createElement(EmailHtmlViewer, { html: '<p>Hi</p>', canvas: darkCanvas }))

    // Dark canvas is preserved while defaults are pre-mirrored for the inversion filter.
    expect(markup).toContain('#191919')
    expect(markup).toContain('invert(1) hue-rotate(180deg)')
    expect(markup).not.toContain('bg-white')
    expect(markup).toContain('bg-card')
  })

  it('inverts authored content on dark canvas so hardcoded text stays readable', async () => {
    const { EmailHtmlViewer } = await import('../src/components/EmailHtmlViewer')

    const darkMarkup = renderToStaticMarkup(
      createElement(EmailHtmlViewer, {
        html: '<p>Hi</p>',
        canvas: { background: '#191919', foreground: '#e8e8e8', link: '#8ab4f8' }
      })
    )
    expect(darkMarkup).toContain('invert(1) hue-rotate(180deg)')

    const lightMarkup = renderToStaticMarkup(
      createElement(EmailHtmlViewer, {
        html: '<p>Hi</p>',
        canvas: { background: '#ffffff', foreground: '#202124', link: '#1a73e8' }
      })
    )
    expect(lightMarkup).not.toContain('invert(1)')
  })

  it('keeps the reading body centered with capped width instead of stretching full width', async () => {
    const { EmailHtmlViewer } = await import('../src/components/EmailHtmlViewer')
    const testHtml = '<table width="600"><tr><td>Hello centered</td></tr></table>'

    const markup = renderToStaticMarkup(createElement(EmailHtmlViewer, { html: testHtml }))

    // Content must be wrapped in a centered reading shell
    expect(markup).toContain('email-shell')

    // Shell caps the width and centers (Gmail-style), instead of full-bleed
    expect(markup).toContain('640px !important')
    expect(markup).toContain('margin: 0 auto')

    // Email tables must keep their original width, never forced to full width
    // (the reading shell itself is fluid by design; only table/row rules matter here)
    expect(markup).not.toMatch(/table\s*\{[^}]*?(?<![-\w])width\s*:/)
    expect(markup).not.toMatch(/tbody,[^}]*?(?<![-\w])width\s*:/)
  })
})

describe('resolveSafeExternalHref (UI-14)', () => {
  it('allows http/https/mailto/tel resolved protocols', async () => {
    const { resolveSafeExternalHref } = await import('../src/components/EmailHtmlViewer')

    expect(resolveSafeExternalHref('https://example.com/job/1')).toBe('https://example.com/job/1')
    expect(resolveSafeExternalHref('http://example.com/a?b=1')).toBe('http://example.com/a?b=1')
    expect(resolveSafeExternalHref('mailto:someone@example.com')).toBe('mailto:someone@example.com')
    expect(resolveSafeExternalHref('tel:+5511999999999')).toBe('tel:+5511999999999')
    // Relative links resolve against the provided base before the check.
    expect(resolveSafeExternalHref('/pricing', 'https://example.com/page')).toBe(
      'https://example.com/pricing'
    )
    expect(resolveSafeExternalHref('HTTPS://EXAMPLE.COM/Path')).toBe('https://example.com/Path')
  })

  it('blocks javascript: in any case or with leading whitespace/controls', async () => {
    const { resolveSafeExternalHref } = await import('../src/components/EmailHtmlViewer')

    expect(resolveSafeExternalHref('javascript:alert(1)')).toBeNull()
    expect(resolveSafeExternalHref('JaVaScRiPt:alert(1)')).toBeNull()
    expect(resolveSafeExternalHref('  javascript:alert(1)')).toBeNull()
    expect(resolveSafeExternalHref('\t\n javascript:alert(1)')).toBeNull()
    // Tab embedded inside the scheme is stripped by the URL parser.
    expect(resolveSafeExternalHref('java\tscript:alert(1)')).toBeNull()
    expect(resolveSafeExternalHref('java\nscript:alert(1)')).toBeNull()
  })

  it('blocks data:, file:, custom and other non-allowlisted schemes', async () => {
    const { resolveSafeExternalHref } = await import('../src/components/EmailHtmlViewer')

    expect(resolveSafeExternalHref('data:text/html,<script>alert(1)</script>')).toBeNull()
    expect(resolveSafeExternalHref('file:///etc/passwd')).toBeNull()
    expect(resolveSafeExternalHref('vbscript:msgbox(1)')).toBeNull()
    expect(resolveSafeExternalHref('momai://open')).toBeNull()
    expect(resolveSafeExternalHref('blob:https://example.com/123')).toBeNull()
  })

  it('never resolves fragments, empty or unparseable values externally', async () => {
    const { resolveSafeExternalHref } = await import('../src/components/EmailHtmlViewer')

    expect(resolveSafeExternalHref('#section', 'https://example.com/page')).toBeNull()
    expect(resolveSafeExternalHref('')).toBeNull()
    expect(resolveSafeExternalHref('   ')).toBeNull()
    expect(resolveSafeExternalHref(null)).toBeNull()
    expect(resolveSafeExternalHref(undefined)).toBeNull()
    expect(resolveSafeExternalHref('/relative/without-base')).toBeNull()
  })
})

describe('EmailHtmlViewer document listener cleanup (UI-15)', () => {
  it('attaches click/contextmenu/mousedown once and removes the same listeners on cleanup', async () => {
    const { attachEmailDocumentListeners } = await import('../src/components/EmailHtmlViewer')
    const listeners = new Map<string, EventListener>()
    const doc = {
      addEventListener: vi.fn((type: string, listener: EventListener) => {
        listeners.set(type, listener)
      }),
      removeEventListener: vi.fn((type: string, listener: EventListener) => {
        if (listeners.get(type) === listener) listeners.delete(type)
      })
    }
    const handlers = {
      onClick: vi.fn(),
      onContextMenu: vi.fn(),
      onMouseDown: vi.fn()
    }

    const detach = attachEmailDocumentListeners(doc, handlers)

    expect(doc.addEventListener).toHaveBeenCalledTimes(3)
    expect(doc.addEventListener).toHaveBeenCalledWith('click', handlers.onClick, true)
    expect(doc.addEventListener).toHaveBeenCalledWith('contextmenu', handlers.onContextMenu, true)
    expect(doc.addEventListener).toHaveBeenCalledWith('mousedown', handlers.onMouseDown, true)
    expect([...listeners.keys()].sort()).toEqual(['click', 'contextmenu', 'mousedown'])

    detach()

    expect(doc.removeEventListener).toHaveBeenCalledTimes(3)
    expect(doc.removeEventListener).toHaveBeenCalledWith('click', handlers.onClick, true)
    expect(doc.removeEventListener).toHaveBeenCalledWith('contextmenu', handlers.onContextMenu, true)
    expect(doc.removeEventListener).toHaveBeenCalledWith('mousedown', handlers.onMouseDown, true)
    expect(listeners.size).toBe(0)
  })
})
