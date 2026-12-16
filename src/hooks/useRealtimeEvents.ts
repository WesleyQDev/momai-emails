// src/hooks/useRealtimeEvents.ts
// Real-time new_email handling extracted from page.tsx. The host event
// subscription delegates to a ref updated on every render so the handler
// never reads stale search/settings/locale state.

import { useCallback, useEffect, useRef } from 'react'
import sdk from 'momai:sdk'
import { useExtensionEvents, type ExtensionEvent } from 'momai:events'
import { emailStorageCache } from '../services/cache'
import { classifyEmailCategory, shouldNotifyForCategory } from '../services/email-categories'
import { isInboxFolder, resolveInboxPath } from '../services/folders'
import { mergeFolderMessages, sortMessagesNewestFirst } from '../services/prewarm'
import { loadEmailSettings, unreadWindowMs, type EmailSettings as EmailSettingsState } from '../services/settings'
import { syncInboxPrimaryUnread } from '../services/unread-today'
import type { EmailFolder, EmailMessage } from '../services/types'
import type { LruMap } from '../services/lru'
import type { LoadEmailsFn, MailboxCategory, TranslateFn } from './types'

export interface UseRealtimeEventsParams {
  activeAccountId: string | null
  activeAccountIdRef: React.RefObject<string | null>
  isActive: boolean
  isSearchMode: boolean
  t: TranslateFn
  settingsRef: React.RefObject<EmailSettingsState>
  activeFolderRef: React.RefObject<string>
  activeCategoryRef: React.RefObject<MailboxCategory>
  foldersRef: React.RefObject<EmailFolder[]>
  folderCacheRef: React.RefObject<LruMap<string, EmailMessage[]>>
  loadEmailsRef: React.RefObject<LoadEmailsFn | null>
  loadFolders: (accId?: string | null) => Promise<void>
  setMessages: React.Dispatch<React.SetStateAction<EmailMessage[]>>
  setFolders: React.Dispatch<React.SetStateAction<EmailFolder[]>>
}

export function useRealtimeEvents({
  activeAccountId,
  activeAccountIdRef,
  isActive,
  isSearchMode,
  t,
  settingsRef,
  activeFolderRef,
  activeCategoryRef,
  foldersRef,
  folderCacheRef,
  loadEmailsRef,
  loadFolders,
  setMessages,
  setFolders
}: UseRealtimeEventsParams): void {
  // Deduplicação rigorosa para evitar notificações ou logs repetidos
  const notifiedEmailsRef = useRef<Set<string | number>>(new Set())
  const burstReloadTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  // Latest-render handler: host subscriptions must always run the current
  // closure even if the host keeps the first callback reference.
  const handlerRef = useRef<(event: ExtensionEvent) => void>(() => {})
  handlerRef.current = (event: ExtensionEvent) => {
    if (!event || event.eventType !== 'new_email') return
    const { accountId, subject, from, messageId } = event.data || {}

    // Extrai apenas o nome do remetente limpo para a notificação
    let senderName = t('notifications.newEmail')
    if (typeof from === 'object' && from !== null) {
      senderName = from.name || from.address || t('notifications.newEmail')
    } else if (typeof from === 'string' && from) {
      const match = from.match(/^([^<]+)<.*>$/)
      senderName = match ? match[1].trim().replace(/^["']|["']$/g, '') : from
    }

    const dedupeKey =
      messageId ||
      event.data?.uid ||
      `${accountId || ''}:${senderName}:${subject || ''}:${event.data?.date || ''}`
    if (dedupeKey) {
      if (notifiedEmailsRef.current.has(dedupeKey)) {
        return
      }
      notifiedEmailsRef.current.add(dedupeKey)
      if (notifiedEmailsRef.current.size > 200) {
        const first = notifiedEmailsRef.current.values().next().value
        if (first) notifiedEmailsRef.current.delete(first)
      }
    }

    // If the incoming email belongs to the active account, merge it immediately
    // into the inbox view and then refresh inbox + folders sequentially.
    if (accountId === activeAccountId) {
      const currentSettings = settingsRef.current
      const incoming = event.data?.email
      if (incoming && (incoming.id || incoming.uid)) {
        const normalizedMsg: EmailMessage = {
          ...incoming,
          id: String(incoming.id || incoming.uid),
          accountId: incoming.accountId || accountId,
          folder: incoming.folder || 'INBOX'
        }
        const inboxPath = resolveInboxPath(foldersRef.current) || 'INBOX'
        const msgCat = classifyEmailCategory(normalizedMsg)
        const baseKey = `${accountId}:${inboxPath}`
        const prevBase =
          folderCacheRef.current.get(baseKey) ||
          emailStorageCache.getFolderEmails(accountId, inboxPath) ||
          []
        const mergedBase = sortMessagesNewestFirst(mergeFolderMessages(prevBase, [normalizedMsg], 500))
        folderCacheRef.current.set(baseKey, mergedBase)
        emailStorageCache.setFolderEmails(accountId, inboxPath, mergedBase)

        const catKey = `${accountId}:${inboxPath}:${msgCat}`
        const prevCat =
          folderCacheRef.current.get(catKey) ||
          emailStorageCache.getFolderEmails(accountId, inboxPath, msgCat) ||
          []
        const mergedCat = sortMessagesNewestFirst(mergeFolderMessages(prevCat, [normalizedMsg], 500))
        folderCacheRef.current.set(catKey, mergedCat)
        emailStorageCache.setFolderEmails(accountId, inboxPath, mergedCat, msgCat)

        if (
          isInboxFolder(activeFolderRef.current) &&
          !isSearchMode &&
          (!currentSettings.showCategoryTabs || activeCategoryRef.current === msgCat)
        ) {
          setMessages((prev) => sortMessagesNewestFirst(mergeFolderMessages(prev, [normalizedMsg], 500)))
        }

        setFolders((prevFolders) => {
          const latestSettings = settingsRef.current
          const updated = syncInboxPrimaryUnread(
            prevFolders,
            mergedBase,
            latestSettings.showCategoryTabs,
            unreadWindowMs(latestSettings.unreadWindowHours)
          )
          emailStorageCache.setFolders(accountId, updated)
          return updated
        })
      }

      if (burstReloadTimerRef.current) clearTimeout(burstReloadTimerRef.current)
      burstReloadTimerRef.current = setTimeout(async () => {
        burstReloadTimerRef.current = null
        const currentAcc = activeAccountIdRef.current
        if (!currentAcc) return
        if (isInboxFolder(activeFolderRef.current)) {
          const latestSettings = settingsRef.current
          const currentCat = latestSettings.showCategoryTabs ? activeCategoryRef.current : undefined
          await loadEmailsRef.current?.(activeFolderRef.current, currentAcc, true, false, currentCat)
        }
        await loadFolders(currentAcc)
      }, 400)
    }

    // Sidebar dot only for wanted categories (Primary-only by default)
    if (!isActive) {
      const category =
        (event.data && event.data.category) ||
        classifyEmailCategory({ from: typeof from === 'string' ? from : undefined, subject, labels: event.data?.labels })
      if (shouldNotifyForCategory(category, loadEmailSettings().notifyPrimaryOnly)) {
        sdk.badge.set(true, 'momai-emails')
      }
    }
  }

  const onEvent = useCallback((event: ExtensionEvent) => {
    handlerRef.current(event)
  }, [])

  useExtensionEvents({ onEvent })

  useEffect(() => {
    return () => {
      if (burstReloadTimerRef.current) clearTimeout(burstReloadTimerRef.current)
    }
  }, [])
}
