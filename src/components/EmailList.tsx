import React, { useState, useRef, useEffect, useCallback, useMemo } from 'react'
import sdk from 'momai:sdk'
import {
  StarIcon as StarSolid,
  ArrowPathIcon,
  TrashIcon,
  EnvelopeOpenIcon,
  EnvelopeIcon,
  InboxIcon,
  TagIcon,
  UserGroupIcon,
  InformationCircleIcon,
  CheckCircleIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  PaperClipIcon,
  ArrowUturnLeftIcon,
  ArrowUturnRightIcon,
  ArchiveBoxIcon,
  FolderIcon
} from '@heroicons/react/24/outline'
import { StarIcon as StarOutline } from '@heroicons/react/24/outline'
import type { EmailMessage, EmailAttachment, EmailFolder } from '../services/types'
import { EmailAvatar } from './EmailAvatar'
import { AttachmentBadge } from './AttachmentBadge'
import ContextMenu from './ContextMenu'
import { useExtensionLocale, getCategoryInfo, formatListDate, formatFolderName, type ExtensionLocale } from '../services/i18n'
import { isWithinUnreadWindow, UNREAD_WINDOW_MS } from '../services/unread-today'
import { classifyEmailCategory, countByCategory, type EmailCategory } from '../services/email-categories'
import { EMAIL_PAGE_SIZE, getPageWindow } from '../services/paging'
import {
  isArchiveFolder,
  isDraftMessage,
  isDraftsFolder,
  isSentFolder,
  isSpamFolder,
  isStarredFolder,
  getMoveTargets
} from '../services/folders'
import { formatSentRecipients, shouldShowRecipients } from '../services/recipients'
import { isKnownDraftMessage } from '../services/draft'
import { starredToneClass } from '../services/starred-tone'
import { groupEmailsIntoThreads } from '../services/threads'

const MoveToTabIcon: React.FC<{ className?: string }> = ({ className = 'w-4 h-4' }) => (
  <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
    <path d="M3.75 6.75A2.25 2.25 0 016 4.5h3.879a2.25 2.25 0 011.59.659l1.622 1.622c.422.422.995.659 1.59.659H18A2.25 2.25 0 0120.25 9.75v8.5A2.25 2.25 0 0118 20.5H6A2.25 2.25 0 013.75 18.25V6.75z" />
    <path d="M10 13.5h5m0 0l-2-2m2 2l-2 2" />
  </svg>
)

const ReplyAllIcon: React.FC<{ className?: string }> = ({ className = 'w-4 h-4' }) => (
  <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
    <path d="M9 15L3 9m0 0l6-6M3 9h12a6 6 0 010 12h-3" />
    <path d="M13.5 15l-6-6 6-6" />
  </svg>
)

const ALL_CATEGORY_IDS = ['primary', 'promotions', 'social', 'updates'] as const

const CATEGORY_BADGE_STYLE: Record<
  EmailCategory,
  { badgeBg: string; badgeText: string }
> = {
  primary: { badgeBg: 'bg-info', badgeText: 'text-white' },
  promotions: { badgeBg: 'bg-success', badgeText: 'text-white' },
  social: { badgeBg: 'bg-info', badgeText: 'text-white' },
  updates: { badgeBg: 'bg-warning', badgeText: 'text-white' }
}

/** Keeps only the selected ids still present in the current message set. */
export function pruneSelectedIds(
  selectedIds: ReadonlySet<string>,
  messages: Pick<EmailMessage, 'id'>[]
): Set<string> {
  if (selectedIds.size === 0) return new Set(selectedIds)
  const presentIds = new Set(messages.map((m) => m.id))
  return new Set([...selectedIds].filter((id) => presentIds.has(id)))
}

interface EmailListRowActions {
  prefetch: (msg: EmailMessage) => void
  select: (msg: EmailMessage) => void
  toggleStarred: (id: string, currentStarred: boolean) => void
  markRead: (id: string) => void
  markUnread: (id: string) => void
  delete: (id: string) => void
  openAttachment: (
    msg: EmailMessage,
    attachment: EmailAttachment
  ) => Promise<{ ok: boolean; error?: string; cancelled?: boolean } | void> | void
  reply: (msg: EmailMessage) => void
  notSpam: (id: string) => void
}

interface EmailListRowProps {
  msg: EmailMessage
  threadCount: number
  isSelected: boolean
  isChecked: boolean
  showRecipients: boolean
  isDraft: boolean
  showingSpam: boolean
  canMove: boolean
  canReply: boolean
  canOpenAttachment: boolean
  canNotSpam: boolean
  locale: ExtensionLocale
  t: (key: string, vars?: Record<string, string | number>) => string
  actions: EmailListRowActions
  onSelectOne: (id: string, checked: boolean) => void
  onContextMenu: (data: { x: number; y: number; msg: EmailMessage }) => void
  onOpenMoveMenu: (data: { x: number; y: number; msg: EmailMessage }) => void
}

