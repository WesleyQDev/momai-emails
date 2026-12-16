import React from 'react'
import { ContextMenu as SdkContextMenu } from 'momai:sdk'
import type { ContextMenuOption, ContextMenuProps } from 'momai:sdk'

export type { ContextMenuOption, ContextMenuProps } from 'momai:sdk'

export default function ContextMenu(props: ContextMenuProps): React.ReactElement | null {
  if (typeof SdkContextMenu !== 'function') return null
  return React.createElement(SdkContextMenu, props)
}
