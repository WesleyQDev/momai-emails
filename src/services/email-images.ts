// src/services/email-images.ts
// Rewrites remote images inside sanitized e-mail HTML to the host image proxy.
//
// The renderer CSP only allows images from trusted origins plus the local API
// origin. Remote newsletter images (`https://...`) are otherwise blocked in the
// reader iframe. The host SDK exposes `sdk.media.proxyUrl(remoteUrl)`, which
// returns an authenticated-cookie / allowlisted `/media/image-proxy` URL on
// the API origin. We rewrite only HTTPS URLs; data:, blob:, cid: and local
// relative URLs are left untouched.

export type ImageProxyUrlBuilder = (remoteUrl: string) => string

export interface SdkMediaLike {
  media?: {
    proxyUrl?: (remoteUrl: string) => string
  }
}

export interface ApiBaseLike {
  getApiBaseUrl?: () => string
}

/**
 * Resolves the host image proxy URL builder. Prefers the public SDK method
 * (`sdk.media.proxyUrl`); falls back to the same `/media/image-proxy` contract
 * built from the preload API base for older hosts or mocked globals.
 */
export function createHostImageProxyUrlBuilder(
  sdkLike?: SdkMediaLike | null,
  apiLike?: ApiBaseLike | null
): ImageProxyUrlBuilder | undefined {
  const sdkProxy = sdkLike?.media?.proxyUrl
  if (typeof sdkProxy === 'function') {
    return (remoteUrl: string) => sdkProxy.call(sdkLike?.media, remoteUrl)
  }
  const base = typeof apiLike?.getApiBaseUrl === 'function' ? apiLike.getApiBaseUrl() : ''
  if (typeof base === 'string' && base.trim()) {
    const normalizedBase = base.trim().replace(/\/+$/, '')
    return (remoteUrl: string) => `${normalizedBase}/media/image-proxy?url=${encodeURIComponent(remoteUrl)}`
  }
  return undefined
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  quot: '"',
  apos: "'",
  lt: '<',
  gt: '>',
  colon: ':'
}

export function decodeBasicHtmlEntities(value: string): string {
  let current = String(value ?? '')
  // Caches written before the double-escaping bug fix may still carry values
  // such as `&amp;amp;`; decode a few rounds until stable.
  for (let pass = 0; pass < 3; pass++) {
    const next = current
      .replace(/&#x([0-9a-f]+);?/gi, (_match, hex: string) => {
        const code = Number.parseInt(hex, 16)
        return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ''
      })
      .replace(/&#(\d+);?/g, (_match, dec: string) => {
        const code = Number.parseInt(dec, 10)
        return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ''
      })
      .replace(/&([a-zA-Z][a-zA-Z0-9]+);/g, (match, name: string) => {
        const replacement = NAMED_ENTITIES[name.toLowerCase()]
        return replacement === undefined ? match : replacement
      })
    if (next === current) break
    current = next
  }
  return current
}

