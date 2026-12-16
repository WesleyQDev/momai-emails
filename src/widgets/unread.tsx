import type { JSX } from 'react'
import { getExtensionLocale, translate, useExtensionLocale } from '../services/i18n'
import type { WidgetAppearance, WidgetProps, WidgetSize } from './types'
import { useUnreadEmailsWidget, type UnreadConfig } from './hooks/useUnreadEmailsWidget'
import {
  isUnreadConfigCustomized,
  UNREAD_LIMIT_CHOICES
} from './unreadCustomization'
import { WidgetLoading, WidgetState } from './components/WidgetState'

export function resolveUnreadAppearanceRowClass(appearance?: WidgetAppearance): string {
  switch (appearance) {
    case 'transparent':
      return 'bg-transparent border-border/20'
    case 'accent':
      return 'bg-accent/10 border-accent/30'
    default:
      return 'bg-bg/50 border-border/20'
  }
}

export function resolveUnreadSizeLayout(size?: WidgetSize): {
  root: string
  row: string
  title: string
  showSnippet: boolean
} {
  switch (size) {
    case 'compact_1x1':
      return { root: 'p-1.5 gap-1', row: 'px-1.5 py-1', title: 'text-[10px]', showSnippet: false }
    case 'expanded':
      return { root: 'p-3.5 gap-2.5', row: 'px-3 py-2.5', title: 'text-xs', showSnippet: true }
    case 'compact_2x2':
    case 'compact_2x1':
    default:
      return { root: 'p-3 gap-2', row: 'px-2.5 py-2', title: 'text-xs', showSnippet: true }
  }
}

export default function EmailsUnreadWidget({
  config,
  isEditing = false,
  size,
  appearance
}: WidgetProps<UnreadConfig>): JSX.Element {
  const { t } = useExtensionLocale()
  const safeConfig: UnreadConfig = config ?? {}
  const { loading, error, rows, total } = useUnreadEmailsWidget(isEditing, safeConfig)
  const safeSize: WidgetSize = size ?? 'compact_2x1'
  const safeAppearance: WidgetAppearance = appearance ?? 'default'
  const layout = resolveUnreadSizeLayout(safeSize)
  const rowAppearanceClass = resolveUnreadAppearanceRowClass(safeAppearance)

  if (!safeConfig.accountId) {
    return <WidgetState title={t('widget.unread.title')} message={t('widget.unread.needsSetup')} />
  }

  if (loading) return <WidgetLoading message={t('widget.unread.loading')} />
  if (error) return <WidgetState title={t('widget.unread.title')} message={error} />
  if (rows.length === 0) return <WidgetState title={t('widget.unread.title')} message={t('widget.unread.empty')} />

  return (
    <div
      data-size={safeSize}
      data-appearance={safeAppearance}
      className={`w-full h-full flex flex-col min-h-0 overflow-hidden ${layout.root} unread-widget-container`}
    >
      <div className={`flex items-center justify-between shrink-0 widget-header-row ${isEditing ? 'pr-14' : ''}`}>
        <span className={`${layout.title} font-bold text-text truncate`}>{t('widget.unread.title')}</span>
        <span className="text-[11px] font-semibold px-2 py-0.5 rounded-full bg-error/15 text-error border border-error/20 shrink-0">
          {total}
        </span>
      </div>
      <div className="flex flex-col gap-1.5 min-h-0 overflow-hidden">
        {rows.map((row) => (
          <div
            key={row.id}
            className={`${layout.row} rounded-xl border min-w-0 unread-widget-row ${rowAppearanceClass}`}
          >
            <div className="text-[11px] font-semibold text-text truncate">{row.from}</div>
            <div className={`${layout.title === 'text-[10px]' ? 'text-[11px]' : 'text-xs'} text-text truncate`}>{row.subject}</div>
            {layout.showSnippet && (
              <div className="text-[11px] text-text-muted truncate unread-widget-snippet">{row.snippet}</div>
            )}
          </div>
        ))}
      </div>
    </div>
  )
}

EmailsUnreadWidget.customization = {
  isCustomized: (config?: Record<string, unknown>) => isUnreadConfigCustomized(config),
  title: () => translate(getExtensionLocale(), 'widget.unread.customizeTitle'),
  defaults: {},
  options: () => [
    {
      key: 'limit',
      kind: 'select',
      label: translate(getExtensionLocale(), 'widget.unread.limit'),
      options: UNREAD_LIMIT_CHOICES.map((value) => ({ value, label: value }))
    }
  ]
}
