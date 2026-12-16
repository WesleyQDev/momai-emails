import { emailApi } from '../../services/api'
import type { EmailMessage } from '../../services/types'

export interface WidgetEmail {
  id: string
  from: string
  subject: string
  snippet: string
  date: string
}

/** The list tool returns `from` as { name, address }; a raw String() would
 * render "[object Object]" in the widget. Exported for tests. */
export function formatWidgetSender(value: unknown, fallback = 'Unknown'): string {
  if (!value) return fallback
  if (typeof value === 'string') return value
  const entry = value as { name?: unknown; address?: unknown }
  const name = typeof entry.name === 'string' ? entry.name.trim() : ''
  const address = typeof entry.address === 'string' ? entry.address.trim() : ''
  return name || address || fallback
}

export interface WidgetEmailFallbacks {
  sender?: string
  subject?: string
}

/**
 * Lists unread inbox messages through the existing emailApi service.
 * Keeps the widget thin by reusing listEmails with unreadOnly.
 */
export async function fetchUnreadWidgetEmails(
  accountId?: string,
  folder = 'INBOX',
  limit = 5,
  fallbacks?: WidgetEmailFallbacks
): Promise<{ rows: WidgetEmail[]; total: number }> {
  // The widget shows no category tabs: skip Gmail category lookups entirely.
  const res = await emailApi.listEmails(folder, accountId, limit, true, 0, false)
  if (!res.ok) {
    throw new Error(typeof res.error === 'string' && res.error.trim() ? res.error : '')
  }
  const messages: EmailMessage[] = Array.isArray(res.messages) ? res.messages : []
  const safeLimit = Math.max(1, Math.floor(limit) || 5)
  const senderFallback = fallbacks?.sender ?? 'Unknown'
  const subjectFallback = fallbacks?.subject ?? '(no subject)'
  return {
    total: Number(typeof res.total === 'number' ? res.total : messages.length),
    rows: messages.slice(0, safeLimit).map((item, index) => ({
      id: String(item.id ?? item.messageId ?? `${index}`),
      from: formatWidgetSender(item.from, senderFallback),
      subject: String(item.subject ?? subjectFallback),
      snippet: String(item.snippet ?? (item as { preview?: unknown }).preview ?? ''),
      date: String(item.date ?? '')
    }))
  }
}
