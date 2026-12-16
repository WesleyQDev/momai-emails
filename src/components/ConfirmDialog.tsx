// src/components/ConfirmDialog.tsx
// In-app confirmation dialog. Native window.confirm() breaks the window focus
// on Windows/Electron: after the native dialog closes, inputs and clicks stop
// responding until the window is focused again. Destructive actions use this
// themed dialog instead of the native browser dialog.

import React, { useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { getHostOverlayRoot } from './overlay-root'
import { OVERLAY_PRIORITY, useOverlayLayer } from '../hooks/useOverlayLayer'

export interface ConfirmDialogProps {
  message: string
  confirmLabel: string
  cancelLabel: string
  onConfirm: () => void
  onCancel: () => void
}

export const ConfirmDialog: React.FC<ConfirmDialogProps> = ({
  message,
  confirmLabel,
  cancelLabel,
  onConfirm,
  onCancel
}) => {
  // The host overlay root keeps full-area dialogs inside the content area so
  // they never cover the sidebar/title bar. It is mounted before any extension
  // page, so reading it during the first render avoids a fallback flash.
  const [root] = useState<HTMLElement | null>(() => getHostOverlayRoot())
  const cancelButtonRef = useRef<HTMLButtonElement>(null)
  const dialogRef = useRef<HTMLDivElement>(null)
  const titleId = useId()

  // Register as a modal layer: focus starts on Cancel, stays inside the dialog
  // on Tab and returns to the previous element when the dialog closes.
  useOverlayLayer({
    priority: OVERLAY_PRIORITY.confirm,
    onEscape: () => {
      onCancel()
      return true
    },
    trapFocus: true,
    containerRef: dialogRef,
    initialFocusRef: cancelButtonRef,
    restoreFocus: true
  })

  const dialog = (
    <div
      className="absolute inset-0 z-[80] flex items-center justify-center p-4 pointer-events-auto"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onCancel()
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className="w-full max-w-sm rounded-2xl border border-border bg-card p-5 shadow-2xl animate-fade-in outline-none"
      >
        <p id={titleId} className="text-sm font-semibold text-text">
          {message}
        </p>
        <div className="mt-5 flex items-center justify-end gap-2">
          <button
            ref={cancelButtonRef}
            type="button"
            onClick={onCancel}
            className="px-3.5 py-2 rounded-xl border border-border bg-input/40 text-xs font-medium text-text-muted hover:bg-input hover:text-text transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-info"
          >
            {cancelLabel}
          </button>
          <button
            type="button"
            onClick={onConfirm}
            className="px-3.5 py-2 rounded-xl bg-error text-white text-xs font-semibold hover:opacity-90 active:scale-[0.99] transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-info"
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  )

  if (!root) {
    // Fallback: portal the `absolute inset-0` dialog straight into body. A
    // `fixed inset-0` wrapper here would cover host chrome (sidebar/title
    // bar), which full-area extension overlays must never do.
    return createPortal(dialog, document.body)
  }

  return createPortal(dialog, root)
}

export default ConfirmDialog
