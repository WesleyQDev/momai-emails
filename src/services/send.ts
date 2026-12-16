// src/services/send.ts
// Background send helper: closes the composer synchronously and sends in the background.

import { closeAndRunInBackground } from './background'

/**
 * Closes the composer immediately and runs the send in the background.
 * Failures never reopen the composer; they are reported through onError.
 */
export function closeAndSendInBackground(
  onClose: () => void,
  send: () => Promise<unknown>,
  onError?: (err: unknown) => void,
  onSuccess?: (value: unknown) => void
): boolean {
  closeAndRunInBackground(onClose, send, { onSuccess, onError })
  return true
}
