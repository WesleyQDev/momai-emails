import { describe, expect, it } from 'vitest'
import { decodeBasicHtmlEntities, proxyRemoteEmailImages } from '../src/services/email-images'

const proxy = (url: string) => `http://127.0.0.1:8050/media/image-proxy?url=${encodeURIComponent(url)}`

describe('proxyRemoteEmailImages', () => {
  it('rewrites remote HTTPS img/background/CSS URLs through the host proxy and preserves entities', () => {
    const html = [
      '<img alt="LinkedIn" src="https://static.licdn.com/aero-v1/sc/h/logo">',
      '<img alt="Signed" src="https://media.licdn.com/a.jpg?e=1&amp;t=abc">',
      '<a href="https://example.com/?a=1&amp;b=2">link</a>',
      '<img src="data:image/png;base64,AAAA">',
      '<img src="cid:inline-1">',
      '<td background="https://cdn.example.com/bg.png">cell</td>',
      '<div style="background-image: url(https://cdn.example.com/hero.png)">hero</div>'
    ].join('')

    const out = proxyRemoteEmailImages(html, proxy)

    expect(out).toContain(
      `src="http://127.0.0.1:8050/media/image-proxy?url=${encodeURIComponent('https://static.licdn.com/aero-v1/sc/h/logo')}"`
    )
    expect(out).toContain(encodeURIComponent('https://media.licdn.com/a.jpg?e=1&t=abc'))
    expect(out).not.toContain('&amp;amp;')
    expect(out).toContain('href="https://example.com/?a=1&amp;b=2"')
    expect(out).toContain('src="data:image/png;base64,AAAA"')
    expect(out).toContain('src="cid:inline-1"')
    expect(out).toContain(
      `background="http://127.0.0.1:8050/media/image-proxy?url=${encodeURIComponent('https://cdn.example.com/bg.png')}"`
    )
    expect(out).toContain(encodeURIComponent('https://cdn.example.com/hero.png'))
  })

  it('leaves markup untouched when no proxy is available or the builder fails', () => {
    const html = '<img src="https://cdn.example.com/a.png">'
    expect(proxyRemoteEmailImages(html)).toBe(html)
    expect(proxyRemoteEmailImages(html, () => '')).toBe(html)
    expect(
      proxyRemoteEmailImages(html, () => {
        throw new Error('no host')
      })
    ).toBe(html)
  })

  it('decodes basic HTML entities from attribute values', () => {
    expect(decodeBasicHtmlEntities('https://x.test/?a=1&amp;b=2&#38;c=3')).toBe('https://x.test/?a=1&b=2&c=3')
    expect(decodeBasicHtmlEntities('https://x.test/?a=1&amp;amp;b=2')).toBe('https://x.test/?a=1&b=2')
  })
})
