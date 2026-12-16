import { useEffect, useState } from 'react'
import { fetchUnreadWidgetEmails, type WidgetEmail } from '../services/emailWidgets'
import { resolveUnreadLimit } from '../unreadCustomization'
import { useExtensionLocale } from '../../services/i18n'

export const UNREAD_WIDGET_REFRESH_MS = 60_000

export interface UnreadConfig {
  accountId?: string
  folder?: string
  limit?: number
}

interface UnreadState {
  loading: boolean
  error: string
  rows: WidgetEmail[]
  total: number
}

export function useUnreadEmailsWidget(
  isEditing: boolean,
  config: UnreadConfig
): UnreadState {
  const { t } = useExtensionLocale()
  const [state, setState] = useState<UnreadState>({ loading: true, error: '', rows: [], total: 0 })
  const accountId = config.accountId
  const folder = config.folder ?? 'INBOX'
  // Customization stores the choice as a string ("3"/"5"/"10"), so it must go
  // through the resolver; otherwise the tool would ignore it.
  const limit = resolveUnreadLimit(config as Record<string, unknown>)

  useEffect(() => {
    if (isEditing) {
      setState((prev) => (prev.loading ? { ...prev, loading: false } : prev))
      return
    }
    let cancelled = false
    let inFlight = false
    async function load(showLoading: boolean): Promise<void> {
      if (inFlight) return
      inFlight = true
      if (showLoading) setState((prev) => ({ ...prev, loading: true, error: '' }))
      try {
        const result = await fetchUnreadWidgetEmails(accountId, folder, limit, {
          sender: t('notifications.unknownSender'),
          subject: t('notifications.noSubject')
        })
        if (!cancelled) setState({ loading: false, error: '', rows: result.rows, total: result.total })
      } catch (err) {
        if (!cancelled) {
          const message = err instanceof Error && err.message.trim() ? err.message : t('widget.unread.error')
          setState({ loading: false, error: message, rows: [], total: 0 })
        }
      } finally {
        inFlight = false
      }
    }
    void load(true)

    // The host gives no dedicated refresh hook, so keep the unread count fresh
    // while the widget stays mounted (and refresh when returning to the app).
    const interval = setInterval(() => {
      if (typeof document === 'undefined' || document.visibilityState !== 'hidden') {
        void load(false)
      }
    }, UNREAD_WIDGET_REFRESH_MS)
    const handleVisibility = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        void load(false)
      }
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibility)
    }
    return () => {
      cancelled = true
      clearInterval(interval)
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibility)
      }
    }
  }, [isEditing, accountId, folder, limit, t])

  return state
}
