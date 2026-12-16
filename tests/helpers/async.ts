// Deterministic async test helpers: replaces fixed sleeps with deferred gates
// and condition polling so tests fail fast and never depend on wall-clock slop.
import { vi } from 'vitest'

export interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T | PromiseLike<T>) => void
  reject: (reason?: unknown) => void
}

export function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

/**
 * Polls an assertion callback until it stops throwing. Uses a tight interval
 * so in-memory queues settle immediately while still giving real IO a bound.
 */
export async function waitUntil(condition: () => void | Promise<void>, timeout = 2000): Promise<void> {
  await vi.waitFor(condition, { interval: 1, timeout })
}

/** Lets queued promise reactions drain without using wall-clock timers. */
export async function flushMicrotasks(turns = 4): Promise<void> {
  for (let index = 0; index < turns; index += 1) {
    await Promise.resolve()
  }
}
