// src/components/EmailHtmlViewer.tsx
// Sandboxed, CSS-isolated iframe renderer for HTML emails with full responsiveness, auto-height, and external link handling

import React, { useEffect, useRef, useState, useMemo } from 'react'
import sdk from 'momai:sdk'
import { sanitizeEmailHtml } from '../services/sanitize-html'
import {
  createHostImageProxyUrlBuilder,
  hydrateProxiedEmailImages,
  proxyRemoteEmailImages
} from '../services/email-images'
import { useExtensionLocale } from '../services/i18n'

export const EMAIL_SHELL_MAX_WIDTH_PX = 640
export const EMAIL_HEIGHT_PADDING_PX = 20
export const EMAIL_HEIGHT_FALLBACK_PX = 300

interface MeasurableDocument {
  body?: { scrollHeight?: number } | null
}

/**
 * Measures the email content height from the body content only.
 * Viewport-driven sizes (documentElement/offsetHeight) are ignored on purpose:
 * they mirror the iframe element height, so including them feeds the measured
 * value back into the next resize and stretches the iframe forever,
 * pushing the footer an eternity down the page.
 */
export const measureEmailContentHeight = (doc: MeasurableDocument | null | undefined): number | null => {
  const contentHeight = doc?.body?.scrollHeight
  if (typeof contentHeight !== 'number' || contentHeight <= 0) {
    return null
  }
  return contentHeight + EMAIL_HEIGHT_PADDING_PX
}

interface EmailHtmlViewerProps {
  html: string
  className?: string
  /** Explicit canvas colors. When omitted, they are resolved from the active
      app theme tokens and fall back to the light canvas below. */
  canvas?: Partial<EmailCanvasTheme>
}

export interface EmailCanvasTheme {
  background: string
  foreground: string
  link: string
}

/** Light canvas fallback used only while the host theme cannot be resolved
    (server render, tests). The live view always prefers the active theme. */
export const LIGHT_CANVAS_FALLBACK: EmailCanvasTheme = {
  background: '#ffffff',
  foreground: '#202124',
  link: '#1a73e8'
}

/**
 * Elements treated as authored visual units inside the inverted shell: media
 * plus anything carrying its own image background (inline style, legacy
 * `background` attribute, or JS-tagged computed backgrounds). Their filter
 * restores the whole unit to its original colors at once.
 */
export const RESTORED_MEDIA_SELECTOR =
  'img, svg, video, canvas, picture, embed, object, [style*="background-image"], [background], [data-email-bg]'

/**
 * Cheap native prefilter for elements that can paint their own background.
 * Computing `getComputedStyle` for every node in a large newsletter causes
 * synchronous style/layout work; matching this selector first keeps the
 * authored-background behavior while skipping plain text-only nodes.
 */
export const IMAGE_BACKGROUND_CANDIDATE_SELECTOR = [
  '[style*="background"]',
  '[background]',
  'td',
  'th',
  'table',
  'tbody',
  'thead',
  'tfoot',
  'tr',
  'div',
  'section',
  'header',
  'footer',
  'article',
  'aside',
  'main',
  'center',
  'blockquote',
  'figure',
  'figcaption',
  'body',
  'html',
  'a',
  'span',
  'p',
  'li',
  'ul',
  'ol',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6'
].join(', ')

interface BackgroundAwareDocument {
  querySelectorAll(selectors: string): ArrayLike<Element>
  defaultView?: { getComputedStyle(element: Element): { backgroundImage?: string | null } } | null
}

/**
 * Tags the outermost elements that paint their own background image, so the
 * inversion stylesheet can restore them (covers embedded-stylesheet and
 * shorthand backgrounds that no static selector can reach). Elements nested
 * inside an already restored unit are skipped to avoid double inversion.
 * Returns how many elements were tagged.
 */