function escapeHtmlAttrValue(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

function isRemoteHttpsUrl(value: string): boolean {
  if (!/^https:\/\//i.test(value)) return false
  try {
    const parsed = new URL(value)
    return parsed.protocol === 'https:' && !parsed.username && !parsed.password
  } catch {
    return false
  }
}

/**
 * Rewrites `src`/`background` attributes and CSS `url(...)` references that
 * point to remote HTTPS resources through the provided proxy URL builder.
 * Any failure (invalid URL, proxy builder throwing/unavailable) keeps the
 * original markup untouched so rendering never crashes.
 */
export function proxyRemoteEmailImages(html: string, buildProxyUrl?: ImageProxyUrlBuilder): string {
  if (!html || typeof buildProxyUrl !== 'function') return html

  const rewriteUrl = (rawValue: string, alreadyDecoded = false): string => {
    const decoded = (alreadyDecoded ? rawValue : decodeBasicHtmlEntities(rawValue)).trim()
    if (!isRemoteHttpsUrl(decoded)) return rawValue
    try {
      const proxied = buildProxyUrl(decoded)
      if (typeof proxied !== 'string' || !proxied.trim()) return rawValue
      return escapeHtmlAttrValue(proxied.trim())
    } catch {
      return rawValue
    }
  }

  let output = html.replace(
    /(\s(?:src|background)\s*=\s*)(["'])([\s\S]*?)\2/gi,
    (match, prefix: string, quote: string, value: string) => {
      const next = rewriteUrl(value)
      return next === value ? match : `${prefix}${quote}${next}${quote}`
    }
  )

  output = output.replace(
    /(url\(\s*)(["']?)(https:\/\/[^)"']+?)\2(\s*\))/gi,
    (match, prefix: string, quote: string, value: string, suffix: string) => {
      const next = rewriteUrl(value)
      return next === value ? match : `${prefix}${quote}${next}${quote}${suffix}`
    }
  )

  return output
}

const PROXY_URL_IN_TEXT_RE = /https?:\/\/[^\s"'()<>]*\/media\/image-proxy\?url=[^\s"'()<>]*/gi

export function extractRemoteUrlFromImageProxy(proxyUrl: string): string | null {
  try {
    const parsed = new URL(proxyUrl)
    if (!parsed.pathname.endsWith('/media/image-proxy')) return null
    const remote = parsed.searchParams.get('url')
    if (!remote || !isRemoteHttpsUrl(remote)) return null
    return remote
  } catch {
    return null
  }
}

function collectProxyUrlsInText(text: string, into: Set<string>): void {
  if (!text || !text.includes('/media/image-proxy?')) return
  for (const match of text.matchAll(PROXY_URL_IN_TEXT_RE)) {
    if (extractRemoteUrlFromImageProxy(match[0])) into.add(match[0])
  }
}

export interface HydrateProxiedImagesOptions {
  fetchImpl?: typeof fetch
  getSessionToken?: () => string
  signal?: AbortSignal
  registerObjectUrl?: (url: string) => void
  createObjectURL?: (blob: Blob) => string
  concurrency?: number
}

/**
 * Loads every proxied image referenced by the iframe document through the
 * authenticated host image proxy (with the session header required by the
 * API), then swaps the references for `blob:` URLs, which the CSP allows.
 * Also rewrites CSS `url(...)` references in `<style>` blocks and inline
 * `style`/`background` attributes.
 */
export async function hydrateProxiedEmailImages(
  doc: Document | null | undefined,
  options: HydrateProxiedImagesOptions = {}
): Promise<void> {
  if (!doc || typeof doc.querySelectorAll !== 'function') return
  const proxyUrls = new Set<string>()
  const images = Array.from(doc.querySelectorAll('img'))
  const styleElements = Array.from(doc.querySelectorAll('style'))
  const styledElements = Array.from(doc.querySelectorAll('[style]'))
  const backgroundElements = Array.from(doc.querySelectorAll('[background]'))

  for (const img of images) {
    const src = img.getAttribute('src') || ''
    if (extractRemoteUrlFromImageProxy(src)) proxyUrls.add(src)
  }
  for (const el of styledElements) collectProxyUrlsInText(el.getAttribute('style') || '', proxyUrls)
  for (const el of backgroundElements) {
    const bg = el.getAttribute('background') || ''
    if (extractRemoteUrlFromImageProxy(bg)) proxyUrls.add(bg)
  }
  for (const el of styleElements) collectProxyUrlsInText(el.textContent || '', proxyUrls)
  if (!proxyUrls.size) return

  const fetchImpl =
    options.fetchImpl ?? (typeof fetch === 'function' ? fetch.bind(globalThis) : undefined)
  if (!fetchImpl) return

  const token = options.getSessionToken?.() || ''
  const createObjectURL =
    options.createObjectURL ?? ((blob: Blob) => URL.createObjectURL(blob))
  const replacements = new Map<string, string>()
  const queue = Array.from(proxyUrls)
  const concurrency = Math.max(1, Math.min(options.concurrency ?? 6, 12))
  let cursor = 0

  const worker = async (): Promise<void> => {
    while (cursor < queue.length) {
      const proxyUrl = queue[cursor++]
      if (options.signal?.aborted) return
      try {
        const headers: Record<string, string> = {}
        if (token) headers['X-Session-Token'] = token
        const response = await fetchImpl(proxyUrl, {
          method: 'GET',
          headers,
          credentials: 'include',
          signal: options.signal
        })
        if (!response.ok) continue
        const blob = await response.blob()
        if (!blob || blob.size === 0) continue
        if (blob.type && !blob.type.toLowerCase().startsWith('image/')) continue
        if (options.signal?.aborted) return
        const objectUrl = createObjectURL(blob)
        replacements.set(proxyUrl, objectUrl)
        options.registerObjectUrl?.(objectUrl)
      } catch {
        // Keep the original proxy reference when fetching a single image fails.
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, () => worker()))
  if (!replacements.size || options.signal?.aborted) return

  const replaceAllUrls = (value: string): string => {
    let next = value
    for (const [proxyUrl, objectUrl] of replacements) {
      if (next.includes(proxyUrl)) next = next.split(proxyUrl).join(objectUrl)
    }
    return next
  }

  for (const img of images) {
    const src = img.getAttribute('src') || ''
    const replacement = replacements.get(src)
    if (replacement) {
      const remoteUrl = extractRemoteUrlFromImageProxy(src)
      if (remoteUrl) img.setAttribute('data-email-original-src', remoteUrl)
      img.setAttribute('src', replacement)
    }
  }
  for (const el of styledElements) {
    const style = el.getAttribute('style')
    if (!style) continue
    const next = replaceAllUrls(style)
    if (next !== style) el.setAttribute('style', next)
  }
  for (const el of backgroundElements) {
    const bg = el.getAttribute('background')
    if (!bg) continue
    const replacement = replacements.get(bg)
    if (replacement) el.setAttribute('background', replacement)
  }
  for (const el of styleElements) {
    const css = el.textContent || ''
    const next = replaceAllUrls(css)
    if (next !== css) el.textContent = next
  }
}
