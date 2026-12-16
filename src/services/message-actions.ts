// src/services/message-actions.ts
// Pure helpers shared by the mailbox page's optimistic message actions.

import type { EmailMessage } from './types'

/**
 * Counts unread messages per origin folder for the given ids so a batch
 * delete/mark-read can apply the same folder unread decrement atomically.
 */
export function collectUnreadDecrements(
  messages: EmailMessage[],
  ids: string[],
  fallbackFolder: string
): Map<string, number> {
  const idSet = new Set(ids)
  const deltas = new Map<string, number>()
  for (const message of messages) {
    if (idSet.has(message.id) && !message.read) {
      const origin = message.folder || fallbackFolder
      deltas.set(origin, (deltas.get(origin) || 0) - 1)
    }
  }
  return deltas
}

/**
 * Runs a sequential batch operation and returns how many items failed.
 * Thrown errors count as failures too; callers surface the total once.
 */
export async function runMessageBatch(
  ids: string[],
  run: (id: string) => Promise<boolean>
): Promise<number> {
  let failures = 0
  for (const id of ids) {
    try {
      const ok = await run(id)
      if (!ok) failures += 1
    } catch {
      failures += 1
    }
  }
  return failures
}
