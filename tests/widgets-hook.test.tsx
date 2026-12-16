// @vitest-environment jsdom
import { act, cleanup, render, renderHook, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('momai:sdk', () => ({ default: {} }))
vi.mock('../src/widgets/services/emailWidgets', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/widgets/services/emailWidgets')>()
  return { ...actual, fetchUnreadWidgetEmails: vi.fn() }
})

import { fetchUnreadWidgetEmails, type WidgetEmail } from '../src/widgets/services/emailWidgets'
import {
  UNREAD_WIDGET_REFRESH_MS,
  useUnreadEmailsWidget,
  type UnreadConfig
} from '../src/widgets/hooks/useUnreadEmailsWidget'
import EmailsUnreadWidget from '../src/widgets/unread'
import { deferred, waitUntil } from './helpers/async'
import { setGlobalLocale, setGlobalSdk } from './helpers/globals'

const fetchMock = vi.mocked(fetchUnreadWidgetEmails)

function makeRow(overrides: Partial<WidgetEmail> = {}): WidgetEmail {
  return {
    id: '1',
    from: 'Ada Lovelace',
    subject: 'Hello',
    snippet: 'Preview text',
    date: '2026-10-06T10:00:00.000Z',
    ...overrides
  }
}

describe('useUnreadEmailsWidget', () => {
  beforeEach(() => {
    setGlobalLocale('en-US')
    fetchMock.mockReset()
  })

  afterEach(() => {
    vi.useRealTimers()
    setGlobalSdk(undefined)
    Reflect.deleteProperty(document, 'visibilityState')
    cleanup()
  })

  it('loads unread rows with the normalized limit and localized fallbacks', async () => {
    const rows = [makeRow(), makeRow({ id: '2', from: 'Grace', subject: 'Second' })]
    fetchMock.mockResolvedValue({ rows, total: 12 })

    const { result } = renderHook(() =>
      useUnreadEmailsWidget(false, { accountId: 'acc_1', folder: 'Archive', limit: 10 })
    )
    expect(result.current.loading).toBe(true)

    await waitUntil(() => {
      expect(result.current.loading).toBe(false)
      expect(result.current.rows).toEqual(rows)
      expect(result.current.total).toBe(12)
      expect(result.current.error).toBe('')
    })
    expect(fetchMock).toHaveBeenCalledWith('acc_1', 'Archive', 10, {
      sender: 'Unknown',
      subject: '(No subject)'
    })
  })

  it('surfaces the backend error message and clears rows/total', async () => {
    fetchMock.mockResolvedValue({ rows: [makeRow()], total: 1 })
    const { result, rerender } = renderHook(
      ({ folder }: { folder: string }) => useUnreadEmailsWidget(false, { accountId: 'acc_1', folder }),
      { initialProps: { folder: 'INBOX' } }
    )
    await waitUntil(() => expect(result.current.rows).toHaveLength(1))

    fetchMock.mockRejectedValue(new Error('backend offline'))
    rerender({ folder: 'Sent' })
    await waitUntil(() => {
      expect(result.current.loading).toBe(false)
      expect(result.current.error).toBe('backend offline')
      expect(result.current.rows).toEqual([])
      expect(result.current.total).toBe(0)
    })
  })

  it('uses the localized fallback when the error has no message', async () => {
    fetchMock.mockRejectedValue(new Error('   '))
    const { result } = renderHook(() => useUnreadEmailsWidget(false, { accountId: 'acc_1' }))

    await waitUntil(() => {
      expect(result.current.loading).toBe(false)
      expect(result.current.error).toBe('Could not load unread emails.')
    })
  })

  it('stops loading and skips fetching while the host edits the widget', async () => {
    const { result } = renderHook(() => useUnreadEmailsWidget(true, { accountId: 'acc_1' }))

    await waitUntil(() => expect(result.current.loading).toBe(false))
    expect(result.current).toEqual({ loading: false, error: '', rows: [], total: 0 })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('ignores a stale response after the config changes', async () => {
    const first = deferred<{ rows: WidgetEmail[]; total: number }>()
    const second = deferred<{ rows: WidgetEmail[]; total: number }>()
    fetchMock.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)

    const { result, rerender } = renderHook(
      ({ config }: { config: UnreadConfig }) => useUnreadEmailsWidget(false, config),
      { initialProps: { config: { accountId: 'acc_1', folder: 'INBOX', limit: 3 } } }
    )
    rerender({ config: { accountId: 'acc_2', folder: 'Archive', limit: 10 } })

    const freshRow = makeRow({ id: '2', subject: 'Fresh' })
    await act(async () => {
      second.resolve({ rows: [freshRow], total: 1 })
      await second.promise
    })
    await waitUntil(() => expect(result.current.rows).toEqual([freshRow]))

    await act(async () => {
      first.resolve({ rows: [makeRow({ id: 'stale' })], total: 99 })
      await first.promise
    })
    expect(result.current.rows).toEqual([freshRow])
    expect(result.current.total).toBe(1)
    expect(fetchMock).toHaveBeenNthCalledWith(2, 'acc_2', 'Archive', 10, {
      sender: 'Unknown',
      subject: '(No subject)'
    })
  })

  it('refreshes on the interval, skips hidden tabs and refetches on visibilitychange', async () => {
    vi.useFakeTimers()
    fetchMock.mockResolvedValue({ rows: [makeRow()], total: 1 })

    const { result } = renderHook(() => useUnreadEmailsWidget(false, { accountId: 'acc_1' }))
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(result.current.loading).toBe(false)
    expect(fetchMock).toHaveBeenCalledTimes(1)

    await act(async () => {
      vi.advanceTimersByTime(UNREAD_WIDGET_REFRESH_MS)
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(fetchMock).toHaveBeenCalledTimes(2)

    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
    await act(async () => {
      vi.advanceTimersByTime(UNREAD_WIDGET_REFRESH_MS)
      await Promise.resolve()
    })
    expect(fetchMock).toHaveBeenCalledTimes(2)

    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'))
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('stops refreshing after unmount', async () => {
    vi.useFakeTimers()
    fetchMock.mockResolvedValue({ rows: [], total: 0 })

    const { unmount } = renderHook(() => useUnreadEmailsWidget(false, { accountId: 'acc_1' }))
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)

    unmount()
    await act(async () => {
      vi.advanceTimersByTime(UNREAD_WIDGET_REFRESH_MS * 3)
      await Promise.resolve()
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})

describe('EmailsUnreadWidget states', () => {
  beforeEach(() => {
    setGlobalLocale('en-US')
    fetchMock.mockReset()
  })

  afterEach(() => {
    setGlobalSdk(undefined)
    cleanup()
  })

  it('shows the setup hint when no account is configured', () => {
    fetchMock.mockResolvedValue({ rows: [], total: 0 })
    render(<EmailsUnreadWidget config={{}} />)

    expect(screen.getByText('Add again from the Gallery and select an account.')).toBeTruthy()
  })

  it('renders loaded rows honoring appearance and size props', async () => {
    fetchMock.mockResolvedValue({
      rows: [makeRow({ from: 'Ada', subject: 'Subject line', snippet: 'Snippet line' })],
      total: 7
    })
    const { container } = render(
      <EmailsUnreadWidget
        config={{ accountId: 'acc_1', limit: 10 }}
        appearance="transparent"
        size="expanded"
      />
    )

    expect(await screen.findByText('Ada')).toBeTruthy()
    expect(screen.getByText('Subject line')).toBeTruthy()
    expect(screen.getByText('Snippet line')).toBeTruthy()
    expect(screen.getByText('7')).toBeTruthy()
    const root = container.querySelector('.unread-widget-container')
    expect(root?.getAttribute('data-appearance')).toBe('transparent')
    expect(root?.getAttribute('data-size')).toBe('expanded')
    const row = container.querySelector('.unread-widget-row')
    expect(row?.className).toContain('bg-transparent')
  })

  it('renders backend failures instead of an empty inbox', async () => {
    fetchMock.mockRejectedValue(new Error('worker offline'))
    render(<EmailsUnreadWidget config={{ accountId: 'acc_1' }} />)

    expect(await screen.findByText('worker offline')).toBeTruthy()
    expect(screen.queryByText('Inbox zero.')).toBeNull()
  })
})
