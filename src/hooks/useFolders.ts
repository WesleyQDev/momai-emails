// src/hooks/useFolders.ts
// Folder list state and SWR loader extracted from page.tsx. Uses mirrored
// refs so the stable callback always reads the latest settings and loaders.

import { useCallback, useRef, useState } from 'react'
import { emailApi } from '../services/api'
import { emailStorageCache } from '../services/cache'
import {
  DEFAULT_STATIC_FOLDERS,
  getDefaultFolders,
  isInboxFolder,
  isVirtualStarredFolder,
  mergeWithDefaultFolders,
  resolveInboxPath
} from '../services/folders'
import { mergeFolderMessages, PREWARM_THROTTLE_MS, FolderPrewarmer } from '../services/prewarm'
import { BODY_PREFETCH_PER_FOLDER, BodyPrefetcher } from '../services/body-prefetch'
import { EMAIL_PAGE_SIZE, INBOX_FIRST_LOAD_LIMIT } from '../services/paging'
import { unreadWindowMs, type EmailSettings as EmailSettingsState } from '../services/settings'
import { syncInboxPrimaryUnread } from '../services/unread-today'
import type { EmailFolder, EmailMessage } from '../services/types'
import type { LruMap } from '../services/lru'
import type { LoadAccountsFn } from './useAccounts'
import type { LoadEmailsFn } from './types'

const PAGE_SIZE = EMAIL_PAGE_SIZE

export interface UseFoldersParams {
  activeAccountIdRef: React.RefObject<string | null>
  activeFolderRef: React.RefObject<string>
  settingsRef: React.RefObject<EmailSettingsState>
  loadAccountsRef: React.RefObject<LoadAccountsFn>
  loadEmailsRef: React.RefObject<LoadEmailsFn | null>
  prewarmerRef: React.RefObject<FolderPrewarmer>
  bodyPrefetcherRef: React.RefObject<BodyPrefetcher>
  folderCacheRef: React.RefObject<LruMap<string, EmailMessage[]>>
  setActiveFolder: React.Dispatch<React.SetStateAction<string>>
  setSelectedEmail: React.Dispatch<React.SetStateAction<EmailMessage | null>>
}

export interface UseFoldersResult {
  folders: EmailFolder[]
  setFolders: React.Dispatch<React.SetStateAction<EmailFolder[]>>
  foldersRef: React.RefObject<EmailFolder[]>
  currentFoldersSeqRef: React.RefObject<number>
  loadFolders: (accId?: string | null) => Promise<void>
}

