// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import {
  extractRemoteUrlFromImageProxy,
  hydrateProxiedEmailImages
} from '../src/services/email-images'

const proxy = (url: string) =>
  `http://127.0.0.1:8050/media/image-proxy?url=${encodeURIComponent(url)}`

describe('hydrateProxiedEmailImages', () => {
  it('fetches proxied images with the session token and swaps them to blob URLs', async () => {
    const imgProxy = proxy('https://cdn.example.com/a.png')
    const styleProxy = proxy('https://cdn.example.com/bg.png')
    const cssProxy = proxy('https://cdn.example.com/hero.png')
    const backgroundProxy = proxy('https://cdn.example.com/cell.png')

    document.body.innerHTML = `
      <img id="img" src="${imgProxy}">
      <div id="styled" style="background-image: url('${styleProxy}')">x</div>
      <style>.hero { background-image: url('${cssProxy}'); }</style>
      <table><tr><td id="cell" background="${backgroundProxy}">cell</td></tr></table>
    `

    const fetched: string[] = []
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      fetched.push(String(input))
      expect((init?.headers as Record<string, string>)['X-Session-Token']).toBe('tok-123')
      return {
        ok: true,
        blob: async () => new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' })
      } as Response
    }) as unknown as typeof fetch

    let blobIndex = 0
    const created: string[] = []
    const registered: string[] = []
    await hydrateProxiedEmailImages(document, {
      fetchImpl,
      getSessionToken: () => 'tok-123',
      createObjectURL: () => {
        const url = `blob:test-${++blobIndex}`
        created.push(url)
        return url
      },
      registerObjectUrl: (url) => registered.push(url)
    })

    expect(created).toHaveLength(4)
    expect(new Set(fetched).size).toBe(4)
    expect(registered).toEqual(created)

    const img = document.getElementById('img') as HTMLImageElement
    expect(img.getAttribute('src')).toMatch(/^blob:test-/)
    expect(img.getAttribute('data-email-original-src')).toBe('https://cdn.example.com/a.png')
    expect(document.getElementById('styled')?.getAttribute('style')).toMatch(/blob:test-/)
    expect(document.querySelector('style')?.textContent).toMatch(/blob:test-/)
    expect(document.getElementById('cell')?.getAttribute('background')).toMatch(/^blob:test-/)
  })

  it('extracts the original remote URL from a proxy URL safely', () => {
    expect(
      extractRemoteUrlFromImageProxy(proxy('https://cdn.example.com/a.png?e=1&t=2'))
    ).toBe('https://cdn.example.com/a.png?e=1&t=2')
    expect(extractRemoteUrlFromImageProxy(proxy('http://cdn.example.com/a.png'))).toBeNull()
    expect(extractRemoteUrlFromImageProxy('https://cdn.example.com/a.png')).toBeNull()
  })
})
