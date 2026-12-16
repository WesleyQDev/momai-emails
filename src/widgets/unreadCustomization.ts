export const DEFAULT_UNREAD_LIMIT = 5

export const UNREAD_LIMIT_CHOICES = ['3', '5', '10']

const UNREAD_LIMIT_VALUES = UNREAD_LIMIT_CHOICES.map(Number)

export function resolveUnreadLimit(config?: Record<string, unknown> | null): number {
  const raw = (config as { limit?: unknown } | undefined)?.limit
  if (typeof raw !== 'number' && typeof raw !== 'string') return DEFAULT_UNREAD_LIMIT
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_UNREAD_LIMIT
  const floor = Math.floor(parsed)
  const bounded = Math.min(
    Math.max(floor, UNREAD_LIMIT_VALUES[0]),
    UNREAD_LIMIT_VALUES[UNREAD_LIMIT_VALUES.length - 1]
  )
  let closest = UNREAD_LIMIT_VALUES[0]
  for (const value of UNREAD_LIMIT_VALUES) {
    if (Math.abs(value - bounded) < Math.abs(closest - bounded)) closest = value
  }
  return closest
}

export function isUnreadConfigCustomized(config?: Record<string, unknown> | null): boolean {
  const raw = (config as { limit?: unknown } | undefined)?.limit
  if (raw === undefined || raw === null || raw === '') return false
  return resolveUnreadLimit(config) !== DEFAULT_UNREAD_LIMIT
}
