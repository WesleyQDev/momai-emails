// src/services/queue.ts
// Sequential background queue with throttle, bounded retries, dedupe,
// priority insertion and generation-based cancellation. Shared by the folder
// pre-warmer and the body prefetcher so both keep identical scheduling rules.

export type QueuePriority = 'front' | 'back'

export interface SequentialQueueConfig<T> {
  /** Stable identity used for dedupe and retry bookkeeping. */
  keyOf: (task: T) => string
  /**
   * Runs one task. `isCurrent` becomes false after stop()/restart while the
   * task is in flight. Returning true marks the task handled (dropped);
   * returning false or throwing schedules a bounded retry.
   */
  execute: (task: T, isCurrent: () => boolean) => boolean | Promise<boolean>
  /** Optional enqueue-time filter, evaluated after the duplicate-key check. */
  filter?: (task: T) => boolean
  /** Pause between tasks in ms. Functions are resolved per iteration. */
  throttleMs?: number | (() => number)
  /** Maximum attempts including the first. Functions are resolved per retry. */
  maxAttempts?: number | (() => number)
  /** Hard cap on queued tasks; overflow drops tasks from the tail. */
  maxQueue?: number | (() => number)
  /**
   * When true, the trailing pause after the last queued task is skipped.
   * Default false keeps a pause after every task.
   */
  throttleOnlyWhilePending?: boolean
  /** Injectable delay override for tests. */
  delay?: (ms: number) => Promise<void>
}

function resolveNumber(value: number | (() => number) | undefined, fallback: number): number {
  const resolved = typeof value === 'function' ? value() : value
  return typeof resolved === 'number' ? resolved : fallback
}

function defaultDelay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export class SequentialQueue<T> {
  private readonly config: SequentialQueueConfig<T>
  private queue: T[] = []
  private queuedKeys = new Set<string>()
  private attempts = new Map<string, number>()
  private generation = 0
  private cancelled = false
  private running = false

  constructor(config: SequentialQueueConfig<T>) {
    this.config = config
  }

  public get isRunning(): boolean {
    return this.running
  }

  public get pendingCount(): number {
    return this.queue.length
  }

  /**
   * Adds tasks in order, skipping keys already queued or in flight.
   * Returns how many tasks were accepted. Does not start processing.
   */
  public enqueue(tasks: T[], priority: QueuePriority = 'back'): number {
    const accepted: T[] = []
    for (const task of tasks) {
      const key = this.config.keyOf(task)
      if (this.queuedKeys.has(key)) continue
      if (this.config.filter && !this.config.filter(task)) continue
      this.queuedKeys.add(key)
      accepted.push(task)
    }
    if (accepted.length === 0) return 0

    if (priority === 'front') this.queue.unshift(...accepted)
    else this.queue.push(...accepted)

    this.trimQueue()
    return accepted.length
  }

  /** Sorts the pending (not in-flight) tasks with a comparator. */
  public sortPending(compare: (a: T, b: T) => number): void {
    this.queue.sort(compare)
  }

  /** Starts or resumes processing queued tasks. Safe to call while running. */
  public start(): void {
    this.cancelled = false
    if (this.running) return
    void this.pump()
  }

  /** Cancels the in-flight generation and drops everything queued. */
  public stop(): void {
    this.generation += 1
    this.cancelled = true
    this.running = false
    this.queue = []
    this.queuedKeys.clear()
    this.attempts.clear()
  }

  private trimQueue(): void {
    const maxQueue = resolveNumber(this.config.maxQueue, Number.POSITIVE_INFINITY)
    while (this.queue.length > maxQueue) {
      const dropped = this.queue.pop()
      if (dropped === undefined) break
      this.queuedKeys.delete(this.config.keyOf(dropped))
    }
  }

  private isCurrent(generation: number): boolean {
    return !this.cancelled && this.generation === generation
  }

  private async pump(): Promise<void> {
    if (this.running) return
    const generation = this.generation
    this.running = true

    while (this.isCurrent(generation) && this.queue.length > 0) {
      const task = this.queue.shift() as T
      const key = this.config.keyOf(task)
      const throttle = resolveNumber(this.config.throttleMs, 0)

      let handled = false
      try {
        handled = Boolean(await this.config.execute(task, () => this.isCurrent(generation)))
      } catch {
        handled = false
      }

      if (!this.isCurrent(generation)) break

      if (handled) {
        this.attempts.delete(key)
        this.queuedKeys.delete(key)
      } else {
        this.retry(key, task)
      }

      if (!this.isCurrent(generation)) break
      if (throttle > 0 && (!this.config.throttleOnlyWhilePending || this.queue.length > 0)) {
        const delay = this.config.delay ?? defaultDelay
        await delay(throttle)
      }
    }

    if (this.generation === generation) {
      this.running = false
    }
  }

  private retry(key: string, task: T): void {
    const attempts = (this.attempts.get(key) || 0) + 1
    const maxAttempts = resolveNumber(this.config.maxAttempts, 1)
    if (attempts < maxAttempts) {
      this.attempts.set(key, attempts)
      this.queue.push(task)
      this.queuedKeys.add(key)
      return
    }
    this.attempts.delete(key)
    this.queuedKeys.delete(key)
  }
}
