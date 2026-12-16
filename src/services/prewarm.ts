// src/services/prewarm.ts
// Sequential background folder pre-warming queue.
// Pre-loads message headers for inactive folders in priority order with gentle throttling,
// ensuring 0ms instant display whenever the user navigates between folders.

import type { EmailFolder, EmailMessage } from './types'
import {
  isAllMailFolder,
  isDraftsFolder,
  isSentFolder,
  isVirtualStarredFolder
} from './folders'
import { SequentialQueue } from './queue'

/** Pause between two folder fetches so the shared IMAP socket is not flooded. */
export const PREWARM_THROTTLE_MS = 350

/** How many times a failed folder fetch is retried before it is dropped. */
export const PREWARM_MAX_ATTEMPTS = 3

/**
 * Assigns priority weights to standard and custom folders.
 * Lower weight = higher pre-warming priority.
 */
export function getFolderPriorityWeight(folder: EmailFolder): number {
  const role = (folder.role || '').toLowerCase()
  const name = (folder.name || '').toLowerCase()
  const path = (folder.path || '').toLowerCase()

  if (role === 'inbox' || name === 'inbox' || path === 'inbox') return 1
  if (isSentFolder(folder.name, folder.role)) return 2
  if (isDraftsFolder(folder.name, folder.role)) return 3
  if (role === 'junk' || name.includes('spam') || name.includes('junk')) return 4
  if (role === 'trash' || name.includes('trash') || name.includes('lixeir')) return 5
  if (role === 'archive' || name.includes('archive') || name.includes('arquivo')) return 6
  return 10 // custom folders
}

/**
 * Sorts server folders in priority order for background pre-warming,
 * skipping virtual folders and excluded folders.
 */
export function sortFoldersForPrewarm(folders: EmailFolder[]): EmailFolder[] {
  return folders
    .filter((f) => {
      if (!f || !f.path) return false
      if (isVirtualStarredFolder(f.path, folders)) return false
      if (isAllMailFolder(f)) return false
      return true
    })
    .sort((a, b) => getFolderPriorityWeight(a) - getFolderPriorityWeight(b))
}

/**
 * Merges a freshly fetched folder head with the messages already cached,
 * newest first. Background fetches return short heads that overlap the cache,
 * so replacing would shrink the instant list shown on the next open.
 */
export function mergeFolderMessages(
  existing: EmailMessage[],
  incoming: EmailMessage[],
  limit = 150
): EmailMessage[] {
  const seen = new Set<string>()
  const merged: EmailMessage[] = []
  for (const msg of [...incoming, ...existing]) {
    if (seen.has(msg.id)) continue
    seen.add(msg.id)
    merged.push(msg)
    if (merged.length >= limit) break
  }
  return merged
}

/**
 * Sorts messages newest first. Needed when batches fetched from different
 * depths of the mailbox are merged (e.g. the Gmail category supplement), so
 * the list order never depends on batch arrival order. Ties keep their
 * previous relative order.
 */
export function sortMessagesNewestFirst(messages: EmailMessage[]): EmailMessage[] {
  return messages
    .map((msg, index) => ({ msg, index }))
    .sort((a, b) => (b.msg.timestamp || 0) - (a.msg.timestamp || 0) || a.index - b.index)
    .map((entry) => entry.msg)
}

export interface PrewarmTaskOptions {
  accountId: string
  folders: EmailFolder[]
  isCached: (folderPath: string, accountId: string) => boolean
  fetchEmails: (folderPath: string, accountId: string) => Promise<{ ok: boolean; messages?: EmailMessage[] }>
  onFolderLoaded: (folderPath: string, accountId: string, messages: EmailMessage[]) => void
  throttleMs?: number
  maxAttempts?: number
}

/**
 * Session-scoped folder warmer. Calling `start` again with fresh folders for
 * the account that is already being warmed appends only the new folders to the
 * running queue instead of cancelling it and starting over, so frequent folder
 * list refreshes (new mail, sync, settings) cannot starve the queue.
 */
export class FolderPrewarmer {
  private currentAccountId: string | null = null
  private options: PrewarmTaskOptions | null = null
  private readonly queue = new SequentialQueue<EmailFolder>({
    keyOf: (folder) => folder.path,
    execute: async (folder, isCurrent) => {
      const accountId = this.currentAccountId
      const options = this.options
      if (!accountId || !options) return false
      if (options.isCached(folder.path, accountId)) return true
      const res = await options.fetchEmails(folder.path, accountId)
      if (!isCurrent()) return false
      if (res && res.ok && Array.isArray(res.messages)) {
        options.onFolderLoaded(folder.path, accountId, res.messages)
        return true
      }
      return false
    },
    throttleMs: () => {
      const options = this.options
      return options && typeof options.throttleMs === 'number' ? options.throttleMs : PREWARM_THROTTLE_MS
    },
    maxAttempts: () => {
      const options = this.options
      return options && typeof options.maxAttempts === 'number' ? options.maxAttempts : PREWARM_MAX_ATTEMPTS
    },
    throttleOnlyWhilePending: false
  })

  public start(options: PrewarmTaskOptions): void {
    if (this.currentAccountId === options.accountId && this.queue.isRunning) {
      this.options = options
      this.enqueue(options.folders)
      return
    }

    this.reset()
    this.options = options
    this.currentAccountId = options.accountId
    this.enqueue(options.folders)
    this.queue.start()
  }

  public stop(): void {
    this.reset()
  }

  public isActive(): boolean {
    return this.queue.isRunning
  }

  private reset(): void {
    this.queue.stop()
    this.currentAccountId = null
    this.options = null
  }

  private enqueue(folders: EmailFolder[]): void {
    this.queue.enqueue(sortFoldersForPrewarm(folders))
    this.queue.sortPending((a, b) => getFolderPriorityWeight(a) - getFolderPriorityWeight(b))
  }
}
