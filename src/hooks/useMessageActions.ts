// src/hooks/useMessageActions.ts
// Optimistic message actions (star/read/unread/delete/move/restore) extracted
// from page.tsx. All single updates go through one patch helper so optimistic
// list, caches, selected email and unread counters stay in sync; batch loops
// report failures through the existing page notice callback.

import type { Dispatch, RefObject, SetStateAction } from 'react'
import sdk from 'momai:sdk'
import { emailApi } from '../services/api'
import { emailStorageCache } from '../services/cache'
import {
  isArchiveFolder,
  isDraftsFolder,
  isInboxFolder,
  isTrashFolder,
  resolveArchivePath,
  resolveInboxPath
} from '../services/folders'
import { archiveMessageKey, clearArchiveOrigin, getArchiveOrigin, setArchiveOrigin } from '../services/archive-origins'
import { forgetDraftMessage, rememberDraftMessage } from '../services/draft'
import { collectUnreadDecrements, runMessageBatch } from '../services/message-actions'
import { classifyEmailCategory } from '../services/email-categories'
import { adjustFolderUnread } from '../services/unread-today'
import type { EmailFolder, EmailMessage } from '../services/types'
import type { LruMap } from '../services/lru'
import type { LoadEmailsFn } from './types'

export interface UseMessageActionsParams {
  activeAccountId: string | null
  activeFolder: string
  // Mirrors of the active selection kept for callbacks that await network I/O.
  activeFolderRef: RefObject<string>
  folders: EmailFolder[]
  messages: EmailMessage[]
  selectedEmail: EmailMessage | null
  viewingFavorites: boolean
  showCategoryTabs: boolean
  folderCacheRef: RefObject<LruMap<string, EmailMessage[]>>
  emailBodyCacheRef: RefObject<LruMap<string, EmailMessage>>
  setMessages: Dispatch<SetStateAction<EmailMessage[]>>
  setFolders: Dispatch<SetStateAction<EmailFolder[]>>
  setSelectedEmail: Dispatch<SetStateAction<EmailMessage | null>>
  loadEmailsRef: RefObject<LoadEmailsFn | null>
  reportActionError: () => void
}

interface ApplyMessagePatchOptions {
  selected?: 'patch' | 'clear' | 'none'
  dropFromMessages?: boolean
  unreadDeltas?: Map<string, number>
  clearBadge?: boolean
}

export interface UseMessageActionsResult {
  sourceFolderOf: (id: string) => string
  syncOriginCache: (originFolder: string, id: string, patch: Partial<EmailMessage> | null) => void
  handleToggleStarred: (id: string, currentStarred: boolean) => Promise<void>
  handleMarkRead: (id: string) => Promise<void>
  handleMarkUnread: (id: string) => Promise<void>
  handleDelete: (id: string) => Promise<void>
  handleBatchDelete: (ids: string[]) => Promise<void>
  handleBatchMarkRead: (ids: string[]) => Promise<void>
  handleMoveEmail: (id: string, toFolder: string) => Promise<boolean>
  handleNotSpam: (id: string) => Promise<void>
  handleRestore: (id: string) => Promise<boolean>
  handleBatchRestore: (ids: string[]) => Promise<void>
  handleArchiveMessage: (email: EmailMessage) => void
  handleMoveToCategory: (email: EmailMessage, category: 'primary' | 'promotions' | 'social' | 'updates') => void
}

