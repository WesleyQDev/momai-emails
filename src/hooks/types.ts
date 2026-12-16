// src/hooks/types.ts
// Shared types for the mailbox page hooks.

export type MailboxCategory = 'primary' | 'promotions' | 'social' | 'updates'

export type LoadEmailsFn = (
  folder?: string,
  accId?: string | null,
  silent?: boolean,
  forceRefresh?: boolean,
  category?: MailboxCategory
) => Promise<void>

export type TranslateFn = (key: string, vars?: Record<string, string | number>) => string
