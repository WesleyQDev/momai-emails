import { describe, expect, it, vi } from 'vitest'

const { fetchAccountAvatar } = require('../account-manager.ts')

describe('remote avatar safety (BE-14)', () => {
  it('streams and aborts responses above the byte cap before buffering', async () => {
    let cancelled = false
    const bigChunk = new Uint8Array(80_000)
    const mockFetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: { get: (name: string) => (name.toLowerCase() === 'content-type' ? 'image/png' : null) },
      body: {
        getReader() {
          let sent = false
          return {
            async read() {
              if (sent) return { done: true, value: undefined }
              sent = true
              return { done: false, value: bigChunk }
            },
            async cancel() {
              cancelled = true
            },
            releaseLock() {}
          }
        }
      }
    }))
    const result = await fetchAccountAvatar('user@example.com', mockFetch as any)
    expect(result).toBeNull()
    expect(cancelled).toBe(true)
  })

  it('rejects oversized content-length before reading the body', async () => {
    const arrayBuffer = vi.fn(async () => new ArrayBuffer(10))
    const mockFetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: {
        get: (name: string) => {
          const key = name.toLowerCase()
          if (key === 'content-type') return 'image/png'
          if (key === 'content-length') return '999999'
          return null
        }
      },
      arrayBuffer
    }))
    expect(await fetchAccountAvatar('user@example.com', mockFetch as any)).toBeNull()
    expect(arrayBuffer).not.toHaveBeenCalled()
  })

  it('refuses redirects to http or private/link-local hosts', async () => {
    const mockFetch = vi.fn(async (url: string) => {
      if (String(url).includes('gravatar.com')) {
        return { ok: false, status: 302, headers: { get: (name: string) => (name.toLowerCase() === 'location' ? 'http://169.254.169.254/latest' : null) } }
      }
      return { ok: false, status: 404, headers: { get: () => null } }
    })
    const result = await fetchAccountAvatar('user@example.com', mockFetch as any)
    expect(result).toBeNull()
    const requested = mockFetch.mock.calls.map((call) => String(call[0]))
    expect(requested.some((url) => url.includes('169.254.169.254'))).toBe(false)
    expect(requested.some((url) => url.startsWith('http://'))).toBe(false)
  })

  it('refuses a GitHub avatar URL pointing at an unexpected host', async () => {
    const mockFetch = vi.fn(async (url: string): Promise<any> => {
      if (url.includes('gravatar') || url.includes('libravatar')) {
        return { ok: false, status: 404, headers: { get: () => 'text/plain' } }
      }
      if (url.includes('api.github.com/search/users')) {
        return { ok: false, status: 404, headers: { get: () => null } }
      }
      if (url.includes('api.github.com/search/commits')) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          json: async () => ({
            items: [
              {
                commit: { author: { email: 'user@example.com' } },
                author: { type: 'User', avatar_url: 'https://evil.example.com/avatar.png' }
              }
            ]
          })
        }
      }
      return { ok: false, status: 404, headers: { get: () => null } }
    })
    expect(await fetchAccountAvatar('user@example.com', mockFetch as any)).toBeNull()
    const requested = mockFetch.mock.calls.map((call) => String(call[0]))
    expect(requested.some((url) => url.includes('evil.example.com'))).toBe(false)
  })
})
