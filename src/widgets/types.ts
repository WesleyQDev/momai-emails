export type WidgetSize = 'compact_1x1' | 'compact_2x1' | 'compact_2x2' | 'expanded'
export type WidgetAppearance = 'default' | 'transparent' | 'accent' | 'custom'

/**
 * Props passed by the host widget renderer that this display-only widget
 * consumes. The host also passes `onUpdateConfig` for widgets that author
 * their own config; configuration here is owned by the host customizer, so
 * that prop is intentionally not part of this widget's contract.
 */
export interface WidgetProps<TConfig = Record<string, unknown>> {
  size?: WidgetSize
  appearance?: WidgetAppearance
  isEditing?: boolean
  config?: TConfig
}
