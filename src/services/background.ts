// src/services/background.ts
// Shared "close the composer and run the work in the background" helper.

export interface BackgroundTaskHandlers {
  onSuccess?: (value: unknown) => void
  onError?: (err: unknown) => void
}

function reportSafely(callback: ((value: unknown) => void) | undefined, value: unknown): void {
  try {
    callback?.(value)
  } catch {
    // Reporting must never throw back into the background task.
  }
}

/**
 * Closes the UI synchronously and runs `work` in the background.
 * Returns whether work started before an error (callers own the return value).
 * Failures never reopen the composer; they are reported through onError.
 */
export function closeAndRunInBackground(
  onClose: () => void,
  work: () => unknown,
  handlers: BackgroundTaskHandlers = {}
): void {
  onClose()
  try {
    const pending = work()
    if (pending && typeof (pending as PromiseLike<unknown>).then === 'function') {
      ;(pending as PromiseLike<unknown>).then(
        (value: unknown) => reportSafely(handlers.onSuccess, value),
        (err: unknown) => reportSafely(handlers.onError, err)
      )
    } else if (pending && typeof (pending as { catch?: (fn: (err: unknown) => void) => unknown }).catch === 'function') {
      ;(pending as { catch: (fn: (err: unknown) => void) => unknown }).catch((err: unknown) =>
        reportSafely(handlers.onError, err)
      )
    }
  } catch (err: unknown) {
    reportSafely(handlers.onError, err)
  }
}
