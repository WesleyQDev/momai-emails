// Ambient declaration for the host realtime extension events hook.
// This file intentionally has no top-level imports/exports so the
// `declare module` is an ambient module (not a module augmentation).

declare module 'momai:events' {
  interface MomAIExtensionEventData {
    accountId?: string
    subject?: string
    from?: string | { name?: string; address?: string }
    messageId?: string
    uid?: number | string
    category?: string
    date?: string
    labels?: string[]
    email?: import('../services/types').EmailMessage
  }

  export interface ExtensionEvent {
    eventType?: string
    data?: MomAIExtensionEventData
  }

  export function useExtensionEvents(options: {
    eventType?: string
    onEvent?: (event: ExtensionEvent) => void
  }): {
    events: ExtensionEvent[]
    latestEvent: ExtensionEvent | null
    clearEvents: () => void
  }
}