export const tagImageBackgrounds = (doc: BackgroundAwareDocument | null | undefined): number => {
  const view = doc?.defaultView
  if (!doc || !view || typeof view.getComputedStyle !== 'function') return 0

  let tagged = 0
  const elements = Array.from(doc.querySelectorAll(IMAGE_BACKGROUND_CANDIDATE_SELECTOR))
  elements.forEach((candidate) => {
    try {
      if (typeof candidate.closest === 'function' && candidate.closest(RESTORED_MEDIA_SELECTOR)) return
      const backgroundImage = view.getComputedStyle(candidate).backgroundImage ?? ''
      if (backgroundImage && backgroundImage !== 'none') {
        candidate.setAttribute('data-email-bg', 'true')
        tagged += 1
      }
    } catch {
      // Ignore elements that cannot be inspected.
    }
  })
  return tagged
}

export interface EmailDocumentListeners {
  onClick: (event: MouseEvent) => void
  onContextMenu: (event: MouseEvent) => void
  onMouseDown: (event: MouseEvent) => void
}

interface EmailDocumentListenerTarget {
  addEventListener(type: string, listener: EventListener, useCapture?: boolean): void
  removeEventListener(type: string, listener: EventListener, useCapture?: boolean): void
}

/**
 * Registers the iframe-document interaction listeners and returns a cleanup
 * that removes the exact same callbacks. The viewer reloads on each message
 * and can be unmounted at any time; without this the document listeners
 * accumulate for every load.
 */
export function attachEmailDocumentListeners(
  doc: EmailDocumentListenerTarget,
  listeners: EmailDocumentListeners
): () => void {
  const click = listeners.onClick as EventListener
  const contextmenu = listeners.onContextMenu as EventListener
  const mousedown = listeners.onMouseDown as EventListener
  doc.addEventListener('click', click, true)
  doc.addEventListener('contextmenu', contextmenu, true)
  doc.addEventListener('mousedown', mousedown, true)
  return () => {
    doc.removeEventListener('click', click, true)
    doc.removeEventListener('contextmenu', contextmenu, true)
    doc.removeEventListener('mousedown', mousedown, true)
  }
}

const isTransparentColor = (value: string): boolean => {
  const normalized = value.trim().toLowerCase()
  return normalized === '' || normalized === 'transparent' || normalized === 'rgba(0, 0, 0, 0)'
}

export interface RgbColor {
  r: number
  g: number
  b: number
}

export const parseCssColor = (value: string): RgbColor | null => {
  const normalized = value.trim().toLowerCase()

  const shortHex = /^#([0-9a-f]{3})$/.exec(normalized)
  if (shortHex) {
    const [r, g, b] = shortHex[1].split('').map((part) => parseInt(part + part, 16))
    return { r, g, b }
  }

  const longHex = /^#([0-9a-f]{6})$/.exec(normalized)
  if (longHex) {
    return {
      r: parseInt(longHex[1].slice(0, 2), 16),
      g: parseInt(longHex[1].slice(2, 4), 16),
      b: parseInt(longHex[1].slice(4, 6), 16)
    }
  }

  const rgb = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*,\s*[\d.]+)?\s*\)$/.exec(normalized)
  if (rgb) {
    const channels = [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])]
    if (channels.every((part) => part >= 0 && part <= 255)) {
      return { r: channels[0], g: channels[1], b: channels[2] }
    }
    return null
  }

  if (normalized === 'black') return { r: 0, g: 0, b: 0 }
  if (normalized === 'white') return { r: 255, g: 255, b: 255 }
  return null
}

const relativeLuminance = ({ r, g, b }: RgbColor): number => {
  const channel = (value: number): number => {
    const s = value / 255
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4)
  }
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b)
}

/** True when the canvas is dark enough that authored dark-on-light emails need inversion. */
export const emailCanvasNeedsInversion = (background: string): boolean => {
  const color = parseCssColor(background)
  if (!color) return false
  return relativeLuminance(color) < 0.4
}

