import { describe, expect, it, vi } from 'vitest'

vi.mock('momai:sdk', () => ({ default: {} }))

import {
  clampMenuPosition,
  getHostOverlayRoot,
  CONTEXT_MENU_HEIGHT_PX,
  CONTEXT_MENU_WIDTH_PX
} from '../src/components/overlay-root'

describe('getHostOverlayRoot (UI-16)', () => {
  it('returns null when the host provides no overlay root', () => {
    expect(getHostOverlayRoot()).toBeNull()
  })
})

describe('clampMenuPosition (UI-16)', () => {
  it('keeps an interior click position unchanged', () => {
    expect(clampMenuPosition(100, 80, { width: 1024, height: 768 })).toEqual({ x: 100, y: 80 })
  })

  it('clamps a menu opened at the bottom-right corner into the viewport', () => {
    const viewport = { width: 1024, height: 768 }
    const position = clampMenuPosition(1024, 768, viewport)

    expect(position.x).toBe(viewport.width - CONTEXT_MENU_WIDTH_PX - 8)
    expect(position.y).toBe(viewport.height - CONTEXT_MENU_HEIGHT_PX - 8)
  })

  it('never places the menu above/left of the viewport margin', () => {
    expect(clampMenuPosition(-50, -10, { width: 1024, height: 768 })).toEqual({ x: 8, y: 8 })
    expect(clampMenuPosition(0, 0, { width: 1024, height: 768 })).toEqual({ x: 8, y: 8 })
  })

  it('respects explicit menu sizes', () => {
    expect(clampMenuPosition(500, 500, { width: 520, height: 540 }, 200, 100)).toEqual({
      x: 520 - 200 - 8,
      y: 540 - 100 - 8
    })
  })

  it('collapses to the margin when the menu is wider than the viewport', () => {
    // Viewport narrower than the menu: x collapses to the margin (never
    // negative); y still clamps so the menu fits vertically (24 + 48 <= 80 - 8).
    expect(clampMenuPosition(300, 300, { width: 100, height: 80 })).toEqual({ x: 8, y: 24 })
  })
})
