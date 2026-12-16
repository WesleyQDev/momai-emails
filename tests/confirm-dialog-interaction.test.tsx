// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { overlayRoot } = vi.hoisted(() => ({ overlayRoot: vi.fn() }))

vi.mock('momai:sdk', () => ({
  default: {
    ui: { overlayRoot: () => overlayRoot() }
  }
}))

import { ConfirmDialog } from '../src/components/ConfirmDialog'
import { resetOverlayLayersForTests } from '../src/hooks/useOverlayLayer'

describe('ConfirmDialog interactions', () => {
  const originalGetClientRects = HTMLElement.prototype.getClientRects

  beforeEach(() => {
    resetOverlayLayersForTests()
    overlayRoot.mockReset()
    // jsdom has no layout; give focusable filtering a non-empty rect list.
    HTMLElement.prototype.getClientRects = () =>
      [{ width: 10, height: 10 }] as unknown as DOMRectList
  })

  afterEach(() => {
    cleanup()
    resetOverlayLayersForTests()
    HTMLElement.prototype.getClientRects = originalGetClientRects
    document.body.innerHTML = ''
  })

  function renderDialog(overrides: Partial<Parameters<typeof ConfirmDialog>[0]> = {}) {
    const onConfirm = vi.fn()
    const onCancel = vi.fn()
    const result = render(
      <ConfirmDialog
        message="Delete this email?"
        confirmLabel="Delete"
        cancelLabel="Cancel"
        onConfirm={onConfirm}
        onCancel={onCancel}
        {...overrides}
      />
    )
    return { ...result, onConfirm, onCancel }
  }

  it('portals into the host overlay root and initially focuses Cancel', () => {
    const hostRoot = document.createElement('div')
    hostRoot.id = 'host-overlay-root'
    document.body.appendChild(hostRoot)
    overlayRoot.mockReturnValue(hostRoot)

    renderDialog()

    const dialog = screen.getByRole('dialog')
    expect(hostRoot.contains(dialog)).toBe(true)
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Cancel' }))
  })

  it('falls back to document.body with absolute positioning when the host has no overlay root', () => {
    overlayRoot.mockReturnValue(null)
    renderDialog()

    const dialog = screen.getByRole('dialog')
    expect(document.body.contains(dialog)).toBe(true)
    const backdrop = dialog.parentElement
    expect(backdrop?.className).toContain('absolute inset-0')
    expect(backdrop?.className).not.toContain('fixed')
  })

  it('cancels on Escape and on backdrop click, but not on clicks inside the dialog', () => {
    overlayRoot.mockReturnValue(null)
    const { onCancel, onConfirm } = renderDialog()

    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onCancel).toHaveBeenCalledTimes(1)

    const dialog = screen.getByRole('dialog')
    fireEvent.mouseDown(dialog)
    expect(onCancel).toHaveBeenCalledTimes(1)

    fireEvent.mouseDown(dialog.parentElement as HTMLElement)
    expect(onCancel).toHaveBeenCalledTimes(2)
    expect(onConfirm).not.toHaveBeenCalled()
  })

  it('confirms with the primary action and traps Tab focus inside the dialog', () => {
    overlayRoot.mockReturnValue(null)
    const { onConfirm, onCancel } = renderDialog()
    const cancelButton = screen.getByRole('button', { name: 'Cancel' })
    const confirmButton = screen.getByRole('button', { name: 'Delete' })

    confirmButton.focus()
    const forward = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
    document.dispatchEvent(forward)
    expect(forward.defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(cancelButton)

    const backward = new KeyboardEvent('keydown', {
      key: 'Tab',
      shiftKey: true,
      bubbles: true,
      cancelable: true
    })
    document.dispatchEvent(backward)
    expect(backward.defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(confirmButton)

    fireEvent.click(confirmButton)
    expect(onConfirm).toHaveBeenCalledTimes(1)
    expect(onCancel).not.toHaveBeenCalled()
  })

  it('restores focus to the previous element when the dialog closes', () => {
    overlayRoot.mockReturnValue(null)
    const trigger = document.createElement('button')
    trigger.textContent = 'Open'
    document.body.appendChild(trigger)
    trigger.focus()

    const { unmount } = renderDialog()
    expect(document.activeElement).not.toBe(trigger)

    unmount()
    expect(document.activeElement).toBe(trigger)
  })
})
