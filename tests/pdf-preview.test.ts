// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'

const getDocument = vi.fn()

vi.mock('pdfjs-dist', () => ({
  getDocument: (...args: unknown[]) => getDocument(...args)
}))

import { renderPdfFirstPageToDataUrl } from '../src/services/pdf-preview'

interface FakePage {
  getViewport: ReturnType<typeof vi.fn>
  render: ReturnType<typeof vi.fn>
}

function mockPdfDocument(options: { numPages?: number; renderError?: Error } = {}): {
  pdf: { numPages: number; getPage: ReturnType<typeof vi.fn> }
  page: FakePage
} {
  const page: FakePage = {
    getViewport: vi.fn(({ scale }: { scale: number }) => ({
      width: 640 * scale,
      height: 480 * scale
    })),
    render: vi.fn(() =>
      options.renderError
        ? { promise: Promise.reject(options.renderError) }
        : { promise: Promise.resolve() }
    )
  }
  const pdf = {
    numPages: options.numPages ?? 1,
    getPage: vi.fn(async () => page)
  }
  getDocument.mockReturnValue({ promise: Promise.resolve(pdf) })
  return { pdf, page }
}

function mockCanvas() {
  const getContext = vi
    .spyOn(HTMLCanvasElement.prototype, 'getContext')
    .mockReturnValue({} as CanvasRenderingContext2D)
  const toDataURL = vi
    .spyOn(HTMLCanvasElement.prototype, 'toDataURL')
    .mockReturnValue('data:image/jpeg;base64,THUMB')
  return { getContext, toDataURL }
}

function mockWarn() {
  return vi.spyOn(console, 'warn').mockImplementation(() => {})
}

describe('renderPdfFirstPageToDataUrl', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('renders the first page of a Uint8Array into a 320px JPEG thumbnail', async () => {
    getDocument.mockReset()
    const warnSpy = mockWarn()
    const { getContext, toDataURL } = mockCanvas()
    const { page } = mockPdfDocument()
    const data = new Uint8Array([1, 2, 3, 4])

    const result = await renderPdfFirstPageToDataUrl(data)

    expect(result).toBe('data:image/jpeg;base64,THUMB')
    expect(getDocument).toHaveBeenCalledWith({ data, useSystemFonts: true })
    expect(page.getViewport).toHaveBeenNthCalledWith(1, { scale: 1.0 })
    expect(page.getViewport).toHaveBeenNthCalledWith(2, { scale: 0.5 })
    expect(page.render).toHaveBeenCalledTimes(1)
    const renderArgs = page.render.mock.calls[0][0] as {
      canvas: HTMLCanvasElement
      canvasContext: CanvasRenderingContext2D
      viewport: { width: number; height: number }
    }
    expect(renderArgs.canvas.width).toBe(320)
    expect(renderArgs.canvas.height).toBe(240)
    expect(renderArgs.canvasContext).toBe(getContext.mock.results[0].value)
    expect(renderArgs.viewport).toEqual({ width: 320, height: 240 })
    expect(toDataURL).toHaveBeenCalledWith('image/jpeg', 0.85)
    expect(warnSpy).not.toHaveBeenCalled()
  })

  it('decodes base64 strings and wraps ArrayBuffer input as Uint8Array bytes', async () => {
    getDocument.mockReset()
    mockCanvas()
    mockPdfDocument()
    await renderPdfFirstPageToDataUrl(btoa('%PDF-1.4'))
    const stringCall = getDocument.mock.calls[0][0] as { data: Uint8Array }
    expect(new TextDecoder().decode(stringCall.data)).toBe('%PDF-1.4')

    mockPdfDocument()
    const buffer = new Uint8Array([9, 8, 7]).buffer
    await renderPdfFirstPageToDataUrl(buffer)
    const bufferCall = getDocument.mock.calls[1][0] as { data: Uint8Array }
    expect(Array.from(bufferCall.data)).toEqual([9, 8, 7])
  })

  it('returns null without rendering when the PDF has no pages', async () => {
    getDocument.mockReset()
    const warnSpy = mockWarn()
    mockCanvas()
    const { pdf } = mockPdfDocument({ numPages: 0 })

    await expect(renderPdfFirstPageToDataUrl(new Uint8Array([1]))).resolves.toBeNull()
    expect(pdf.getPage).not.toHaveBeenCalled()
    expect(warnSpy).not.toHaveBeenCalled()
  })

  it('returns null when the 2D canvas context is unavailable', async () => {
    getDocument.mockReset()
    const { getContext, toDataURL } = mockCanvas()
    mockPdfDocument()
    getContext.mockReturnValueOnce(null)

    await expect(renderPdfFirstPageToDataUrl(new Uint8Array([1]))).resolves.toBeNull()
    expect(toDataURL).not.toHaveBeenCalled()
  })

  it('returns null and warns when pdfjs rejects, page rendering fails or input is invalid', async () => {
    getDocument.mockReset()
    const warnSpy = mockWarn()
    mockCanvas()

    getDocument.mockReturnValueOnce({ promise: Promise.reject(new Error('bad pdf')) })
    await expect(renderPdfFirstPageToDataUrl(new Uint8Array([1]))).resolves.toBeNull()
    expect(warnSpy).toHaveBeenCalledTimes(1)

    mockPdfDocument({ renderError: new Error('canvas failure') })
    await expect(renderPdfFirstPageToDataUrl(new Uint8Array([1]))).resolves.toBeNull()
    expect(warnSpy).toHaveBeenCalledTimes(2)

    await expect(renderPdfFirstPageToDataUrl('not base64!')).resolves.toBeNull()
    expect(warnSpy).toHaveBeenCalledTimes(3)
  })
})