export function useFolders({
  activeAccountIdRef,
  activeFolderRef,
  settingsRef,
  loadAccountsRef,
  loadEmailsRef,
  prewarmerRef,
  bodyPrefetcherRef,
  folderCacheRef,
  setActiveFolder,
  setSelectedEmail
}: UseFoldersParams): UseFoldersResult {
  // Folders state (initialized immediately from persistent cache or default folders so they never disappear on reload)
  const [folders, setFolders] = useState<EmailFolder[]>(() => {
    const cachedAccs = emailStorageCache.getAccounts() || []
    const active = cachedAccs.find((a) => a.active) || cachedAccs[0]
    if (active) {
      const cached = emailStorageCache.getFolders(active.id)
      if (cached && cached.length > 0) return mergeWithDefaultFolders(cached)
    }
    return getDefaultFolders()
  })
  const foldersRef = useRef<EmailFolder[]>(folders)
  foldersRef.current = folders
  const currentFoldersSeqRef = useRef(0)

  // Load folders when active account changes (immediate 0ms cached display + background sync)
  const loadFolders = useCallback(async (accId = activeAccountIdRef.current) => {
    if (!accId) return
    const reqSeq = ++currentFoldersSeqRef.current
    const cached = emailStorageCache.getFolders(accId)
    const initialSettings = settingsRef.current
    const windowMs = unreadWindowMs(initialSettings.unreadWindowHours)
    if (cached && cached.length > 0) {
      let deduped = mergeWithDefaultFolders(cached)
      const inboxCached = emailStorageCache.getFolderEmails(accId, resolveInboxPath(deduped))
      if (inboxCached && inboxCached.length > 0) {
        deduped = syncInboxPrimaryUnread(deduped, inboxCached, initialSettings.showCategoryTabs, windowMs)
      }
      setFolders(deduped)
    } else if (accId === activeAccountIdRef.current) {
      setFolders(getDefaultFolders())
    }

    try {
      const res = await emailApi.listFolders(accId)
      if (reqSeq !== currentFoldersSeqRef.current || accId !== activeAccountIdRef.current) return
      if (res && !res.ok && (res as any).errorCode === 'no_account') {
        void loadAccountsRef.current?.({ allowEmpty: true })
        return
      }
      if (res && res.ok && Array.isArray(res.folders)) {
        const currentSettings = settingsRef.current
        const currentWindowMs = unreadWindowMs(currentSettings.unreadWindowHours)
        let folders = mergeWithDefaultFolders(res.folders)
        const inboxCached = emailStorageCache.getFolderEmails(accId, resolveInboxPath(folders))
        if (inboxCached && inboxCached.length > 0) {
          folders = syncInboxPrimaryUnread(folders, inboxCached, currentSettings.showCategoryTabs, currentWindowMs)
        }
        emailStorageCache.setFolders(accId, folders)
        setFolders(folders)

        // Start gentle sequential background pre-warming for folders
        prewarmerRef.current.start({
          accountId: accId,
          folders,
          isCached: (folderPath, aId) => {
            const key = `${aId}:${folderPath}`
            return folderCacheRef.current.has(key) || (emailStorageCache.getFolderEmails(aId, folderPath) !== null)
          },
          fetchEmails: async (folderPath, aId) => {
            const limit = isInboxFolder(folderPath) ? INBOX_FIRST_LOAD_LIMIT : PAGE_SIZE
            return emailApi.listEmails(folderPath, aId, limit, false, 0)
          },
          onFolderLoaded: (folderPath, aId, msgs) => {
            const key = `${aId}:${folderPath}`
            const existing =
              folderCacheRef.current.get(key) ||
              emailStorageCache.getFolderEmails(aId, folderPath) ||
              []
            const merged = mergeFolderMessages(existing, msgs)
            folderCacheRef.current.set(key, merged)
            emailStorageCache.setFolderEmails(aId, folderPath, merged)
            if (isInboxFolder(folderPath)) {
              bodyPrefetcherRef.current.enqueue(aId, merged.slice(0, Math.min(3, BODY_PREFETCH_PER_FOLDER)))
              setFolders((prevFolders) => {
                const latestSettings = settingsRef.current
                const updated = syncInboxPrimaryUnread(
                  prevFolders,
                  merged,
                  latestSettings.showCategoryTabs,
                  unreadWindowMs(latestSettings.unreadWindowHours)
                )
                emailStorageCache.setFolders(aId, updated)
                return updated
              })
            }
          },
          throttleMs: PREWARM_THROTTLE_MS
        })

        // A selected duplicate disappears from the unified list: follow the surviving same-role folder.
        const current = activeFolderRef.current
        const stillListed = folders.some((f) => f.path.toLowerCase() === current.toLowerCase())
        if (!stillListed && !isVirtualStarredFolder(current, res.folders)) {
          const rawRole =
            DEFAULT_STATIC_FOLDERS.find((f) => f.path.toLowerCase() === current.toLowerCase())?.role ||
            res.folders.find((f) => f.path.toLowerCase() === current.toLowerCase())?.role
          const sameRole = rawRole ? folders.find((f) => f.role === rawRole) : undefined
          activeFolderRef.current = sameRole ? sameRole.path : 'INBOX'
          setActiveFolder(activeFolderRef.current)
          setSelectedEmail(null)
          if (sameRole && sameRole.path.toLowerCase() !== current.toLowerCase()) {
            void loadEmailsRef.current?.(sameRole.path, accId)
          }
        }
      }
    } catch (err) {
      if (reqSeq !== currentFoldersSeqRef.current) return
      console.error('[momai-emails] Error loading folders:', err)
    }
  }, [])

  return { folders, setFolders, foldersRef, currentFoldersSeqRef, loadFolders }
}
