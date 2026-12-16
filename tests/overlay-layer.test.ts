import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  OVERLAY_PRIORITY,
  getTopOverlayLayer,
  handleOverlayKeyDown,
  registerOverlayLayer,
  resetOverlayLayersForTests
} from '../src/hooks/useOverlayLayer'

function keyEvent(key: string, options: { shiftKey?: boolean } = {}) {
  return {
    key,
    shiftKey: options.shiftKey,
    preventDefault: vi.fn(),
    stopPropagation: vi.fn()
  }
}

describe('overlay layer stack (UI-26)', () => {
  beforeEach(() => {
    resetOverlayLayersForTests()
  })

  it('selects the highest priority layer regardless of registration order', () => {
    const pageEscape = vi.fn()
    const confirmEscape = vi.fn()
    const dropdownEscape = vi.fn()
    const page = registerOverlayLayer({
      priority: OVERLAY_PRIORITY.page,
      onEscape: pageEscape,
      trapFocus: false
    })
    const confirm = registerOverlayLayer({
      priority: OVERLAY_PRIORITY.confirm,
      onEscape: confirmEscape,
      trapFocus: true
    })
    const dropdown = registerOverlayLayer({
      priority: OVERLAY_PRIORITY.dropdown,
      onEscape: dropdownEscape,
      trapFocus: false
    })

    handleOverlayKeyDown(keyEvent('Escape'))
    expect(confirmEscape).toHaveBeenCalledTimes(1)
    expect(dropdownEscape).not.toHaveBeenCalled()
    expect(pageEscape).not.toHaveBeenCalled()

    confirm()
    handleOverlayKeyDown(keyEvent('Escape'))
    expect(dropdownEscape).toHaveBeenCalledTimes(1)

    dropdown()
    handleOverlayKeyDown(keyEvent('Escape'))
    expect(pageEscape).toHaveBeenCalledTimes(1)

    page()
    expect(getTopOverlayLayer()).toBeNull()
  })

  it('breaks ties by most recently registered layer', () => {
    const firstEscape = vi.fn()
    const secondEscape = vi.fn()
    registerOverlayLayer({ priority: 10, onEscape: firstEscape, trapFocus: false })
    registerOverlayLayer({ priority: 10, onEscape: secondEscape, trapFocus: false })
    handleOverlayKeyDown(keyEvent('Escape'))
    expect(secondEscape).toHaveBeenCalledTimes(1)
    expect(firstEscape).not.toHaveBeenCalled()
  })

  it('Escape closes only the topmost layer and stops propagation', () => {
    const pageEscape = vi.fn()
    const dropdownEscape = vi.fn()
    const confirmEscape = vi.fn()
    registerOverlayLayer({ priority: OVERLAY_PRIORITY.page, onEscape: pageEscape, trapFocus: false })
    registerOverlayLayer({ priority: OVERLAY_PRIORITY.dropdown, onEscape: dropdownEscape, trapFocus: false })
    registerOverlayLayer({ priority: OVERLAY_PRIORITY.confirm, onEscape: confirmEscape, trapFocus: true })

    const event = keyEvent('Escape')
    expect(handleOverlayKeyDown(event)).toBe(true)
    expect(confirmEscape).toHaveBeenCalledTimes(1)
    expect(dropdownEscape).not.toHaveBeenCalled()
    expect(pageEscape).not.toHaveBeenCalled()
    expect(event.preventDefault).toHaveBeenCalledTimes(1)
    expect(event.stopPropagation).toHaveBeenCalledTimes(1)
  })

  it('does not consume Escape when the top layer declines to handle it', () => {
    const pageEscape = vi.fn(() => false)
    registerOverlayLayer({ priority: OVERLAY_PRIORITY.page, onEscape: pageEscape, trapFocus: false })

    const event = keyEvent('Escape')
    expect(handleOverlayKeyDown(event)).toBe(false)
    expect(pageEscape).toHaveBeenCalledTimes(1)
    expect(event.preventDefault).not.toHaveBeenCalled()
    expect(event.stopPropagation).not.toHaveBeenCalled()
  })

  it('traps Tab focus inside the topmost modal container', () => {
    const first = {
      getAttribute: () => null,
      hasAttribute: () => false,
      getClientRects: () => [{}],
      focus: vi.fn()
    }
    const last = {
      getAttribute: () => null,
      hasAttribute: () => false,
      getClientRects: () => [{}],
      focus: vi.fn()
    }
    const container = {
      querySelectorAll: () => [first, last],
      contains: () => false,
      focus: vi.fn()
    }
    registerOverlayLayer({
      priority: OVERLAY_PRIORITY.confirm,
      trapFocus: true,
      getContainer: () => container as unknown as HTMLElement
    })

    const forward = keyEvent('Tab')
    expect(handleOverlayKeyDown(forward)).toBe(true)
    expect(forward.preventDefault).toHaveBeenCalledTimes(1)
    expect(first.focus).toHaveBeenCalledTimes(1)

    const backward = keyEvent('Tab', { shiftKey: true })
    expect(handleOverlayKeyDown(backward)).toBe(true)
    expect(backward.preventDefault).toHaveBeenCalledTimes(1)
    expect(last.focus).toHaveBeenCalledTimes(1)
  })
})
