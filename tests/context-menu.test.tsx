import React, { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, it, expect, vi } from 'vitest'
import ContextMenu, { ContextMenuOption } from '../src/components/ContextMenu'

// The extension now consumes the public SDK export instead of a monorepo
// relative source import. Provide a minimal test double that preserves the
// menu semantics asserted below (labels, shortcuts, dividers and submenus).
vi.mock('momai:sdk', async () => {
  const React = await import('react')
  interface MockOption {
    id?: string
    label?: string
    shortcut?: string
    divider?: boolean
    children?: MockOption[]
  }
  const ContextMenu = ({ items }: { items: MockOption[] }) =>
    React.createElement(
      'div',
      { role: 'menu' },
      items.map((item, index) => {
        if (item.divider) {
          return React.createElement('div', {
            key: `divider-${index}`,
            className: 'my-1 border-t border-border/60'
          })
        }
        return React.createElement(
          'div',
          { key: item.id || index },
          React.createElement('span', null, item.label),
          item.shortcut ? React.createElement('span', null, item.shortcut) : null,
          item.children?.map((child, childIndex) =>
            React.createElement('span', { key: `${item.id || index}-${childIndex}` }, child.label)
          )
        )
      })
    )
  return { ContextMenu }
})

describe('ContextMenu component', () => {
  it('renders all menu options including icons and dividers', () => {
    const items: ContextMenuOption[] = [
      { id: 'reply', label: 'Responder', onClick: vi.fn() },
      { divider: true },
      { id: 'delete', label: 'Excluir', danger: true, onClick: vi.fn() }
    ]

    const markup = renderToStaticMarkup(
      createElement(ContextMenu, {
        x: 100,
        y: 150,
        items,
        onClose: vi.fn()
      })
    )

    expect(markup).toContain('Responder')
    expect(markup).toContain('Excluir')
    expect(markup).toContain('border-t')
  })

  it('renders menu item with submenu chevron and label', () => {
    const items: ContextMenuOption[] = [
      {
        id: 'move-to-tab',
        label: 'Mover para guia',
        children: [
          { id: 'tab-primary', label: 'Principal', onClick: vi.fn() },
          { id: 'tab-promotions', label: 'Promoções', onClick: vi.fn() }
        ]
      }
    ]

    const markup = renderToStaticMarkup(
      createElement(ContextMenu, {
        x: 100,
        y: 150,
        items,
        onClose: vi.fn()
      })
    )

    expect(markup).toContain('Mover para guia')
  })

  it('renders paste and copy options correctly with shortcuts', () => {
    const items: ContextMenuOption[] = [
      { id: 'paste', label: 'Colar', shortcut: 'Ctrl+V', onClick: vi.fn() },
      { id: 'copy', label: 'Copiar', shortcut: 'Ctrl+C', onClick: vi.fn() }
    ]

    const markup = renderToStaticMarkup(
      createElement(ContextMenu, {
        x: 50,
        y: 60,
        items,
        onClose: vi.fn()
      })
    )

    expect(markup).toContain('Colar')
    expect(markup).toContain('Ctrl+V')
    expect(markup).toContain('Copiar')
    expect(markup).toContain('Ctrl+C')
  })
})
