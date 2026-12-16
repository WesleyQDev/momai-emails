import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('momai:sdk', () => ({ default: {} }))
vi.mock('../src/services/pdf-preview', () => ({ renderPdfFirstPageToDataUrl: vi.fn(async () => null) }))
vi.mock('../src/services/api', () => ({
  emailApi: { getAttachmentPreview: vi.fn() }
}))

import { emailApi } from '../src/services/api'
import { fetchAttachmentPreviewCached, getAttachmentPreviewCacheKey } from '../src/components/AttachmentBadge'

const mockPreview = vi.mocked(emailApi.getAttachmentPreview)

describe('fetchAttachmentPreviewCached', () => {
  beforeEach(() => {
    mockPreview.mockReset()
  })

  it('deduplicates concurrent requests for the same message + filename', async () => {
    mockPreview.mockResolvedValue({ ok: true, previewDataUrl: 'data:image/png;base64,AAA' } as any)
    const params = { messageId: 'msg-dedup', filename: 'doc.pdf', folder: 'INBOX' }

    const [first, second] = await Promise.all([
      fetchAttachmentPreviewCached(params),
      fetchAttachmentPreviewCached(params)
    ])

    expect(first).toBe('data:image/png;base64,AAA')
    expect(second).toBe(first)
    expect(mockPreview).toHaveBeenCalledTimes(1)
  })

  it('reuses a successful preview on remount instead of refetching', async () => {
    mockPreview.mockResolvedValue({ ok: true, previewDataUrl: 'data:image/png;base64,BBB' } as any)
    const params = { messageId: 'msg-cache', filename: 'planilha.xlsx', folder: 'INBOX' }

    await fetchAttachmentPreviewCached(params)
    const again = await fetchAttachmentPreviewCached(params)

    expect(again).toBe('data:image/png;base64,BBB')
    expect(mockPreview).toHaveBeenCalledTimes(1)
  })

  it('does not share entries across filenames or folders', async () => {
    mockPreview.mockResolvedValue({ ok: true, previewDataUrl: 'data:x' } as any)

    await fetchAttachmentPreviewCached({ messageId: 'msg-keys', filename: 'a.pdf', folder: 'INBOX' })
    await fetchAttachmentPreviewCached({ messageId: 'msg-keys', filename: 'b.pdf', folder: 'INBOX' })
    await fetchAttachmentPreviewCached({ messageId: 'msg-keys', filename: 'a.pdf', folder: 'Archive' })

    expect(mockPreview).toHaveBeenCalledTimes(3)
    expect(getAttachmentPreviewCacheKey('1', 'a.pdf', 'INBOX')).not.toBe(
      getAttachmentPreviewCacheKey('1', 'a.pdf', 'Archive')
    )
  })

  it('evicts failures so a remount can retry', async () => {
    mockPreview
      .mockResolvedValueOnce({ ok: false, error: 'boom' } as any)
      .mockResolvedValueOnce({ ok: true, previewDataUrl: 'data:retry' } as any)
    const params = { messageId: 'msg-retry', filename: 'foto.png', folder: 'INBOX' }

    await expect(fetchAttachmentPreviewCached(params)).resolves.toBeNull()
    await expect(fetchAttachmentPreviewCached(params)).resolves.toBe('data:retry')
    expect(mockPreview).toHaveBeenCalledTimes(2)
  })

  it('lazy-loads the PDF preview module instead of importing pdfjs into the page bundle (UI-27)', () => {
    const source = readFileSync(
      fileURLToPath(new URL('../src/components/AttachmentBadge.tsx', import.meta.url)),
      'utf8'
    )
    expect(source).not.toMatch(
      /import\s*\{\s*renderPdfFirstPageToDataUrl\s*\}\s*from\s*['"]\.\.\/services\/pdf-preview['"]/
    )
    expect(source).toContain("import('../services/pdf-preview')")
    expect(source).toContain('React.memo(function AttachmentBadge')
  })
})