/**
 * One message row. Memoized so search typing, selection changes and list
 * refreshes only re-render the affected rows instead of the whole page.
 * All event callbacks use the stable actions object/state setters.
 */
const EmailListRow = React.memo(function EmailListRow({
  msg,
  threadCount,
  isSelected,
  isChecked,
  showRecipients,
  isDraft,
  showingSpam,
  canMove,
  canReply,
  canOpenAttachment,
  canNotSpam,
  locale,
  t,
  actions,
  onSelectOne,
  onContextMenu,
  onOpenMoveMenu
}: EmailListRowProps) {
  const handleOpenAttachment = React.useCallback(
    (attachment: EmailAttachment) => actions.openAttachment(msg, attachment),
    [actions, msg]
  )

  return (
    <div
      onMouseEnter={() => actions.prefetch(msg)}
      onContextMenu={(e) => {
        e.preventDefault()
        e.stopPropagation()
        onContextMenu({ x: e.clientX, y: e.clientY, msg })
      }}
      className={`group flex items-start gap-2 sm:gap-3 px-3 sm:px-4 py-2 text-xs transition-colors relative flex-nowrap min-w-0 overflow-hidden ${
        isSelected
          ? 'bg-info/10 border-l-2 border-l-info'
          : isChecked
            ? 'bg-input/60'
            : msg.read
              ? 'bg-card hover:bg-input/30 text-text-muted'
              : 'bg-input/20 hover:bg-input/40 text-text font-semibold'
      }`}
    >
      {/* Full-row keyboard activation as a stretched real button
          below the row content; interactive controls sit above it. */}
      <button
        type="button"
        onClick={() => actions.select(msg)}
        aria-label={t('list.openEmail', { subject: msg.subject || t('list.noSubject') })}
        className="absolute inset-0 z-0 w-full h-full cursor-pointer rounded-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-info"
      />
      {/* Left check & star */}
      <div className="relative z-10 flex items-center gap-1.5 sm:gap-2 shrink-0 pointer-events-none">
        <input
          type="checkbox"
          checked={isChecked}
          onChange={(e) => onSelectOne(msg.id, e.target.checked)}
          aria-label={t('list.selectEmail', { subject: msg.subject || t('list.noSubject') })}
          className="pointer-events-auto rounded border-border cursor-pointer accent-info focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-info"
        />
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation()
            actions.toggleStarred(msg.id, msg.starred)
          }}
          className="pointer-events-auto p-0.5 rounded hover:bg-input text-text-muted hover:text-highlight transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-info"
          title={msg.starred ? t('list.unfavorite') : t('list.favorite')}
          aria-label={msg.starred ? t('list.unfavorite') : t('list.favorite')}
        >
          {msg.starred ? (
            <StarSolid className={`w-4 h-4 ${starredToneClass(msg.starred)}`} />
          ) : (
            <StarOutline className="w-4 h-4 opacity-40 hover:opacity-100" />
          )}
        </button>
      </div>

      {/* Sender or recipients */}
      {showRecipients ? (
        <div
          className="relative z-10 w-28 sm:w-40 md:w-48 shrink-0 truncate pointer-events-none"
          title={(msg.to || []).map((r) => (r.name ? `${r.name} <${r.address}>` : r.address)).join(', ')}
        >
          <span className="truncate text-text-muted font-normal">
            {t('list.sentTo')} {formatSentRecipients(msg.to) || msg.from.name || msg.from.address}
          </span>
        </div>
      ) : (
      <div className="relative z-10 w-28 sm:w-40 md:w-48 shrink-0 flex items-center gap-2 truncate pointer-events-none">
        <EmailAvatar name={msg.from.name} address={msg.from.address} size="sm" />
        {isDraft && (
          <span className="shrink-0 text-[10px] font-bold uppercase tracking-wider text-error">
            {t('list.draftBadge')}
          </span>
        )}
        <span className={`truncate ${msg.read ? 'text-text-muted font-normal' : 'text-text font-bold'}`}>
          {msg.from.name || msg.from.address}
        </span>
        {threadCount > 1 && (
          <span className="shrink-0 text-[11px] font-medium text-text-muted">
            ({threadCount})
          </span>
        )}
      </div>
      )}

      {/* Subject, snippet and attachment chips */}
      <div className="relative z-10 flex-1 min-w-0 flex flex-col gap-0.5 pointer-events-none">
        <div className="flex items-center gap-2 min-w-0 overflow-hidden whitespace-nowrap">
          <span className={`truncate shrink-0 max-w-[50%] sm:max-w-[60%] md:max-w-none ${msg.read ? 'text-text/80 font-normal' : 'text-text font-bold'}`}>
            {msg.subject || t('list.noSubject')}
          </span>
          {msg.snippet && (
            <span className="text-text-muted font-normal truncate hidden lg:inline min-w-0 flex-1">
              — {msg.snippet}
            </span>
          )}
        </div>

        {msg.attachments && msg.attachments.length > 0 && (() => {
          const firstAtt = msg.attachments![0]
          return (
            <div className="flex items-center gap-1.5 overflow-hidden whitespace-nowrap min-w-0">
              <span className="pointer-events-auto relative inline-flex min-w-0">
                <AttachmentBadge
                  attachment={firstAtt}
                  variant="chip"
                  messageId={msg.id}
                  folder={msg.folder}
                  className="max-w-[120px] sm:max-w-[150px] py-0.5 px-2 text-[10px]"
                  onOpen={canOpenAttachment ? handleOpenAttachment : undefined}
                />
              </span>
              {msg.attachments!.length > 1 && (
                <span
                  className="text-[10px] text-text-muted px-1.5 py-0.5 rounded-full border border-border/70 bg-input/40 select-none shrink-0"
                  title={t('list.attachmentsTitle', { count: msg.attachments!.length })}
                >
                  +{msg.attachments!.length - 1}
                </span>
              )}
            </div>
          )
        })()}
      </div>

      {/* Right: Clip, Date or Hover Actions */}
      <div className="relative z-10 shrink-0 flex items-center gap-2 ml-auto text-right whitespace-nowrap pointer-events-none">
        {(msg.hasAttachments || (msg.attachments && msg.attachments.length > 0)) && (
          <PaperClipIcon className="w-3.5 h-3.5 text-text-muted shrink-0" title={t('list.hasAttachments')} />
        )}

        {/* Action buttons on hover/focus-within */}
        <div className="hidden group-hover:flex group-focus-within:flex items-center gap-1 pointer-events-auto">
          {canReply && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation()
                actions.reply(msg)
              }}
              className="p-1 rounded hover:bg-input text-text-muted hover:text-text focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-info"
              title={t('list.reply')}
              aria-label={t('list.reply')}
            >
              <ArrowUturnLeftIcon className="w-3.5 h-3.5" />
            </button>
          )}
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation()
              actions.toggleStarred(msg.id, msg.starred)
            }}
            className="p-1 rounded hover:bg-input text-text-muted hover:text-highlight focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-info"
            title={msg.starred ? t('list.unfavorite') : t('list.favorite')}
            aria-label={msg.starred ? t('list.unfavorite') : t('list.favorite')}
          >
            {msg.starred ? (
              <StarSolid className={`w-3.5 h-3.5 ${starredToneClass(msg.starred)}`} />
            ) : (
              <StarOutline className="w-3.5 h-3.5" />
            )}
          </button>
          {canMove && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation()
                onOpenMoveMenu({ x: e.clientX, y: e.clientY, msg })
              }}
              className="p-1 rounded hover:bg-input text-text-muted hover:text-text focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-info"
              title={t('list.move')}
              aria-label={t('list.move')}
            >
              <FolderIcon className="w-3.5 h-3.5" />
            </button>
          )}
          {canNotSpam && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation()
                actions.notSpam(msg.id)
              }}
              className="p-1 rounded hover:bg-input text-text-muted hover:text-success focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-info"
              title={t('list.notSpam')}
              aria-label={t('list.notSpam')}
            >
              <CheckCircleIcon className="w-3.5 h-3.5" />
            </button>
          )}
          {msg.read ? (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation()
                actions.markUnread(msg.id)
              }}
              className="p-1 rounded hover:bg-input text-text-muted hover:text-text focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-info"
              title={t('list.markUnread')}
              aria-label={t('list.markUnread')}
            >
              <EnvelopeIcon className="w-3.5 h-3.5" />
            </button>
          ) : (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation()
                actions.markRead(msg.id)
              }}
              className="p-1 rounded hover:bg-input text-text-muted hover:text-text focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-info"
              title={t('list.markRead')}
              aria-label={t('list.markRead')}
            >
              <EnvelopeOpenIcon className="w-3.5 h-3.5" />
            </button>
          )}
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation()
              actions.delete(msg.id)
            }}
            className="p-1 rounded hover:bg-input text-text-muted hover:text-text focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-info"
            title={t('list.delete')}
            aria-label={t('list.delete')}
          >
            <TrashIcon className="w-3.5 h-3.5" />
          </button>
        </div>

        {/* Date badge */}
        <span className="text-[11px] text-text-muted whitespace-nowrap font-mono group-hover:hidden group-focus-within:hidden sm:group-hover:inline sm:group-focus-within:inline">
          {formatListDate(msg.timestamp, locale)}
        </span>
      </div>
    </div>
  )
})