export function useMessageActions({
  activeAccountId,
  activeFolder,
  activeFolderRef,
  folders,
  messages,
  selectedEmail,
  viewingFavorites,
  showCategoryTabs,
  folderCacheRef,
  emailBodyCacheRef,
  setMessages,
  setFolders,
  setSelectedEmail,
  loadEmailsRef,
  reportActionError
}: UseMessageActionsParams): UseMessageActionsResult {
  // Real IMAP folder owning a message (the favorites view is virtual).
  const sourceFolderOf = (id: string): string => {
    const found =
      messages.find((m) => m.id === id) || (selectedEmail?.id === id ? selectedEmail : null)
    return found?.folder || activeFolder
  }

  // Keep the owning folder cache in sync when acting from the virtual favorites view.
  const syncOriginCache = (originFolder: string, id: string, patch: Partial<EmailMessage> | null) => {
    if (!activeAccountId) return
    const key = `${activeAccountId}:${originFolder}`
    const originList =
      folderCacheRef.current.get(key) ||
      emailStorageCache.getFolderEmails(activeAccountId, originFolder) ||
      []
    const synced = patch
      ? originList.map((m) => (m.id === id ? { ...m, ...patch } : m))
      : originList.filter((m) => m.id !== id)
    folderCacheRef.current.set(key, synced)
    emailStorageCache.setFolderEmails(activeAccountId, originFolder, synced)
  }

  const notifyCommandFailure = (res: { ok?: boolean } | null | undefined) => {
    if (res && res.ok === false) reportActionError()
  }

  // Unified optimistic patch: current messages list (+ persistent copy),
  // unread folder counters, selected email, active folder cache and origin cache.
  const applyMessagePatch = (
    ids: string[],
    patch: Partial<EmailMessage> | null,
    opts: ApplyMessagePatchOptions = {}
  ) => {
    if (ids.length === 0) return
    const idSet = new Set(ids)
    const remove = patch === null || opts.dropFromMessages === true

    setMessages((prev) => {
      const updated = remove
        ? prev.filter((m) => !idSet.has(m.id))
        : prev.map((m) => (idSet.has(m.id) ? { ...m, ...patch } : m))
      if (activeAccountId && !viewingFavorites) {
        emailStorageCache.setFolderEmails(activeAccountId, activeFolder, updated)
      }
      return updated
    })

    if (opts.unreadDeltas && opts.unreadDeltas.size > 0 && activeAccountId) {
      setFolders((prev) => {
        let updated = prev
        for (const [origin, delta] of opts.unreadDeltas!) {
          updated = adjustFolderUnread(updated, origin, delta)
        }
        emailStorageCache.setFolders(activeAccountId, updated)
        return updated
      })
    }

    if (selectedEmail && idSet.has(selectedEmail.id)) {
      if (opts.selected === 'clear') {
        setSelectedEmail(null)
      } else if (opts.selected === 'patch' && patch) {
        setSelectedEmail({ ...selectedEmail, ...patch })
      }
    }

    if (opts.clearBadge) {
      sdk.badge.clear('momai-emails')
    }

    const cacheKey = `${activeAccountId}:${activeFolder}`
    const cached = folderCacheRef.current.get(cacheKey)
    if (cached && !viewingFavorites) {
      folderCacheRef.current.set(
        cacheKey,
        remove
          ? cached.filter((m) => !idSet.has(m.id))
          : cached.map((m) => (idSet.has(m.id) ? { ...m, ...patch } : m))
      )
    }

    for (const id of ids) {
      syncOriginCache(sourceFolderOf(id), id, patch)
    }
  }

  const handleToggleStarred = async (id: string, currentStarred: boolean) => {
    const newStarred = !currentStarred
    const originFolder = sourceFolderOf(id)
    const leavingFavorites = viewingFavorites && !newStarred
    applyMessagePatch([id], { starred: newStarred }, {
      selected: 'patch',
      dropFromMessages: leavingFavorites
    })
    void emailApi
      .toggleStarred(id, newStarred, originFolder, activeAccountId || undefined)
      .then(notifyCommandFailure)
      .catch(reportActionError)
  }

  const handleMarkRead = async (id: string) => {
    const target = messages.find((m) => m.id === id) || (selectedEmail?.id === id ? selectedEmail : null)
    const originFolder = target?.folder || activeFolder
    const isPrimaryTarget = !showCategoryTabs || !target || classifyEmailCategory(target) === 'primary'
    const shouldAdjust = !isInboxFolder(originFolder) || isPrimaryTarget
    const delta = target && !target.read && shouldAdjust ? -1 : 0
    applyMessagePatch([id], { read: true }, {
      selected: 'patch',
      clearBadge: true,
      unreadDeltas: delta !== 0 ? new Map([[originFolder, delta]]) : undefined
    })
    void emailApi
      .markAsRead(id, originFolder, activeAccountId || undefined)
      .then(notifyCommandFailure)
      .catch(reportActionError)
  }

  const handleMarkUnread = async (id: string) => {
    const target = messages.find((m) => m.id === id) || (selectedEmail?.id === id ? selectedEmail : null)
    const originFolder = target?.folder || activeFolder
    const isPrimaryTarget = !showCategoryTabs || !target || classifyEmailCategory(target) === 'primary'
    const shouldAdjust = !isInboxFolder(originFolder) || isPrimaryTarget
    const delta = target && target.read && shouldAdjust ? 1 : 0
    applyMessagePatch([id], { read: false }, {
      // Marking unread returns to the list if done from the reader.
      selected: 'clear',
      clearBadge: true,
      unreadDeltas: delta !== 0 ? new Map([[originFolder, delta]]) : undefined
    })
    void emailApi
      .markAsUnread(id, originFolder, activeAccountId || undefined)
      .then(notifyCommandFailure)
      .catch(reportActionError)
  }

  const handleDelete = async (id: string) => {
    const target = messages.find((m) => m.id === id) || (selectedEmail?.id === id ? selectedEmail : null)
    const originFolder = target?.folder || activeFolder
    const delta = target && !target.read ? -1 : 0
    applyMessagePatch([id], null, {
      selected: 'clear',
      clearBadge: true,
      unreadDeltas: delta !== 0 ? new Map([[originFolder, delta]]) : undefined
    })
    if (activeAccountId && target?.messageId) {
      const originRole = folders.find((f) => f.path.toLowerCase() === originFolder.toLowerCase())?.role
      if (isDraftsFolder(originFolder, originRole)) {
        rememberDraftMessage(activeAccountId, target.messageId)
      } else if (isTrashFolder(originFolder, originRole)) {
        forgetDraftMessage(activeAccountId, target.messageId)
      }
    }
    void emailApi
      .deleteEmail(id, originFolder, activeAccountId || undefined)
      .then(notifyCommandFailure)
      .catch(reportActionError)
  }

  const handleBatchDelete = async (ids: string[]) => {
    const unreadDeltas = collectUnreadDecrements(messages, ids, activeFolder)
    applyMessagePatch(ids, null, { selected: 'clear', unreadDeltas })
    const failures = await runMessageBatch(ids, async (id) => {
      const originFolder = sourceFolderOf(id)
      if (activeAccountId) {
        const originRole = folders.find((f) => f.path.toLowerCase() === originFolder.toLowerCase())?.role
        const targetMessageId = messages.find((m) => m.id === id)?.messageId
        if (targetMessageId) {
          if (isDraftsFolder(originFolder, originRole)) {
            rememberDraftMessage(activeAccountId, targetMessageId)
          } else if (isTrashFolder(originFolder, originRole)) {
            forgetDraftMessage(activeAccountId, targetMessageId)
          }
        }
      }
      const res = await emailApi.deleteEmail(id, originFolder, activeAccountId || undefined)
      return Boolean(res?.ok)
    })
    if (failures > 0) reportActionError()
  }

  const handleBatchMarkRead = async (ids: string[]) => {
    const unreadDeltas = collectUnreadDecrements(messages, ids, activeFolder)
    applyMessagePatch(ids, { read: true }, { selected: 'none', unreadDeltas })
    const failures = await runMessageBatch(ids, async (id) => {
      const originFolder = sourceFolderOf(id)
      const res = await emailApi.markAsRead(id, originFolder, activeAccountId || undefined)
      return Boolean(res?.ok)
    })
    if (failures > 0) reportActionError()
  }

  const handleMoveEmail = async (id: string, toFolder: string): Promise<boolean> => {
    const fromFolder = sourceFolderOf(id)
    if (!toFolder || toFolder.toLowerCase() === fromFolder.toLowerCase()) return true
    const target = messages.find((m) => m.id === id) || (selectedEmail?.id === id ? selectedEmail : null)
    const movingToArchive = isArchiveFolder(toFolder)
    const originKey = target ? archiveMessageKey(target.messageId, target.id) : archiveMessageKey(null, id)
    const delta = target && !target.read ? -1 : 0
    if (activeAccountId) {
      emailBodyCacheRef.current.delete(`${activeAccountId}:${id}`)
      emailStorageCache.removeEmailBody(activeAccountId, id)
    }
    applyMessagePatch([id], null, {
      selected: 'clear',
      unreadDeltas: delta !== 0 ? new Map([[fromFolder, delta]]) : undefined
    })
    try {
      const res = await emailApi.moveEmail(id, toFolder, fromFolder, activeAccountId || undefined)
      if (!res?.ok) {
        void loadEmailsRef.current?.(activeFolder, activeAccountId || undefined, true)
        return false
      }
      if (activeAccountId) {
        const accId = activeAccountId
        if (movingToArchive && originKey) {
          setArchiveOrigin(accId, originKey, fromFolder)
        }
        const destKey = `${accId}:${toFolder}`
        folderCacheRef.current.delete(destKey)
        void emailApi
          .listEmails(toFolder, accId, 50, false, 0)
          .then((r) => {
            if (r?.ok && Array.isArray(r.messages)) {
              const stamped = r.messages.map((m: EmailMessage) => ({
                ...m,
                accountId: m.accountId || accId
              }))
              folderCacheRef.current.set(destKey, stamped)
              try {
                emailStorageCache.setFolderEmails(accId, toFolder, stamped)
              } catch {}
              if (!viewingFavorites && activeFolderRef.current?.toLowerCase() === toFolder.toLowerCase()) {
                setMessages(stamped)
              }
            }
          })
          .catch(() => {})
      }
      return true
    } catch {
      void loadEmailsRef.current?.(activeFolder, activeAccountId || undefined, true)
      return false
    }
  }

  const handleNotSpam = async (id: string) => {
    const inboxPath = resolveInboxPath(folders, 'INBOX')
    await handleMoveEmail(id, inboxPath)
  }

  const handleRestore = async (id: string): Promise<boolean> => {
    const target = messages.find((m) => m.id === id) || (selectedEmail?.id === id ? selectedEmail : null)
    const key = target ? archiveMessageKey(target.messageId, target.id) : archiveMessageKey(null, id)
    const saved = activeAccountId && key ? getArchiveOrigin(activeAccountId, key) : null
    const destination = saved || resolveInboxPath(folders, 'INBOX')
    if (activeAccountId && key) clearArchiveOrigin(activeAccountId, key)
    return handleMoveEmail(id, destination)
  }

  const handleBatchRestore = async (ids: string[]) => {
    const failures = await runMessageBatch(ids, (id) => handleRestore(id))
    if (failures > 0) reportActionError()
  }

  const handleArchiveMessage = (email: EmailMessage) => {
    const archivePath = resolveArchivePath(folders)
    void handleMoveEmail(email.id, archivePath)
  }

  const handleMoveToCategory = (email: EmailMessage, category: 'primary' | 'promotions' | 'social' | 'updates') => {
    const updatedEmail = { ...email, category }
    setMessages((prev) => {
      const next = prev.map((m) => (m.id === email.id ? updatedEmail : m))
      if (activeAccountId && !viewingFavorites) {
        emailStorageCache.setFolderEmails(activeAccountId, activeFolder, next)
      }
      return next
    })
    const cacheKey = `${activeAccountId}:${activeFolder}`
    const cached = folderCacheRef.current.get(cacheKey)
    if (cached) {
      folderCacheRef.current.set(cacheKey, cached.map((m) => (m.id === email.id ? updatedEmail : m)))
    }
  }

  return {
    sourceFolderOf,
    syncOriginCache,
    handleToggleStarred,
    handleMarkRead,
    handleMarkUnread,
    handleDelete,
    handleBatchDelete,
    handleBatchMarkRead,
    handleMoveEmail,
    handleNotSpam,
    handleRestore,
    handleBatchRestore,
    handleArchiveMessage,
    handleMoveToCategory
  }
}
