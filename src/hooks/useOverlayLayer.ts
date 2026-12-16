// src/hooks/useOverlayLayer.ts
// Shared overlay/focus stack. Every dialog, popover, menu and full-area layer
// registers here so Escape is handled only by the topmost layer and modal
// dialogs keep keyboard focus inside their container.

import { useEffect, useRef } from 'react'

/** Priorities keep the navigation base below popovers and modal dialogs. */
export const OVERLAY_PRIORITY = {
  page: 0,
  settings: 10,
  dropdown: 20,
  composer: 30,
  confirm: 100,
  lightbox: 110
} as const

export interface OverlayLayerEntry {
  id: number
  priority: number
  onEscape?: () => boolean | void
  trapFocus: boolean
  getContainer?: () => HTMLElement | null
}

type ElementRefLike = { readonly current: HTMLElement | null }

const layers = new Map<number, OverlayLayerEntry>()
let nextLayerId = 0
let listenerAttached = false

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'area[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  'iframe',
  'object',
  'embed',
  '[contenteditable="true"]',
  '[tabindex]:not([tabindex="-1"])'
].join(',')

/** Highest priority layer; ties are resolved by most recent registration. */
export function getTopOverlayLayer(): OverlayLayerEntry | null {
  let top: OverlayLayerEntry | null = null
  for (const layer of layers.values()) {
    if (
      !top ||
      layer.priority > top.priority ||
      (layer.priority === top.priority && layer.id > top.id)
    ) {
      top = layer
    }
  }
  return top
}

export function registerOverlayLayer(entry: Omit<OverlayLayerEntry, 'id'>): () => void {
  const id = ++nextLayerId
  layers.set(id, { ...entry, id })
  attachListener()
  return () => {
    layers.delete(id)
    if (layers.size === 0) detachListener()
  }
}

/** Runs the Escape handler of the top layer only. */
export function dispatchOverlayEscape(): boolean {
  const top = getTopOverlayLayer()
  if (!top?.onEscape) return false
  return top.onEscape() !== false
}

export interface OverlayKeyEvent {
  key: string
  shiftKey?: boolean
  preventDefault: () => void
  stopPropagation: () => void
}

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  const nodes = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR))
  return nodes.filter((el) => {
    if (el.getAttribute('aria-hidden') === 'true') return false
    if (el.hasAttribute('hidden')) return false
    try {
      const style = typeof window !== 'undefined' ? window.getComputedStyle(el) : null
      if (style && (style.display === 'none' || style.visibility === 'hidden')) return false
      return el.getClientRects().length > 0 || el === document.activeElement
    } catch {
      return true
    }
  })
}

function trapTabKey(event: OverlayKeyEvent, container: HTMLElement): void {
  const focusables = getFocusableElements(container)
  if (focusables.length === 0) {
    event.preventDefault()
    container.focus()
    return
  }
  const first = focusables[0]
  const last = focusables[focusables.length - 1]
  const active = typeof document !== 'undefined' ? document.activeElement : null
  const inside = Boolean(active && container.contains(active))

  if (event.shiftKey) {
    if (!inside || active === first) {
      event.preventDefault()
      last.focus()
    }
  } else if (!inside || active === last) {
    event.preventDefault()
    first.focus()
  }
}

/** Central keydown handler: Escape for the top layer, Tab trap for modals. */
export function handleOverlayKeyDown(event: OverlayKeyEvent): boolean {
  const top = getTopOverlayLayer()
  if (!top) return false

  if (event.key === 'Escape') {
    if (!top.onEscape) return false
    if (top.onEscape() === false) return false
    event.preventDefault()
    event.stopPropagation()
    return true
  }

  if (event.key === 'Tab' && top.trapFocus) {
    const container = top.getContainer?.() ?? null
    if (!container) return false
    trapTabKey(event, container)
    return true
  }

  return false
}

function attachListener(): void {
  if (listenerAttached || typeof document === 'undefined' || !document.addEventListener) return
  document.addEventListener('keydown', handleOverlayKeyDown as unknown as EventListener, true)
  listenerAttached = true
}

function detachListener(): void {
  if (!listenerAttached || typeof document === 'undefined' || !document.removeEventListener) return
  document.removeEventListener('keydown', handleOverlayKeyDown as unknown as EventListener, true)
  listenerAttached = false
}

/** Test-only reset of the module-level stack. */
export function resetOverlayLayersForTests(): void {
  layers.clear()
  detachListener()
  nextLayerId = 0
}

export interface UseOverlayLayerOptions {
  active?: boolean
  priority?: number
  onEscape?: () => boolean | void
  trapFocus?: boolean
  containerRef?: ElementRefLike
  initialFocusRef?: ElementRefLike
  restoreFocus?: boolean
  restoreFocusRef?: ElementRefLike
}

export function useOverlayLayer(options: UseOverlayLayerOptions): void {
  const {
    active = true,
    priority = 0,
    trapFocus = false,
    restoreFocus = false
  } = options
  const optionsRef = useRef(options)
  optionsRef.current = options

  useEffect(() => {
    if (!active) return
    const previous =
      typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null

    const unregister = registerOverlayLayer({
      priority,
      trapFocus,
      onEscape: () => optionsRef.current.onEscape?.(),
      getContainer: () => optionsRef.current.containerRef?.current ?? null
    })

    const initial =
      optionsRef.current.initialFocusRef?.current ??
      optionsRef.current.containerRef?.current ??
      null
    if (initial) {
      try {
        initial.focus()
      } catch {
        // Focus is best effort (detached/SSR hosts).
      }
    }

    return () => {
      unregister()
      if (!restoreFocus) return
      const target = optionsRef.current.restoreFocusRef?.current ?? previous
      if (!target) return
      try {
        if (!('isConnected' in target) || target.isConnected !== false) target.focus()
      } catch {
        // Restoring focus is best effort.
      }
    }
  }, [active, priority, trapFocus, restoreFocus])
}