interface EmailListProps {
  messages: EmailMessage[]
  loading: boolean
  error?: string | null
  retrying?: boolean
  activeFolder: string
  selectedEmailId: string | null
  onRefresh: () => void
  onSelectEmail: (msg: EmailMessage) => void
  onPrefetchEmail?: (msg: EmailMessage) => void
  onToggleStarred: (id: string, currentStarred: boolean) => void
  onMarkRead: (id: string) => void
  onMarkUnread: (id: string) => void
  onDelete: (id: string) => void
  onBatchDelete: (ids: string[]) => void
  onBatchMarkRead: (ids: string[]) => void
  onRestore?: (id: string) => void
  onBatchRestore?: (ids: string[]) => void
  onOpenAttachment?: (
    msg: EmailMessage,
    attachment: EmailAttachment
  ) => Promise<{ ok: boolean; error?: string; cancelled?: boolean } | void> | void
  folders?: EmailFolder[]
  onReply?: (msg: EmailMessage) => void
  onReplyAll?: (msg: EmailMessage) => void
  onForward?: (msg: EmailMessage) => void
  onForwardAsAttachment?: (msg: EmailMessage) => void
  onArchive?: (msg: EmailMessage) => void
  onMoveToCategory?: (msg: EmailMessage, category: 'primary' | 'promotions' | 'social' | 'updates') => void
  onMove?: (id: string, toFolder: string) => void
  onNotSpam?: (id: string) => void
  hasMore?: boolean
  loadingMore?: boolean
  onLoadMore?: () => void
  totalCount?: number
  showCategoryTabs?: boolean
  unreadWindowMs?: number
  accountEmail?: string
  pageSize?: number
  page?: number
  onPageChange?: (page: number) => void
  activeCategory: 'primary' | 'promotions' | 'social' | 'updates'
  onCategoryChange: (category: 'primary' | 'promotions' | 'social' | 'updates') => void
}

