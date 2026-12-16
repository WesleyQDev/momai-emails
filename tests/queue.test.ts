import { describe, it, expect } from 'vitest'
import { SequentialQueue } from '../src/services/queue'
import { deferred, flushMicrotasks, waitUntil } from './helpers/async'

describe('SequentialQueue', () => {
  it('runs tasks one at a time, awaiting each before starting the next', async () => {
    const events: string[] = []
    const queue = new SequentialQueue<{ id: string }>({
      keyOf: (task) => task.id,
      execute: async (task) => {
        events.push(`start:${task.id}`)
        await Promise.resolve()
        events.push(`end:${task.id}`)
        return true
      }
    })

    queue.enqueue([{ id: '1' }, { id: '2' }])
    queue.start()
    await waitUntil(() => expect(queue.isRunning).toBe(false))

    expect(events).toEqual(['start:1', 'end:1', 'start:2', 'end:2'])
    expect(queue.pendingCount).toBe(0)
  })

  it('dedupes keys already queued or in flight', async () => {
    const gate = deferred()
    const calls: string[] = []
    const queue = new SequentialQueue<{ id: string }>({
      keyOf: (task) => task.id,
      execute: async (task) => {
        calls.push(task.id)
        if (task.id === '1') await gate.promise
        return true
      }
    })

    queue.enqueue([{ id: '1' }, { id: '2' }])
    queue.start()
    expect(queue.enqueue([{ id: '1' }, { id: '2' }])).toBe(0)
    gate.resolve()
    await waitUntil(() => expect(calls).toEqual(['1', '2']))

    expect(queue.isRunning).toBe(false)
  })

  it('inserts front-priority tasks ahead of the pending queue', async () => {
    const gate = deferred()
    const calls: string[] = []
    const queue = new SequentialQueue<{ id: string }>({
      keyOf: (task) => task.id,
      execute: async (task) => {
        calls.push(task.id)
        if (task.id === 'a') await gate.promise
        return true
      }
    })

    queue.enqueue([{ id: 'a' }, { id: 'b' }])
    queue.start()
    queue.enqueue([{ id: 'z' }], 'front')
    gate.resolve()
    await waitUntil(() => expect(calls).toEqual(['a', 'z', 'b']))

    expect(queue.isRunning).toBe(false)
  })

  it('retries failed tasks up to maxAttempts and drops them afterwards', async () => {
    const calls: string[] = []
    let succeed = false
    const queue = new SequentialQueue<string>({
      keyOf: (task) => task,
      maxAttempts: 2,
      execute: async (task) => {
        calls.push(task)
        return succeed
      }
    })

    queue.enqueue(['x'])
    queue.start()
    await waitUntil(() => {
      expect(calls).toEqual(['x', 'x'])
      expect(queue.isRunning).toBe(false)
    })

    expect(queue.pendingCount).toBe(0)

    // A dropped key can be queued again later.
    succeed = true
    expect(queue.enqueue(['x'])).toBe(1)
    queue.start()
    await waitUntil(() => expect(calls).toEqual(['x', 'x', 'x']))
    expect(queue.isRunning).toBe(false)
  })

  it('treats thrown execute errors as failures and retries them', async () => {
    const calls: string[] = []
    const queue = new SequentialQueue<string>({
      keyOf: (task) => task,
      maxAttempts: 2,
      execute: async (task) => {
        calls.push(task)
        if (calls.length === 1) throw new Error('transient')
        return true
      }
    })

    queue.enqueue(['x'])
    queue.start()
    await waitUntil(() => {
      expect(calls).toEqual(['x', 'x'])
      expect(queue.isRunning).toBe(false)
    })

    expect(queue.pendingCount).toBe(0)
  })

  it('applies the throttle via the injected delay, with optional trailing skip', async () => {
    const delays: number[] = []
    const queue = new SequentialQueue<string>({
      keyOf: (task) => task,
      throttleMs: 25,
      delay: async (ms) => {
        delays.push(ms)
      },
      execute: async () => true
    })

    queue.enqueue(['a', 'b'])
    queue.start()
    await waitUntil(() => {
      expect(delays).toEqual([25, 25])
      expect(queue.isRunning).toBe(false)
    })

    const pendingOnlyDelays: number[] = []
    const pendingOnly = new SequentialQueue<string>({
      keyOf: (task) => task,
      throttleMs: 10,
      throttleOnlyWhilePending: true,
      delay: async (ms) => {
        pendingOnlyDelays.push(ms)
      },
      execute: async () => true
    })
    pendingOnly.enqueue(['a', 'b'])
    pendingOnly.start()
    await waitUntil(() => {
      expect(pendingOnlyDelays).toEqual([10])
      expect(pendingOnly.isRunning).toBe(false)
    })
  })

  it('stop() cancels the generation, drops the queue and ignores the in-flight result', async () => {
    const gate = deferred()
    const handled: string[] = []
    const queue = new SequentialQueue<string>({
      keyOf: (task) => task,
      execute: async (task, isCurrent) => {
        if (task === 'a') {
          await gate.promise
          return isCurrent() && (handled.push(task), true)
        }
        handled.push(task)
        return true
      }
    })

    queue.enqueue(['a', 'b'])
    queue.start()
    queue.stop()
    gate.resolve()
    await flushMicrotasks(8)

    expect(handled).toEqual([])
    expect(queue.pendingCount).toBe(0)
    expect(queue.isRunning).toBe(false)

    queue.enqueue(['c'])
    queue.start()
    await waitUntil(() => expect(handled).toEqual(['c']))
    expect(queue.isRunning).toBe(false)
  })

  it('caps the queue with maxQueue, dropping from the tail and freeing dropped keys', async () => {
    const executed: number[] = []
    const queue = new SequentialQueue<number>({
      keyOf: (task) => String(task),
      maxQueue: 2,
      execute: async (task) => {
        executed.push(task)
        return true
      }
    })

    queue.enqueue([1, 2, 3])
    expect(queue.pendingCount).toBe(2)
    queue.start()
    await waitUntil(() => expect(executed).toEqual([1, 2]))
    expect(queue.isRunning).toBe(false)

    expect(queue.enqueue([3])).toBe(1)
    queue.start()
    await waitUntil(() => expect(executed).toEqual([1, 2, 3]))
    expect(queue.isRunning).toBe(false)
  })

  it('sorts pending tasks without losing their keys', async () => {
    const order: number[] = []
    const queue = new SequentialQueue<number>({
      keyOf: (task) => String(task),
      execute: async (task) => {
        order.push(task)
        return true
      }
    })

    queue.enqueue([3, 1, 2])
    queue.sortPending((a, b) => a - b)
    queue.start()
    await waitUntil(() => expect(order).toEqual([1, 2, 3]))

    expect(queue.isRunning).toBe(false)
  })

  it('applies the enqueue-time filter after the duplicate-key check', async () => {
    const filteredKeys: string[] = []
    const executed: string[] = []
    const queue = new SequentialQueue<string>({
      keyOf: (task) => task,
      filter: (task) => {
        filteredKeys.push(task)
        return task !== 'skip'
      },
      execute: async (task) => {
        executed.push(task)
        return true
      }
    })

    expect(queue.enqueue(['skip', 'skip', 'run'])).toBe(1)
    queue.start()
    await waitUntil(() => expect(executed).toEqual(['run']))

    expect(filteredKeys).toEqual(['skip', 'skip', 'run'])
    expect(queue.isRunning).toBe(false)
  })
})
