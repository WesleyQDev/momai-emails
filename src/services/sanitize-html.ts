// src/services/sanitize-html.ts
// Single sanitizer for untrusted e-mail HTML. Used by the reader (which also
// renders inside a sandboxed iframe) and by the composer before any draft or
// reply HTML is injected into the contentEditable editor.

import DOMPurify, { type Config } from 'dompurify'

interface SanitizerLike {
  sanitize(dirty: string, config: Config): string
}

function asSanitizer(value: unknown): SanitizerLike | null {
  if (!value || (typeof value !== 'object' && typeof value !== 'function')) return null
  if (typeof (value as { sanitize?: unknown }).sanitize === 'function') {
    return value as SanitizerLike
  }
  if (typeof value === 'object') {
    const nested = (value as { default?: unknown }).default
    if (typeof (nested as { sanitize?: unknown } | null | undefined)?.sanitize === 'function') {
      return nested as SanitizerLike
    }
  }
  return null
}

export const EMAIL_SANITIZE_CONFIG = {
  WHOLE_DOCUMENT: false,
  ADD_TAGS: ['style', 'center'],
  ADD_ATTR: [
    'target',
    'align',
    'valign',
    'bgcolor',
    'border',
    'cellpadding',
    'cellspacing',
    'width',
    'height',
    'style',
    'color',
    'size',
    'face',
    'colspan',
    'rowspan',
    'class',
    'id'
  ],
  FORBID_TAGS: ['script', 'iframe', 'object', 'embed', 'applet', 'form', 'base'],
  FORBID_ATTR: ['onerror', 'onload', 'onclick', 'onmouseover', 'onfocus', 'onblur', 'formaction']
}

export function sanitizeEmailHtml(raw: string): string {
  if (!raw) return ''

  try {
    // DOMPurify v3 ships its own types. The runtime still checks the shape
    // because tests/bundlers may hand us a partial module namespace.
    const direct = asSanitizer(DOMPurify)
    if (direct) return direct.sanitize(raw, EMAIL_SANITIZE_CONFIG)

    if (typeof DOMPurify === 'function' && typeof window !== 'undefined') {
      const instance = asSanitizer(DOMPurify(window))
      if (instance) return instance.sanitize(raw, EMAIL_SANITIZE_CONFIG)
    }
  } catch {
    // Fall through to the fail-closed return below.
  }

  // Fail closed: without a working purifier there is no safe way to keep
  // untrusted markup (regex stripping of <script>/<iframe> would leave
  // onerror/onclick/javascript: handlers intact). The composer injects this
  // output into the main renderer window, so a failure must never pass raw
  // HTML through — return nothing instead.
  return ''
}

/**
 * Infers whether the composer body should be sent/saved as HTML.
 * The contentEditable DOM serializes even plain text with HTML entities and
 * wraps line breaks/elements in tags, so any real element markup means the
 * body must keep its HTML representation (formatted paste, inline images,
 * links, lists, tables, styled blocks, etc.). Plain text without elements
 * stays a plain-text message.
 */
export function inferIsHtml(html: string): boolean {
  if (!html) return false
  return /<[a-z][a-z0-9-]*(?:\s[^>]*)?\/?>/i.test(html)
}

/** Escapes a value before it is interpolated into an HTML attribute. */
export function escapeHtmlAttribute(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}