export const EmailList: React.FC<EmailListProps> = ({
  messages,
  loading,
  error,
  retrying = false,
  activeFolder,
  accountEmail,
  selectedEmailId,
  onRefresh,
  onSelectEmail,
  onPrefetchEmail,
  onToggleStarred,
  onMarkRead,
  onMarkUnread,
  onDelete,
  onBatchDelete,
  onBatchMarkRead,
  onRestore,
  onBatchRestore,
  onOpenAttachment,
  folders = [],
  onReply,
  onReplyAll,
  onForward,
  onForwardAsAttachment,
  onArchive,
  onMoveToCategory,
  onMove,
  onNotSpam,
  hasMore = false,
  loadingMore = false,
  onLoadMore,
  totalCount,
  showCategoryTabs = true,
  unreadWindowMs = UNREAD_WINDOW_MS,
  pageSize = EMAIL_PAGE_SIZE,
  page = 0,
  onPageChange,
  activeCategory,
  onCategoryChange
}) => {
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [unreadOnly, setUnreadOnly] = useState(false)
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; msg: EmailMessage } | null>(null)
  const [moveMenu, setMoveMenu] = useState<{ x: number; y: number; msg: EmailMessage } | null>(null)
  const [manualRefresh, setManualRefresh] = useState(false)
  const scrollRef = useRef<HTMLDivElement>(null)
  const { locale, t } = useExtensionLocale()
  const activeFolderRole = folders.find(
    (folder) => folder.path.toLowerCase() === activeFolder.toLowerCase()
  )?.role
  const showingSpam = isSpamFolder(activeFolder, activeFolderRole)
  const showingStarred = isStarredFolder(activeFolder, activeFolderRole)
  const showingArchive = isArchiveFolder(activeFolder, activeFolderRole)
  const moveTargets = getMoveTargets(folders, activeFolder)

  // The category is owned by the parent; only local filters/selection reset here.
  useEffect(() => {
    setUnreadOnly(false)
    setSelectedIds(new Set())
  }, [activeFolder])

  // A new category is a new visible set: never keep batch actions on old ids.
  useEffect(() => {
    setSelectedIds(new Set())
  }, [activeCategory])

  // Search (in the page header) replaces the message set server-side.
  // Prune selected ids that are no longer present, while preserving the
  // selection across pages and load-more appends of the same list.
  useEffect(() => {
    setSelectedIds((prev) => {
      if (prev.size === 0) return prev
      const next = pruneSelectedIds(prev, messages)
      return next.size === prev.size ? prev : next
    })
  }, [messages])

  // The refresh icon spins only for a manual click; background loads stay static.
  useEffect(() => {
    if (!loading && !loadingMore) setManualRefresh(false)
  }, [loading, loadingMore, manualRefresh])

  const goToPage = useCallback((next: number) => {
    onPageChange?.(Math.max(0, next))
    if (scrollRef.current) scrollRef.current.scrollTop = 0
  }, [onPageChange])

  const toggleSelectAll = () => {
    if (selectedIds.size === pageMessages.length) {
      setSelectedIds(new Set())
    } else {
      setSelectedIds(new Set(pageMessages.map((m) => m.id)))
    }
  }

  const toggleSelectOne = useCallback((id: string, checked: boolean) => {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (checked) next.add(id)
      else next.delete(id)
      return next
    })
  }, [])

  // Latest callbacks in a ref: the memoized rows receive one stable actions
  // object, so parent re-renders (typing in search, notices) do not force
  // every visible row to re-render.
  const rowCallbacksRef = useRef({
    onPrefetchEmail,
    onSelectEmail,
    onToggleStarred,
    onMarkRead,
    onMarkUnread,
    onDelete,
    onOpenAttachment,
    onReply,
    onNotSpam
  })
  rowCallbacksRef.current = {
    onPrefetchEmail,
    onSelectEmail,
    onToggleStarred,
    onMarkRead,
    onMarkUnread,
    onDelete,
    onOpenAttachment,
    onReply,
    onNotSpam
  }
  const rowActions = useMemo<EmailListRowActions>(
    () => ({
      prefetch: (msg) => rowCallbacksRef.current.onPrefetchEmail?.(msg),
      select: (msg) => rowCallbacksRef.current.onSelectEmail(msg),
      toggleStarred: (id, currentStarred) =>
        rowCallbacksRef.current.onToggleStarred(id, currentStarred),
      markRead: (id) => rowCallbacksRef.current.onMarkRead(id),
      markUnread: (id) => rowCallbacksRef.current.onMarkUnread(id),
      delete: (id) => rowCallbacksRef.current.onDelete(id),
      openAttachment: (msg, attachment) =>
        rowCallbacksRef.current.onOpenAttachment?.(msg, attachment),
      reply: (msg) => rowCallbacksRef.current.onReply?.(msg),
      notSpam: (id) => rowCallbacksRef.current.onNotSpam?.(id)
    }),
    []
  )

  // Gmail category for inbox tabs (shared rules with the background notifier)
  const classifyEmail = useCallback((msg: EmailMessage): EmailCategory => {
    return classifyEmailCategory({ from: msg.from, subject: msg.subject, labels: msg.labels, category: msg.category })
  }, [])

  // Filter by unreadOnly toggle + category (categories only apply in INBOX with tabs visible)
  const isInbox = activeFolder.toLowerCase() === 'inbox'
  const useCategories = isInbox && showCategoryTabs
  const filteredMessages = React.useMemo(() => {
    let msgs = unreadOnly ? messages.filter((m) => !m.read) : messages
    if (useCategories) {
      msgs = msgs.filter((m) => classifyEmail(m) === activeCategory)
    }
    return msgs
  }, [messages, unreadOnly, useCategories, activeCategory, classifyEmail])
  const categoryTotals = React.useMemo(() => countByCategory(messages), [messages])
  const categoryUnreadCounts = React.useMemo(() => {
    const counts: Record<EmailCategory, number> = { primary: 0, promotions: 0, social: 0, updates: 0 }
    for (const m of messages) {
      if (!m.read) {
        counts[classifyEmail(m)] += 1
      }
    }
    return counts
  }, [messages, classifyEmail])
  const isSentOrDrafts =
    isSentFolder(activeFolder, activeFolderRole) || isDraftsFolder(activeFolder, activeFolderRole)
  const threads = React.useMemo(
    () =>
      groupEmailsIntoThreads(filteredMessages, {
        groupBySender: !isSentOrDrafts,
        selfAddress: accountEmail
      }),
    [filteredMessages, isSentOrDrafts, accountEmail]
  )
  const pageWindow = getPageWindow(threads.length, page, pageSize)
  const pageThreads = React.useMemo(
    () => threads.slice(pageWindow.start, pageWindow.end),
    [threads, pageWindow.start, pageWindow.end]
  )
  const pageMessages = React.useMemo(() => pageThreads.map((t) => t.representative), [pageThreads])
  const canPrev = page > 0
  const canNext =
    threads.length > pageWindow.end || hasMore || loadingMore

  // Fill short pages automatically and pre-fetch the next page in background,
  // ensuring that clicking ">" advances in 0ms instantly without loading delay.
  const autoFillCountRef = useRef(0)
  useEffect(() => {
    autoFillCountRef.current = 0
  }, [activeFolder, activeCategory, unreadOnly, page])

  useEffect(() => {
    if (!onLoadMore || loadingMore || loading || !hasMore) return

    const targetPrefetchCount = (page + 2) * pageSize
    const needsCurrentPage = pageMessages.length < pageSize
    const needsNextPagePrefetch = filteredMessages.length < targetPrefetchCount

    if (needsCurrentPage) {
      if (autoFillCountRef.current < 2) {
        autoFillCountRef.current += 1
        onLoadMore()
      }
    } else if (needsNextPagePrefetch) {
      // Gentle background pre-fetch for next page
      const timer = setTimeout(() => {
        if (!loadingMore && !loading && hasMore) {
          onLoadMore()
        }
      }, 400)
      return () => clearTimeout(timer)
    } else {
      autoFillCountRef.current = 0
    }
  }, [onLoadMore, pageMessages.length, filteredMessages.length, page, pageSize, hasMore, loadingMore, loading])

  return (
    <div className="flex-1 min-w-0 flex flex-col bg-card overflow-hidden select-none">
      {/* Top Toolbar */}
      <div className="flex items-center justify-between px-3 sm:px-4 py-2.5 border-b border-border bg-sidebar/30 gap-2 sm:gap-3">
        {/* Left: Checkbox & Batch Actions or Search */}
        <div className="flex items-center gap-2 shrink-0">
          <input
            type="checkbox"
            checked={pageMessages.length > 0 && selectedIds.size === pageMessages.length}
            onChange={toggleSelectAll}
            className="rounded border-border cursor-pointer accent-info"
            title={t('list.selectAll')}
            aria-label={t('list.selectAll')}
          />

          {/* Manual refresh stays clickable during background fills */}
          <button
            type="button"
            onClick={() => {
              setManualRefresh(true)
              onRefresh()
            }}
            className="p-1.5 rounded-lg hover:bg-input text-text-muted hover:text-text active:scale-90 active:translate-y-0.5 active:bg-input/80 transition-all duration-150 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-info"
            title={t('list.refresh')}
            aria-label={t('list.refresh')}
          >
            <ArrowPathIcon className={`w-4 h-4 ${manualRefresh ? 'animate-spin text-info' : ''}`} />
          </button>

          {selectedIds.size > 0 ? (
            <div className="flex items-center gap-1 pl-2 border-l border-border animate-fade-in text-xs">
                <span className="text-text-muted font-medium mr-1">{t('list.selected', { count: selectedIds.size })}</span>
              <button
                type="button"
                onClick={() => {
                  onBatchMarkRead(Array.from(selectedIds))
                  setSelectedIds(new Set())
                }}
                className="p-1.5 rounded-lg hover:bg-input text-text-muted hover:text-text"
                title={t('list.markRead')}
                aria-label={t('list.markRead')}
              >
                <EnvelopeOpenIcon className="w-4 h-4" />
              </button>
              <button
                type="button"
                onClick={() => {
                  onBatchDelete(Array.from(selectedIds))
                  setSelectedIds(new Set())
                }}
                className="p-1.5 rounded-lg hover:bg-input text-text-muted hover:text-text"
                title={t('list.deleteSelected')}
                aria-label={t('list.deleteSelected')}
              >
                <TrashIcon className="w-4 h-4" />
              </button>
              {showingArchive && onBatchRestore && (
                <button
                  type="button"
                  onClick={() => {
                    onBatchRestore(Array.from(selectedIds))
                    setSelectedIds(new Set())
                  }}
                  className="p-1.5 rounded-lg hover:bg-input text-text-muted hover:text-text"
                  title={t('list.restore')}
                  aria-label={t('list.restore')}
                >
                  <ArrowUturnLeftIcon className="w-4 h-4" />
                </button>
              )}
            </div>
          ) : (
            <div className="flex items-center gap-2 text-xs">
              <button
                type="button"
                onClick={() => {
                  setUnreadOnly(!unreadOnly)
                  setSelectedIds(new Set())
                  goToPage(0)
                }}
                className={`px-2.5 py-1 rounded-md text-xs font-medium border transition-colors ${
                  unreadOnly
                    ? 'bg-info/15 border-info/40 text-info font-semibold'
                    : 'bg-input/40 border-border text-text-muted hover:text-text'
                }`}
              >
                {t('list.unreadOnly')}
              </button>
            </div>
          )}
        </div>

        {/* Right: Gmail pagination counter */}
        <div className="flex items-center gap-1.5 text-xs text-text-muted select-none pl-1 shrink-0">
            <span className="font-mono text-[11px] whitespace-nowrap">
              {filteredMessages.length === 0
                ? t('list.counterEmpty')
                : t('list.counterRange', {
                    start: pageWindow.start + 1,
                    end: pageWindow.start + pageMessages.length,
                    total: (totalCount && totalCount > filteredMessages.length
                      ? totalCount
                      : filteredMessages.length
                    ).toLocaleString(locale)
                  })}
            </span>
            <div className="flex items-center">
              <button
                type="button"
                disabled={!canPrev}
                onClick={() => goToPage(page - 1)}
                className="p-1 rounded hover:bg-input text-text-muted hover:text-text disabled:opacity-30 disabled:pointer-events-none transition-colors"
                title={t('list.prevPage')}
                aria-label={t('list.prevPage')}
              >
                <ChevronLeftIcon className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                disabled={!canNext}
                onClick={() => {
                  if (filteredMessages.length <= (page + 1) * pageSize && hasMore && onLoadMore) {
                    onLoadMore()
                  }
                  goToPage(page + 1)
                }}
                className="p-1 rounded hover:bg-input text-text-muted hover:text-text disabled:opacity-30 disabled:pointer-events-none transition-colors"
                title={t('list.loadMore')}
                aria-label={t('list.loadMore')}
              >
                <ChevronRightIcon className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        </div>

      {/* Main Email Content */}
      <div className="flex-1 min-h-0 flex flex-col border-l border-border overflow-hidden">
        {/* Gmail Category Tabs: Principal, Promoções, Social, Atualizações (only in INBOX) */}
        {useCategories && (
        <div className="w-full flex items-stretch border-b border-border bg-transparent select-none overflow-x-auto no-scrollbar">
          {([
            { id: 'primary' as const, Icon: InboxIcon },
            { id: 'promotions' as const, Icon: TagIcon },
            { id: 'social' as const, Icon: UserGroupIcon },
            { id: 'updates' as const, Icon: InformationCircleIcon }
          ]).map(({ id, Icon }) => {
            const isActive = activeCategory === id
            const info = getCategoryInfo(id, locale)
            const badge = CATEGORY_BADGE_STYLE[id]
            const unread = categoryUnreadCounts[id]
            return (
              <button
                key={id}
                type="button"
                onClick={() => {
                  setSelectedIds(new Set())
                  onCategoryChange(id)
                  goToPage(0)
                }}
                title={info.description}
                className={`flex-1 min-w-fit max-w-[240px] h-11 sm:h-12 flex items-center justify-center sm:justify-start gap-1.5 sm:gap-2 px-2.5 sm:px-3.5 text-xs font-semibold cursor-pointer relative transition-colors whitespace-nowrap shrink-0 sm:shrink ${
                  isActive
                    ? 'text-info font-bold'
                    : 'text-text-muted hover:text-text hover:bg-input/20'
                }`}
              >
                <Icon className={`w-4 h-4 shrink-0 ${isActive ? 'text-info stroke-2' : 'text-text-muted'}`} />
                <span className="truncate">{info.label}</span>
                {unread > 0 && id !== 'primary' && (
                  <span className={`text-[10px] font-bold px-1.5 py-0.5 rounded-full shrink-0 ${badge.badgeBg} ${badge.badgeText}`}>
                    {unread} {t(unread === 1 ? 'list.newCount.one' : 'list.newCount.many')}
                  </span>
                )}
                {isActive && (
                  <span className="absolute bottom-0 left-0 right-0 h-[3px] bg-info rounded-t-sm" />
                )}
              </button>
            )
          })}
        </div>
      )}

      {/* Error banner: the reload is automatic, so there is no manual retry
          button — the toolbar refresh remains for an explicit reload. */}
      {error && (
        <div className="p-3 bg-input/40 border-b border-border text-xs text-text flex items-center justify-between gap-3">
          <span>{error}</span>
          {retrying && (
            <span className="flex items-center gap-1.5 text-text-muted shrink-0">
              <ArrowPathIcon className="w-3.5 h-3.5 animate-spin" />
              {t('list.retrying')}
            </span>
          )}
        </div>
      )}

      {/* Message List */}
      <div ref={scrollRef} className="flex-1 overflow-y-auto divide-y divide-border/40">
        {loading && messages.length === 0 ? (
          <div className="p-8 flex flex-col items-center justify-center text-text-muted space-y-3">
            <ArrowPathIcon className="w-6 h-6 animate-spin text-error" />
            <span className="text-xs">{t('list.loading')}</span>
          </div>
        ) : filteredMessages.length === 0 ? (
          // When the load failed, the error banner above already explains it:
          // claiming the folder is empty would contradict the server.
          error ? null : (
            <div className="p-12 flex flex-col items-center justify-center text-text-muted space-y-2">
              <CheckCircleIcon className="w-10 h-10 opacity-30 text-error" />
              <span className="text-sm font-medium text-text">
                {showingStarred ? t('list.emptyStarredTitle') : t('list.emptyTitle')}
              </span>
              <span className="text-xs text-text-muted">
                {showingStarred
                  ? t('list.emptyStarredSubtitle')
                  : isInbox
                    ? t('list.emptySubtitle')
                    : t('list.emptySubtitleFolder')}
              </span>
            </div>
          )
        ) : (
          pageThreads.map((thread) => {
            const msg = thread.representative
            const isSelected = selectedEmailId === msg.id || thread.messages.some((m) => m.id === selectedEmailId)
            const isChecked = selectedIds.has(msg.id)
            const showRecipients = shouldShowRecipients(activeFolder, activeFolderRole, msg, folders)
            const isDraft =
              isDraftMessage(msg, folders) || isKnownDraftMessage(msg.accountId || '', msg.messageId)

            return (
              <EmailListRow
                key={msg.id}
                msg={msg}
                threadCount={thread.count}
                isSelected={isSelected}
                isChecked={isChecked}
                showRecipients={showRecipients}
                isDraft={isDraft}
                showingSpam={showingSpam}
                canMove={Boolean(onMove) && moveTargets.length > 0}
                canReply={Boolean(onReply)}
                canOpenAttachment={Boolean(onOpenAttachment)}
                canNotSpam={showingSpam && Boolean(onNotSpam)}
                locale={locale}
                t={t}
                actions={rowActions}
                onSelectOne={toggleSelectOne}
                onContextMenu={setContextMenu}
                onOpenMoveMenu={setMoveMenu}
              />
            )
          })
        )}

      </div>
      </div>

      {/* Gmail-style Right-Click Context Menu */}
      {contextMenu && (() => {
        const msgCategory = classifyEmail(contextMenu.msg)
        const targetCategories = isInbox
          ? ALL_CATEGORY_IDS.filter((cat) => cat !== msgCategory)
          : ALL_CATEGORY_IDS

        const getCategoryIcon = (cat: 'primary' | 'promotions' | 'social' | 'updates') => {
          switch (cat) {
            case 'primary':
              return InboxIcon
            case 'promotions':
              return TagIcon
            case 'social':
              return UserGroupIcon
            case 'updates':
              return InformationCircleIcon
          }
        }

        return (
          <ContextMenu
            x={contextMenu.x}
            y={contextMenu.y}
            onClose={() => setContextMenu(null)}
            items={[
              {
                id: 'move-to-tab',
                label: t('list.moveToTab'),
                icon: MoveToTabIcon,
                children: targetCategories.map((cat) => ({
                  id: `tab-${cat}`,
                  label: getCategoryInfo(cat, locale).label,
                  icon: getCategoryIcon(cat),
                  onClick: () => onMoveToCategory?.(contextMenu.msg, cat)
                }))
              },
              { divider: true },
              {
                id: 'reply',
                label: t('list.reply'),
                icon: ArrowUturnLeftIcon,
                onClick: () => (onReply ? onReply(contextMenu.msg) : onSelectEmail(contextMenu.msg))
              },
              {
                id: 'reply-all',
                label: t('list.replyAll'),
                icon: ReplyAllIcon,
                onClick: () => (onReplyAll ? onReplyAll(contextMenu.msg) : onReply?.(contextMenu.msg))
              },
              {
                id: 'forward',
                label: t('list.forward'),
                icon: ArrowUturnRightIcon,
                onClick: () => (onForward ? onForward(contextMenu.msg) : onSelectEmail(contextMenu.msg))
              },
              {
                id: 'forward-attachment',
                label: t('list.forwardAsAttachment'),
                icon: PaperClipIcon,
                onClick: () =>
                  onForwardAsAttachment ? onForwardAsAttachment(contextMenu.msg) : onForward?.(contextMenu.msg)
              },
              {
                id: 'share',
                label: t('list.share'),
                icon: (
                  <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M4 12v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8" />
                    <polyline points="16 6 12 2 8 6" />
                    <line x1="12" y1="2" x2="12" y2="15" />
                  </svg>
                ),
                onClick: () => {
                  const selection = typeof window !== 'undefined' ? window.getSelection()?.toString()?.trim() : ''
                  const textToShare = selection || `${contextMenu.msg.subject}\n\n${contextMenu.msg.snippet || ''}`
                  if (typeof sdk.share?.open === 'function') {
                    void sdk.share.open({ title: contextMenu.msg.subject, text: textToShare })
                  }
                }
              },
              { divider: true },
              {
                id: 'archive',
                label: t('list.archive'),
                icon: ArchiveBoxIcon,
                onClick: () =>
                  onArchive ? onArchive(contextMenu.msg) : onMove?.(contextMenu.msg.id, 'Archive')
              },
              {
                id: 'delete',
                label: t('list.delete'),
                icon: TrashIcon,
                danger: true,
                onClick: () => onDelete(contextMenu.msg.id)
              },
              contextMenu.msg.read
                ? {
                    id: 'unread',
                    label: t('list.markUnread'),
                    icon: EnvelopeIcon,
                    onClick: () => onMarkUnread(contextMenu.msg.id)
                  }
                : {
                    id: 'read',
                    label: t('list.markRead'),
                    icon: EnvelopeOpenIcon,
                    onClick: () => onMarkRead(contextMenu.msg.id)
                  }
            ]}
          />
        )
      })()}

      {moveMenu && onMove && (
        <ContextMenu
          x={moveMenu.x}
          y={moveMenu.y}
          onClose={() => setMoveMenu(null)}
          items={moveTargets.map((folder) => ({
            id: `move-${folder.path}`,
            label: formatFolderName(folder.name, folder.role, locale),
            onClick: () => onMove(moveMenu.msg.id, folder.path)
          }))}
        />
      )}
    </div>
  )
}
