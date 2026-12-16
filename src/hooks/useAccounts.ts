// src/hooks/useAccounts.ts
// Account list state, startup loading with empty-response grace retries and
// active-account tracking extracted from page.tsx.

import { useCallback, useEffect, useRef, useState, useTransition } from 'react'
import { emailApi } from '../services/api'
import { emailStorageCache } from '../services/cache'
import { shouldAcceptAccountsResponse } from '../services/accounts-sync'
import type { PublicEmailAccount } from '../services/types'

export type LoadAccountsFn = (opts?: { allowEmpty?: boolean }) => Promise<void>

export interface UseAccountsResult {
  accounts: PublicEmailAccount[]
  activeAccountId: string | null
  accountsLoading: boolean
  accountsRef: React.RefObject<PublicEmailAccount[]>
  activeAccountIdRef: React.RefObject<string | null>
  isAddingAccount: boolean
  setIsAddingAccount: React.Dispatch<React.SetStateAction<boolean>>
  setActiveAccountId: React.Dispatch<React.SetStateAction<string | null>>
  loadAccounts: LoadAccountsFn
  loadAccountsRef: React.RefObject<LoadAccountsFn>
  markAccountActive: (id: string) => void
}

export function useAccounts(): UseAccountsResult {
  const [, startTransition] = useTransition()

  // Accounts state (initialized immediately from persistent cache if available)
  const [accounts, setAccounts] = useState<PublicEmailAccount[]>(() => {
    return emailStorageCache.getAccounts() || []
  })
  const [activeAccountId, setActiveAccountId] = useState<string | null>(() => {
    const cachedAccs = emailStorageCache.getAccounts() || []
    const active = cachedAccs.find((a) => a.active) || cachedAccs[0]
    return active ? active.id : null
  })
  const [isAddingAccount, setIsAddingAccount] = useState(false)
  const [accountsLoading, setAccountsLoading] = useState(() => {
    return (emailStorageCache.getAccounts() || []).length === 0
  })
  const accountsRef = useRef<PublicEmailAccount[]>([])
  accountsRef.current = accounts
  const activeAccountIdRef = useRef<string | null>(activeAccountId)
  activeAccountIdRef.current = activeAccountId
  const emptyRetryRef = useRef(0)
  const loadAccountsRef = useRef<LoadAccountsFn>(async () => {})

  // Load accounts on startup (and keep persistent cache up to date).
  // An empty worker reply while accounts are known means the worker has not
  // finished loading yet, so it is ignored (with a short retry) instead of
  // flashing the provider onboarding view.
  const loadAccounts = useCallback(async (opts?: { allowEmpty?: boolean }) => {
    let settled = false
    try {
      const res = await emailApi.listAccounts()
      if (res.ok && Array.isArray(res.accounts)) {
        const cached = emailStorageCache.getAccounts()
        const known = cached && cached.length > 0 ? cached : accountsRef.current
        if (!shouldAcceptAccountsResponse(res.accounts, known, opts?.allowEmpty)) {
          if (emptyRetryRef.current < 4) {
            emptyRetryRef.current += 1
            setTimeout(() => {
              loadAccountsRef.current?.()
            }, 1500)
            return
          }
          // After exhausting the startup grace retries, accept the empty
          // response so the UI never stays trapped on a stale cached account.
        }
        emptyRetryRef.current = 0
        settled = true
        emailStorageCache.setAccounts(res.accounts)
        startTransition(() => {
          setAccounts(res.accounts)
          setActiveAccountId((prev) => {
            if (prev && res.accounts.some((a) => a.id === prev)) return prev
            const active = res.accounts.find((a) => a.active) || res.accounts[0]
            return active ? active.id : null
          })
        })
      }
    } catch (err) {
      console.error('[momai-emails] Error loading accounts:', err)
      settled = true
    } finally {
      if (settled) setAccountsLoading(false)
    }
  }, [])
  loadAccountsRef.current = loadAccounts

  useEffect(() => {
    loadAccounts()
  }, [loadAccounts])

  const markAccountActive = useCallback((id: string) => {
    setAccounts((prev) => prev.map((a) => ({ ...a, active: a.id === id })))
  }, [])

  return {
    accounts,
    activeAccountId,
    accountsLoading,
    accountsRef,
    activeAccountIdRef,
    isAddingAccount,
    setIsAddingAccount,
    setActiveAccountId,
    loadAccounts,
    loadAccountsRef,
    markAccountActive
  }
}
