import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

vi.mock('momai:sdk', () => ({
  default: {
    media: {
      proxyUrl: (remoteUrl: string) =>
        `http://127.0.0.1:8050/media/image-proxy?url=${encodeURIComponent(remoteUrl)}`
    }
  }
}))

vi.mock('dompurify', () => ({
  default: {
    sanitize: (raw: string) => raw
  }
}))

describe('EmailHtmlViewer remote images', () => {
  it('rewrites remote email images to the host image proxy in the iframe document', async () => {
    const { EmailHtmlViewer } = await import('../src/components/EmailHtmlViewer')
    const html =
      '<img alt="LinkedIn" src="https://static.licdn.com/aero-v1/sc/h/logo"><div style="background-image:url(https://cdn.example.com/hero.png)">Hi</div>'
    const markup = renderToStaticMarkup(createElement(EmailHtmlViewer, { html }))

    expect(markup).toContain('http://127.0.0.1:8050/media/image-proxy?url=')
    expect(markup).toContain(encodeURIComponent('https://static.licdn.com/aero-v1/sc/h/logo'))
    expect(markup).not.toContain('src=&quot;https://static.licdn.com')
  })
})
