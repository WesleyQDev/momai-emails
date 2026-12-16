// src/services/body-prefetch.ts
// Low-priority queue that warms full message bodies in the background so
// opening an email never waits on the IMAP download. It reuses the same
// single-flight rules as the header warmer: cached messages are skipped,
// failures are retried a bounded number of times and the queue is capped.

import type { EmailMessage } from './types'
import { SequentialQueue } from './queue'

/** Pause between two body fetches so the shared IMAP socket stays responsive. */
export const BODY_PREFETCH_THROTTLE_MS = 150

/** How many messages per folder are warmed right after its headers load. */
export const BODY_PREFETCH_PER_FOLDER = 10

/** How many times a failed body fetch is retried before it is dropped. */
export const BODY_PREFETCH_MAX_ATTEMPTS = 2

/** Hard cap on queued messages to keep renderer memory bounded. */
export const BODY_PREFETCH_MAX_QUEUE = 200

export type BodyPrefetchPriority = 'urgent' | 'low'

export interface BodyPrefetchOptions {
  isCached: (accountId: string, messageId: string) => boolean
  fetchBody: (message: EmailMessage, accountId: string) => Promise<{ ok: boolean; email?: EmailMessage }>
  onBodyLoaded: (accountId: string, message: EmailMessage, email: EmailMessage) => void
  throttleMs?: number
  maxAttempts?: number
}

interface BodyPrefetchTask {
  accountId: string
  message: EmailMessage
}

function taskKey(task: BodyPrefetchTask): string {
  return `${task.accountId}:${task.message.id}`
}

export class BodyPrefetcher {
  private options: BodyPrefetchOptions | null = null
  private readonly queue = new SequentialQueue<BodyPrefetchTask>({
    keyOf: taskKey,
    filter: (task) => {
      const options = this.options
      return options ? !options.isCached(task.accountId, task.message.id) : false
    },
    execute: async (task, isCurrent) => {
      const options = this.options
      if (!options) return false
      if (options.isCached(task.accountId, task.message.id)) return true
      const res = await options.fetchBody(task.message, task.accountId)
      if (!isCurrent()) return false
      if (res && res.ok && res.email) {
        options.onBodyLoaded(task.accountId, task.message, res.email)
        return true
      }
      return false
    },
    throttleMs: () => {
      const options = this.options
      return options && typeof options.throttleMs === 'number' ? options.throttleMs : BODY_PREFETCH_THROTTLE_MS
    },
    maxAttempts: () => {
      const options = this.options
      return options && typeof options.maxAttempts === 'number' ? options.maxAttempts : BODY_PREFETCH_MAX_ATTEMPTS
    },
    maxQueue: BODY_PREFETCH_MAX_QUEUE,
    throttleOnlyWhilePending: true
  })

  public configure(options: BodyPrefetchOptions): void {
    this.options = options
  }

  /**
   * Queues messages for background warming. `urgent` tasks (hover, just-opened
   * message) jump ahead of the low-priority folder queue.
   */
  public enqueue(
    accountId: string,
    messages: EmailMessage[],
    priority: BodyPrefetchPriority = 'low'
  ): void {
    const options = this.options
    if (!options || !accountId) return

    const tasks: BodyPrefetchTask[] = []
    for (const message of messages) {
      if (!message || !message.id) continue
      tasks.push({ accountId, message })
    }
    if (tasks.length === 0) return

    const accepted = this.queue.enqueue(tasks, priority === 'urgent' ? 'front' : 'back')
    if (accepted === 0) return
    this.queue.start()
  }

  /** Drops the queue and cancels the in-flight fetch (account switch / unmount). */
  public stop(): void {
    this.queue.stop()
  }

  public get pendingCount(): number {
    return this.queue.pendingCount
  }
}
