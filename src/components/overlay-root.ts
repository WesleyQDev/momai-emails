// src/components/overlay-root.ts
// Shared helpers for full-area overlays and viewport-clamped menus.
//
// Full-area overlays (confirm dialogs, lightboxes) must portal into the host
// overlay root so they stay inside the content area and never cover the host
// sidebar/title bar. When the host provides no overlay root, callers portal
// straight into document.body with `absolute inset-0` (never `fixed`, which
// would escape the extension pane and cover host chrome).

import sdk from 'momai:sdk'

/**
 * Returns the host overlay root element, or null when the host does not
 * provide one (older hosts, server render, tests). Never throws.
 */
export function getHostOverlayRoot(): HTMLElement | null {
  try {
    return sdk.ui?.overlayRoot?.() ?? null
  } catch {
    return null
  }
}

export interface ViewportSize {
  width: number
  height: number
}

export interface MenuPosition {
  x: number
  y: number
}

/** Default outer size assumed for the small single-action context menus. */
export const CONTEXT_MENU_WIDTH_PX = 192
export const CONTEXT_MENU_HEIGHT_PX = 48
export const CONTEXT_MENU_VIEWPORT_MARGIN_PX = 8

/**
 * Clamps a viewport-anchored menu position (clientX/clientY) so the menu of
 * the given size stays fully inside the viewport with a small margin. Pure
 * and defensive: degenerate viewports/sizes collapse to the margin instead
 * of producing negative or NaN coordinates.
 */
export function clampMenuPosition(
  x: number,
  y: number,
  viewport: ViewportSize,
  menuWidth: number = CONTEXT_MENU_WIDTH_PX,
  menuHeight: number = CONTEXT_MENU_HEIGHT_PX,
  margin: number = CONTEXT_MENU_VIEWPORT_MARGIN_PX
): MenuPosition {
  const finite = (value: number, fallback: number) =>
    typeof value === 'number' && Number.isFinite(value) ? value : fallback
  const safeMargin = Math.max(0, finite(margin, CONTEXT_MENU_VIEWPORT_MARGIN_PX))
  const maxX = Math.max(safeMargin, finite(viewport?.width, 0) - finite(menuWidth, 0) - safeMargin)
  const maxY = Math.max(safeMargin, finite(viewport?.height, 0) - finite(menuHeight, 0) - safeMargin)
  return {
    x: Math.min(Math.max(safeMargin, finite(x, safeMargin)), maxX),
    y: Math.min(Math.max(safeMargin, finite(y, safeMargin)), maxY)
  }
}