const rgbToHsl = ({ r, g, b }: RgbColor): [number, number, number] => {
  const rn = r / 255
  const gn = g / 255
  const bn = b / 255
  const max = Math.max(rn, gn, bn)
  const min = Math.min(rn, gn, bn)
  const delta = max - min
  const lightness = (max + min) / 2

  if (delta === 0) return [0, 0, lightness]

  const saturation = delta / (1 - Math.abs(2 * lightness - 1))
  let hue = 0
  if (max === rn) hue = ((gn - bn) / delta) % 6
  else if (max === gn) hue = (bn - rn) / delta + 2
  else hue = (rn - gn) / delta + 4
  hue = ((hue * 60) % 360 + 360) % 360

  return [hue, saturation, lightness]
}

const hslToRgb = (hue: number, saturation: number, lightness: number): RgbColor => {
  const chroma = (1 - Math.abs(2 * lightness - 1)) * saturation
  const segment = hue / 60
  const x = chroma * (1 - Math.abs((segment % 2) - 1))
  const [rn, gn, bn] =
    segment < 1 ? [chroma, x, 0]
    : segment < 2 ? [x, chroma, 0]
    : segment < 3 ? [0, chroma, x]
    : segment < 4 ? [0, x, chroma]
    : segment < 5 ? [x, 0, chroma]
    : [chroma, 0, x]
  const lift = lightness - chroma / 2
  return {
    r: Math.round((rn + lift) * 255),
    g: Math.round((gn + lift) * 255),
    b: Math.round((bn + lift) * 255)
  }
}

const invertChannels = ({ r, g, b }: RgbColor): RgbColor => ({
  r: 255 - r,
  g: 255 - g,
  b: 255 - b
})

const rotateHue180 = (color: RgbColor): RgbColor => {
  const [hue, saturation, lightness] = rgbToHsl(color)
  return hslToRgb((hue + 180) % 360, saturation, lightness)
}

const toRgbString = ({ r, g, b }: RgbColor): string => `rgb(${r}, ${g}, ${b})`

/**
 * Simulates what `filter: invert(1) hue-rotate(180deg)` does to a color:
 * channel inversion first, then a 180-degree hue rotation.
 */
export const cssInversionResult = (value: string): string => {
  const color = parseCssColor(value)
  if (!color) return value
  return toRgbString(rotateHue180(invertChannels(color)))
}

/**
 * Pre-mirrors a default color so it lands correctly once the shell inversion
 * filter runs over it: filter(pre-inverted(x)) restores x. Order matters
 * (hue rotation first, then channel inversion), since the two steps do not
 * commute. Falls back to the given light default when unparseable.
 */
export const preInvertForInvertedShell = (value: string, fallback: string): string => {
  const color = parseCssColor(value)
  if (!color) return fallback
  return toRgbString(invertChannels(rotateHue180(color)))
}

const sanitizeHtmlContent = (raw: string): string => sanitizeEmailHtml(raw)

/** Protocols allowed to leave the reader (resolved URL protocol, lowercase). */
export const SAFE_EXTERNAL_PROTOCOLS: ReadonlySet<string> = new Set([
  'http:',
  'https:',
  'mailto:',
  'tel:'
])

/**
 * Resolves an untrusted email link against `baseUrl` (when given) and returns
 * the absolute href only when its protocol is allowlisted. Parsing through
 * the URL constructor is the security boundary: it lowercases the scheme and
 * strips leading C0 controls/whitespace and embedded tabs/newlines, so
 * `JaVaScRiPt:`, whitespace-prefixed and control-obfuscated schemes are
 * recognized and rejected — a raw `startsWith('javascript:')` check is not.
 * Pure fragment links (`#section`) never resolve to an external href.
 * Returns null for anything unsafe or unparseable.
 */
export const resolveSafeExternalHref = (
  value: unknown,
  baseUrl?: string
): string | null => {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed || trimmed.startsWith('#')) return null
  try {
    const url = baseUrl ? new URL(trimmed, baseUrl) : new URL(trimmed)
    return SAFE_EXTERNAL_PROTOCOLS.has(url.protocol.toLowerCase()) ? url.href : null
  } catch {
    return null
  }
}

export const EmailHtmlViewer: React.FC<EmailHtmlViewerProps> = ({ html, className = '', canvas: canvasOverride }) => {
  const { t } = useExtensionLocale()
  const iframeRef = useRef<HTMLIFrameElement>(null)
  const probeRef = useRef<HTMLDivElement>(null)
  const [height, setHeight] = useState<number>(EMAIL_HEIGHT_FALLBACK_PX)
  const [resolvedCanvas, setResolvedCanvas] = useState<EmailCanvasTheme | null>(null)

  // 1. Sanitize the HTML payload safely preserving email styling and attributes
  const sanitizedHtml = useMemo(() => {
    const sanitized = sanitizeHtmlContent(html)
    const proxy = createHostImageProxyUrlBuilder(
      sdk,
      typeof window !== 'undefined' ? window.api : undefined
    )
    if (!proxy) return sanitized
    return proxyRemoteEmailImages(sanitized, proxy)
  }, [html])

  // 2. Resolve the canvas colors from the active app theme tokens, so the
  // isolated email document follows light/dark themes instead of a hard white.
  useEffect(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') return
    const probe = probeRef.current
    if (!probe) return

    const readThemeCanvas = (): EmailCanvasTheme | null => {
      try {
        const style = window.getComputedStyle(probe)
        const background = style.backgroundColor
        const foreground = style.color
        const linkEl = probe.querySelector('[data-canvas-link]')
        const link = linkEl ? window.getComputedStyle(linkEl).color : ''
        if (isTransparentColor(background) || isTransparentColor(foreground)) return null
        return {
          background,
          foreground,
          link: isTransparentColor(link) ? LIGHT_CANVAS_FALLBACK.link : link
        }
      } catch {
        return null
      }
    }

    const applyThemeCanvas = () => {
      const next = readThemeCanvas()
      if (!next) return
      setResolvedCanvas((prev) =>
        prev &&
        prev.background === next.background &&
        prev.foreground === next.foreground &&
        prev.link === next.link
          ? prev
          : next
      )
    }

    applyThemeCanvas()
    const observer =
      typeof MutationObserver !== 'undefined'
        ? new MutationObserver(applyThemeCanvas)
        : null
    observer?.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class', 'style', 'data-theme']
    })
    return () => observer?.disconnect()
  }, [])

  const canvas: EmailCanvasTheme = useMemo(
    () => ({
      ...LIGHT_CANVAS_FALLBACK,
      ...resolvedCanvas,
      ...canvasOverride
    }),
    [resolvedCanvas, canvasOverride]
  )

  // 3. Build full HTML document with isolation styling, responsive rules, and base target
  const fullDocument = useMemo(() => {
    // Dark canvas: authored emails assume a light canvas (hardcoded dark text
    // on transparent background), so the content shell is inverted to keep the
    // contrast — and our own defaults are pre-mirrored to land correctly.
    const inverted = emailCanvasNeedsInversion(canvas.background)
    const bodyColor = inverted
      ? preInvertForInvertedShell(canvas.foreground, LIGHT_CANVAS_FALLBACK.foreground)
      : canvas.foreground
    const linkColor = inverted
      ? preInvertForInvertedShell(canvas.link, LIGHT_CANVAS_FALLBACK.link)
      : canvas.link
    const inversionCss = inverted
      ? [
          '/* Dark canvas: invert authored light emails so hardcoded dark text stays readable. */',
          '.email-shell {',
          '  filter: invert(1) hue-rotate(180deg);',
          '}',
          '/* Media and image backgrounds are inverted back so photos, heroes and logos keep their colors. */',
          `${RESTORED_MEDIA_SELECTOR} {`,
          '  filter: invert(1) hue-rotate(180deg) !important;',
          '}',
          '/* Filters compose down the tree: a restored ancestor already flips its',
          '   whole subtree back, so restored media nested inside it must not invert',
          '   a second time (that would turn the photos into negatives again). */',
          `.email-shell :is(${RESTORED_MEDIA_SELECTOR}) :is(${RESTORED_MEDIA_SELECTOR}) {`,
          '  filter: none !important;',
          '}'
        ].join('\n')
      : ''

    return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1" />
  <meta name="color-scheme" content="light dark" />
  <base target="_blank" />
  <style>
    :root {
      color-scheme: light dark;
    }
    *, *::before, *::after {
      box-sizing: border-box;
    }
    html {
      width: 100%;
      max-width: 100%;
      overflow-x: auto;
      overflow-y: hidden;
      -webkit-text-size-adjust: 100%;
      text-size-adjust: 100%;
    }
    body {
      margin: 0;
      padding: 16px;
      width: 100%;
      max-width: 100%;
      min-width: 0;
      overflow-x: auto;
      overflow-y: hidden;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      font-size: 14px;
      line-height: 1.5;
      color: ${bodyColor};
      background-color: ${canvas.background};
      word-break: break-word;
      overflow-wrap: break-word;
    }
    /* Responsive layout constraints for email tables and containers.
       Only cap overflow, never force full width, so fixed-width emails keep their design. */
    table {
      border-collapse: collapse;
      max-width: 100% !important;
      table-layout: auto !important;
    }
    table[align="center"] {
      margin-left: auto !important;
      margin-right: auto !important;
    }
    tbody, thead, tfoot, tr {
      max-width: 100% !important;
    }
    td, th {
      max-width: 100% !important;
      word-break: break-word !important;
      overflow-wrap: anywhere !important;
    }
    td[nowrap], th[nowrap] {
      white-space: normal !important;
    }
    img, svg, video, embed, object {
      max-width: 100% !important;
      height: auto !important;
      display: inline-block;
    }
    div, p, center, section, article, header, footer {
      max-width: 100% !important;
      box-sizing: border-box !important;
    }
    /* Centered reading column (Gmail-style): fluid on small windows, capped and
       centered on large screens. Declared after the generic rules with
       !important so they cannot override the cap. */
    body > .email-shell {
      width: 100% !important;
      max-width: ${EMAIL_SHELL_MAX_WIDTH_PX}px !important;
      margin: 0 auto !important;
      min-width: 0;
      overflow-wrap: break-word;
    }
    [style*="width"] {
      max-width: 100% !important;
    }
    [width] {
      max-width: 100% !important;
    }
    a {
      color: ${linkColor};
      cursor: pointer;
    }
    ${inversionCss}
    /* Scrollbar styling */
    ::-webkit-scrollbar {
      width: 6px;
      height: 6px;
    }
    ::-webkit-scrollbar-thumb {
      background: rgba(0, 0, 0, 0.15);
      border-radius: 3px;
    }
  </style>
</head>
<body>
  <div class="email-shell">
    ${sanitizedHtml}
  </div>
</body>
</html>`
  }, [sanitizedHtml, canvas])

  // 3. Reset the height for each new message so a tall previous email never
  // leaves a huge blank behind for a shorter one.
  useEffect(() => {
    setHeight(EMAIL_HEIGHT_FALLBACK_PX)
  }, [fullDocument])

  // 4. Attach click delegation, window resize handling, and auto-height listener
  useEffect(() => {
    const iframe = iframeRef.current
    if (!iframe) return

    let resizeObserver: ResizeObserver | null = null
    let detachDocumentListeners: (() => void) | null = null
    let imageListenerCleanups: Array<() => void> = []
    let imageHydrationAbort: AbortController | null = null
    let imageObjectUrls: string[] = []

    const cleanupIframeSetup = () => {
      if (imageHydrationAbort) {
        imageHydrationAbort.abort()
        imageHydrationAbort = null
      }
      for (const objectUrl of imageObjectUrls) {
        try {
          URL.revokeObjectURL(objectUrl)
        } catch {
          // Ignore environments without blob URL support.
        }
      }
      imageObjectUrls = []
      if (detachDocumentListeners) {
        detachDocumentListeners()
        detachDocumentListeners = null
      }
      for (const cleanup of imageListenerCleanups) {
        try {
          cleanup()
        } catch {
          // Ignore detached/foreign document nodes.
        }
      }
      imageListenerCleanups = []
      if (resizeObserver) {
        resizeObserver.disconnect()
        resizeObserver = null
      }
    }

    const recalculateHeight = () => {
      try {
        const next = measureEmailContentHeight(iframe.contentDocument)
        if (next !== null) {
          // Ignore sub-pixel jitter so a resize never feeds itself.
          setHeight((prev) => (Math.abs(next - prev) < 2 ? prev : next))
        }
      } catch {
        // Ignore cross-origin / document access errors
      }
    }

    const handleIframeSetup = () => {
      // A new srcdoc/load may reuse the iframe: never attach twice or leave
      // listeners from the previous document behind.
      cleanupIframeSetup()
      try {
        const doc = iframe.contentDocument
        if (!doc) return

        // Click interceptor for all links & buttons inside email. Only the
        // resolved protocol (anchor.href, already absolutized by the browser)
        // decides: allowlisted protocols open externally, pure fragment
        // links keep their in-document navigation, and everything else
        // (javascript:, data:, file:, custom app schemes, ...) is blocked.
        const handleClick = (e: MouseEvent) => {
          const anchor = (e.target as HTMLElement | null)?.closest('a')
          if (!anchor) return

          const safeHref = resolveSafeExternalHref(anchor.href)
          if (safeHref) {
            e.preventDefault()
            e.stopPropagation()
            window.open(safeHref, '_blank', 'noopener,noreferrer')
            return
          }

          const rawHref = (anchor.getAttribute('href') ?? '').trim()
          if (!rawHref.startsWith('#')) {
            e.preventDefault()
            e.stopPropagation()
          }
        }

        // Context menu interceptor: forward iframe right-clicks to the host context menu
        const handleContextMenu = (e: MouseEvent) => {
          e.preventDefault()
          e.stopPropagation()

          const iframeRect = iframe.getBoundingClientRect()
          const screenX = iframeRect.left + e.clientX
          const screenY = iframeRect.top + e.clientY

          const target = e.target as HTMLElement | null
          const sel = doc.getSelection()?.toString()?.trim() || ''

          const anchor = target?.closest?.('a[href]') as HTMLAnchorElement | null
          const anchorHref = anchor?.getAttribute('href') || ''
          const anchorText = anchor ? (anchor.innerText || anchor.textContent || '').trim() : ''

          const img = target?.closest?.('img') as HTMLImageElement | null
          const imgSrc =
            img?.getAttribute('data-email-original-src') || img?.getAttribute('src') || ''

          const rawText = target ? (target.innerText || target.textContent || '').trim() : ''
          const copyableText = !sel && !anchorHref && !imgSrc ? rawText : ''

          sdk.ui?.showContextMenu?.({
            x: screenX,
            y: screenY,
            selectedText: sel,
            // Only forward allowlisted resolved protocols to the host
            // menu; unsafe schemes (javascript:, data:, file:, ...) are
            // dropped instead of being opened from the menu.
            anchorHref: anchor ? (resolveSafeExternalHref(anchor.href) ?? '') : '',
            anchorText,
            imgSrc: imgSrc && img ? imgSrc : '',
            copyableText,
            onSelectAll: () => {
              try {
                const selection = doc.getSelection()
                if (!selection) return
                const range = doc.createRange()
                range.selectNodeContents(doc.body || doc.documentElement)
                selection.removeAllRanges()
                selection.addRange(range)
              } catch {}
            }
          })
        }

        // Notify parent window on click inside iframe so active outside menus/popovers close
        const handleMouseDown = () => {
          try {
            document.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
          } catch {}
        }

        detachDocumentListeners = attachEmailDocumentListeners(doc, {
          onClick: handleClick,
          onContextMenu: handleContextMenu,
          onMouseDown: handleMouseDown
        })

        recalculateHeight()

        // Proxied remote images may still require the session header (an <img>
        // cannot send it). Hydrate them through fetch and swap to blob: URLs.
        const hydrateController = new AbortController()
        imageHydrationAbort = hydrateController
        void hydrateProxiedEmailImages(doc, {
          getSessionToken: () =>
            typeof window !== 'undefined' ? window.api?.getSessionToken?.() ?? '' : '',
          signal: hydrateController.signal,
          registerObjectUrl: (url) => imageObjectUrls.push(url)
        })
          .then(() => {
            if (hydrateController.signal.aborted) return
            if (emailCanvasNeedsInversion(canvas.background)) {
              tagImageBackgrounds(doc)
            }
            recalculateHeight()
          })
          .catch(() => {
            // Best-effort: keep the proxied/raw markup if hydration fails.
          })

        // Tag computed image backgrounds (table heroes, shorthand styles) so
        // the inversion stylesheet restores them instead of leaving negatives.
        if (emailCanvasNeedsInversion(canvas.background)) {
          tagImageBackgrounds(doc)
        }

        // Observe content size changes (images, responsive reflows).
        // Only the body is observed: the root element mirrors the iframe
        // viewport height, so observing it feeds our own height back
        // into the next measurement and stretches the page forever.
        if (typeof ResizeObserver !== 'undefined' && doc.body) {
          resizeObserver = new ResizeObserver(() => {
            recalculateHeight()
          })
          resizeObserver.observe(doc.body)
        }

        // Also recalculate when images load
        const images = doc.querySelectorAll('img')
        images.forEach((img) => {
          if (!img.complete) {
            const handleImageSettled = () => recalculateHeight()
            img.addEventListener('load', handleImageSettled, { once: true })
            img.addEventListener('error', handleImageSettled, { once: true })
            imageListenerCleanups.push(() => {
              img.removeEventListener('load', handleImageSettled)
              img.removeEventListener('error', handleImageSettled)
            })
          }
        })

        // Outer window resizes change the iframe width, so the content
        // reflows and the height is remeasured. The iframe's own viewport
        // resizes are ignored on purpose (see above).
      } catch {
        cleanupIframeSetup()
      }
    }

    iframe.addEventListener('load', handleIframeSetup)
    window.addEventListener('resize', recalculateHeight)

    return () => {
      iframe.removeEventListener('load', handleIframeSetup)
      window.removeEventListener('resize', recalculateHeight)
      cleanupIframeSetup()
    }
  }, [fullDocument])

  return (
    <div className={`w-full max-w-[720px] mx-auto rounded-xl border border-border/60 bg-card shadow-xs overflow-hidden ${className}`}>
      {/* Hidden probe resolving the active theme tokens for the isolated email document. */}
      <div
        ref={probeRef}
        aria-hidden="true"
        className="bg-card text-text"
        style={{ position: 'absolute', width: 0, height: 0, overflow: 'hidden' }}
      >
        <a data-canvas-link className="text-info" />
      </div>
      <iframe
        ref={iframeRef}
        srcDoc={fullDocument}
        sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox"
        title={t('reader.emailContentTitle')}
        className="w-full max-w-full border-0 block"
        style={{
          height: `${height}px`,
          minHeight: '180px',
          backgroundColor: canvas.background
        }}
      />
    </div>
  )
}
